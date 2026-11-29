import type { FastifyPluginAsync } from 'fastify'
import { and, desc, eq, gt, isNull, ne, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { AppContext } from '../../app.js'
import { getConfig } from '../../config.js'
import type { DbClient, DbOrTx } from '../../db/index.js'
import { authChallenges, oauthAccounts, sessions, users } from '../../db/schema.js'
import { requireUser } from '../../http/auth.js'
import { parse } from '../../http/validate.js'
import { AppError, BadRequestError, ConflictError, ForbiddenError } from '../../lib/errors.js'
import { canonical, digest } from '../system/security.js'
import { consumeChallenge, findChallenge, issueChallenge, recordEmailDelivery, verifyChallengeCode } from './challenges.js'
import { assertAuthSmsEnabled, deliverAuthSms } from '../notifications/sms.js'
import { maskEmail, maskMobile, sendEmailOtp } from './delivery.js'
import { verifyPassword, type SessionUser } from './service.js'
import { decryptTotpSecret, verifyTotp } from './totp.js'
import { internalEmail } from './email-address.js'

const operationKind = 'server_operation_email'
const accountKind = 'account_email'
const unavailableEmail = () => new ConflictError('این ایمیل قبلاً ثبت شده است. وارد حساب قبلی شوید یا ایمیل دیگری وارد کنید.')
const channelSchema = z.enum(['email', 'sms'])
type OperationChannel = z.infer<typeof channelSchema>
const tokenSchema = z.string().regex(/^ch_[a-zA-Z0-9_-]{43}$/)
const codeSchema = z.string().regex(/^\d{6}$/)
export const operationKey = z.string().min(8).max(128)
const intentSchema = z.object({
  action: z.enum(['create', 'create_order', 'pay_order', 'delete', 'reset_password', 'platform_order', 'platform_delete', 'platform_reset_password']),
  key: operationKey, payload: z.record(z.string(), z.unknown()),
}).strict()
export type OperationIntent = z.infer<typeof intentSchema>
export type OperationAuthorization = (tx: DbOrTx) => Promise<void>

async function boundChallenge(db: DbOrTx, user: SessionUser, token: string, kind: typeof operationKind | typeof accountKind) {
  const row = await findChallenge(db, token, kind)
  if (row.userId !== user.id || row.payload?.sessionId !== user.sessionId) throw new ForbiddenError('کد به نشست جاری تعلق ندارد')
  return row
}

export async function authorizeOperation(db: DbClient, user: SessionUser, headers: Record<string, unknown>, intent: OperationIntent): Promise<OperationAuthorization> {
  if (!headers['x-operation-token'] || !headers['x-operation-code']) throw new AppError(403, 'operation_email_required', 'تأیید کد برای این عملیات لازم است')
  const token = parse(tokenSchema, headers['x-operation-token'])
  const code = parse(codeSchema, headers['x-operation-code'])
  const row = await boundChallenge(db, user, token, operationKind)
  if (row.payload?.intent !== digest(canonical(intent))) throw new ForbiddenError('کد به این درخواست تعلق ندارد')
  await verifyChallengeCode(db, token, code, operationKind, true)
  return async tx => {
    const [account] = await tx.select({ email: users.email, emailVerified: users.emailVerifiedAt, mobile: users.mobile, mobileVerified: users.mobileVerifiedAt, status: users.status }).from(users)
      .where(eq(users.id, user.id)).for('no key update')
    const sms = row.payload?.channel === 'sms'
    if (account?.status !== 'active' || (sms
      ? !account.mobileVerified || account.mobile !== row.payload?.mobile
      : !account.emailVerified || account.email !== row.payload?.email)) throw new ForbiddenError('روش تماس تأییدشدهٔ حساب تغییر کرده است')
    if (!await consumeChallenge(tx, row.id, row.maxAttempts)) throw new BadRequestError('کد مصرف یا منقضی شده است')
  }
}

async function start(db: DbClient, user: SessionUser, kind: typeof operationKind | typeof accountKind, to: string, data: Record<string, unknown>, channel: OperationChannel = 'email') {
  const identifier = `${kind}:${user.id}`
  const challenge = await db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${identifier}, 0))`)
    const previous = await tx.query.authChallenges.findFirst({
      where: t => and(eq(t.kind, kind), eq(t.identifier, identifier), gt(t.expiresAt, new Date())),
      orderBy: t => [desc(t.createdAt), desc(t.id)],
    })
    const config = getConfig()
    if (previous && (previous.attempts >= previous.maxAttempts || previous.resendCount >= config.AUTH_OTP_MAX_RESENDS)) {
      throw new ForbiddenError('تعداد تلاش یا ارسال به حد مجاز رسیده است؛ پس از پایان اعتبار دوباره تلاش کنید')
    }
    const wait = previous ? Math.ceil((previous.resendAfter.getTime() - Date.now()) / 1000) : 0
    if (wait > 0) throw new AppError(429, 'cooldown', `ارسال دوباره تا ${wait} ثانیهٔ دیگر امکان‌پذیر است`, { retryAfter: wait })
    // Fence a concurrent failed attempt before inheriting the attempt budget.
    const locked = previous ? (await tx.select().from(authChallenges).where(eq(authChallenges.id, previous.id)).for('update'))[0] : undefined
    const maxAttempts = kind === operationKind && (channel === 'sms' || locked?.payload?.channel === 'sms')
      ? Math.min(locked?.maxAttempts ?? 3, 3) : locked?.maxAttempts
    if (locked && locked.attempts >= (maxAttempts ?? locked.maxAttempts)) throw new ForbiddenError('تعداد تلاش‌ها به حد مجاز رسیده است')
    return issueChallenge(tx, { kind, identifier, userId: user.id, payload: { sessionId: user.sessionId, ...(channel === 'sms' ? { channel, mobile: to } : { email: to }), ...data },
      maxAttempts,
      ...(locked ? { attempts: locked.attempts, ...(kind === accountKind ? { expiresAt: locked.expiresAt } : {}),
        resendCount: locked.resendCount + 1 } : {}) })
  })
  const sent = channel === 'sms' ? await deliverAuthSms(db, 'accountOperation', to, challenge.code)
    : await sendEmailOtp(to, challenge.code, kind === operationKind ? 'operation' : 'account', challenge.expiresIn)
  await recordEmailDelivery(db, challenge.token)
  return { token: challenge.token, expiresIn: Math.max(0, Math.ceil((challenge.expiresAt.getTime() - Date.now()) / 1000)),
    resendAfter: challenge.resendAfter, destination: channel === 'sms' ? maskMobile(to) : maskEmail(to), ...sent }
}

export const registerOperationEmail: FastifyPluginAsync<{ ctx: AppContext }> = async (app, { ctx: { db } }) => {
  const rateLimit = { max: 10, timeWindow: '1 minute' }
  app.get('/auth/operation-email/channels', async (request, reply) => {
    const user = requireUser(request)
    const account = await db.query.users.findFirst({ where: t => eq(t.id, user.id) })
    return reply.header('Cache-Control', 'no-store').send({ data: {
      email: account?.emailVerifiedAt && !internalEmail(account.email) ? maskEmail(account.email) : null,
      sms: account?.mobileVerifiedAt && account.mobile ? maskMobile(account.mobile) : null,
    } })
  })
  app.post('/auth/operation-email/start', { bodyLimit: 4096, config: { rateLimit } }, async (request, reply) => {
    const user = requireUser(request), { channel, ...intent } = parse(intentSchema.extend({ channel: channelSchema.default('email') }), request.body)
    const account = await db.query.users.findFirst({ where: t => eq(t.id, user.id) })
    const destination = channel === 'sms' ? account?.mobileVerifiedAt && account.mobile
      : account?.emailVerifiedAt && !internalEmail(account.email) && account.email
    if (!destination) throw new AppError(403, channel === 'sms' ? 'verified_mobile_required' : 'verified_email_required',
      channel === 'sms' ? 'ابتدا شمارهٔ همراه حساب را در پروفایل تأیید کنید' : 'ابتدا ایمیل حساب را در پروفایل تأیید کنید')
    if (channel === 'sms') await assertAuthSmsEnabled(db, 'accountOperation')
    return reply.header('Cache-Control', 'no-store').status(202).send({ data: await start(db, user, operationKind, destination,
      { intent: digest(canonical(intent)) }, channel) })
  })
  app.post('/auth/operation-email/cancel', { config: { rateLimit } }, async request => {
    const { token } = parse(z.object({ token: tokenSchema }), request.body)
    const row = await boundChallenge(db, requireUser(request), token, operationKind)
    return { data: { cancelled: await consumeChallenge(db, row.id) } }
  })
  app.post('/auth/account-email/start', { config: { rateLimit } }, async (request, reply) => {
    const user = requireUser(request), input = parse(z.object({
      email: z.string().trim().toLowerCase().max(254).pipe(z.email('آدرس ایمیل معتبر وارد کنید.')),
      password: z.string().max(200).optional(), totp: codeSchema.optional(), token: tokenSchema.optional(),
    }).strict(), request.body)
    const { email } = input
    if (internalEmail(email)) throw new BadRequestError('آدرس ایمیل واقعی وارد کنید.')
    const account = await db.query.users.findFirst({ where: t => eq(t.id, user.id) })
    if (!account || account.status !== 'active') throw new ForbiddenError()
    const changesEmail = !!account.emailVerifiedAt && !internalEmail(account.email)
    const prior = input.token ? await boundChallenge(db, user, input.token, accountKind) : null
    const credential = digest(canonical([account.passwordHash, account.twoFactorEnabled, account.totpSecretEncrypted]))
    const verifiedAt = account.emailVerifiedAt?.toISOString() ?? null
    if (prior && (prior.payload?.email !== email || prior.payload?.previousEmail !== account.email
      || prior.payload?.credential !== credential || prior.payload?.verifiedAt !== verifiedAt)) throw new BadRequestError('برای این آدرس تأیید تازه بگیرید.')
    if (changesEmail && email === account.email) throw new BadRequestError('این آدرس از قبل تأیید شده است.')
    if (changesEmail && !prior && (!input.password || !await verifyPassword(account.passwordHash, input.password)
      || account.twoFactorEnabled && (!input.totp || !account.totpSecretEncrypted || !verifyTotp(decryptTotpSecret(account.totpSecretEncrypted), input.totp)))) {
      throw new ForbiddenError('برای تغییر ایمیل، رمز فعلی و در صورت فعال بودن، کد برنامهٔ دومرحله‌ای را وارد کنید.')
    }
    const owner = await db.query.users.findFirst({ columns: { id: true }, where: t => sql`lower(${t.email}) = ${email}` })
    if (owner && owner.id !== user.id) throw unavailableEmail()
    return reply.header('Cache-Control', 'no-store').status(202).send({ data: await start(db, user, accountKind, email,
      { previousEmail: account.email, verifiedAt, credential }) })
  })
  app.post('/auth/account-email/cancel', { config: { rateLimit } }, async request => {
    const { token } = parse(z.object({ token: tokenSchema }), request.body)
    const row = await boundChallenge(db, requireUser(request), token, accountKind)
    return { data: { cancelled: await consumeChallenge(db, row.id) } }
  })
  app.post('/auth/account-email/verify', { config: { rateLimit } }, async (request, reply) => {
    const user = requireUser(request), { token, code } = parse(z.object({ token: tokenSchema, code: codeSchema }), request.body)
    const row = await boundChallenge(db, user, token, accountKind)
    await verifyChallengeCode(db, token, code, accountKind, true)
    await db.transaction(async tx => {
      const [account] = await tx.select().from(users).where(eq(users.id, user.id)).for('no key update')
      const email = row.payload?.email
      const session = await tx.query.sessions.findFirst({ columns: { id: true }, where: t => and(
        eq(t.id, user.sessionId), eq(t.userId, user.id), isNull(t.revokedAt), gt(t.expiresAt, new Date()),
      ) })
      if (!account || account.status !== 'active' || typeof email !== 'string' || internalEmail(email)
        || !session
        || account.email !== row.payload?.previousEmail || (account.emailVerifiedAt?.toISOString() ?? null) !== row.payload?.verifiedAt
        || digest(canonical([account.passwordHash, account.twoFactorEnabled, account.totpSecretEncrypted])) !== row.payload?.credential
        || !await consumeChallenge(tx, row.id, row.maxAttempts)) {
        throw new BadRequestError('درخواست تأیید دیگر معتبر نیست؛ کد تازه بگیرید.')
      }
      const now = new Date()
      try { await tx.update(users).set({ email, emailVerifiedAt: now, updatedAt: now }).where(eq(users.id, user.id)) }
      catch (error) {
        const failure = error as { code?: string; cause?: { code?: string } }
        if ((failure.cause?.code ?? failure.code) === '23505') throw unavailableEmail()
        throw error
      }
      if (account.email !== email) {
        await tx.delete(oauthAccounts).where(eq(oauthAccounts.userId, user.id))
        await tx.update(sessions).set({ revokedAt: now }).where(and(eq(sessions.userId, user.id), ne(sessions.id, user.sessionId), isNull(sessions.revokedAt)))
      }
    })
    return reply.header('Cache-Control', 'no-store').send({ data: { verified: true } })
  })
}
