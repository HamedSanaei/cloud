import { isActiveAdmin } from '../../contracts/account-role.js'
import { enqueueSms, deliverAuthSms } from '../notifications/sms.js'
import { randomBytes } from 'node:crypto'
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify'
import { and, eq, ne, isNull } from 'drizzle-orm'
import { z } from 'zod'
import type { AppContext } from '../../app.js'
import { sessionCookieOptions, AUTH_COOKIE } from '../../app.js'
import { getConfig, isProduction } from '../../config.js'
import { users, sessions } from '../../db/schema.js'
import { requireUser } from '../../http/auth.js'
import { parse } from '../../http/validate.js'
import { AppError, BadRequestError, ConflictError, ForbiddenError } from '../../lib/errors.js'
import { writeAudit } from '../audit/service.js'
import { ensureDefaultWallet } from '../wallets/service.js'
import { invalidIranMobile } from '../../contracts/iran-mobile.js'
import { internalEmail } from './email-address.js'
import { assertCanResend, consumeChallenge, findChallenge, issueChallenge, recordChallengeFailure, recordEmailDelivery, verifyChallengeCode, type ChallengeKind } from './challenges.js'
import { maskEmail, maskMobile, normalizeIranMobile, sendEmailOtp } from './delivery.js'
import { beginGoogleOAuth, completeGoogleOAuth } from './google.js'
import { createRecoveryCodes, createTotpSecret, decryptTotpSecret, encryptTotpSecret, buildOtpAuthUri, hashRecoveryCode, verifyTotp } from './totp.js'
import { createSession, hashPassword, login, logout, registerUser, rotateSession, verifyMobileCredentials, verifyPrimaryCredentials } from './service.js'
import { activitySubject } from '../users/activity.js'

const password = z.string().min(8, 'رمز عبور باید حداقل ۸ کاراکتر باشد').max(200)
const email = z.string().email('ایمیل نامعتبر است').transform((value) => value.trim().toLowerCase())
const otpCode = z.string().regex(/^\d{6}$/, 'کد تأیید باید ۶ رقم لاتین باشد')

const registerSchema = z.object({ email, password, firstName: z.string().max(100).optional(), lastName: z.string().max(100).optional(), mobile: z.string().max(30).optional() })
const loginSchema = z.object({ email, password: z.string().min(1, 'رمز عبور الزامی است') })
const tokenSchema = z.object({ token: z.string().min(20) })
const verifySchema = tokenSchema.extend({ code: otpCode })
const phoneSchema = z.object({ mobile: z.string(invalidIranMobile).transform((value, ctx) => {
  const normalized = normalizeIranMobile(value)
  if (normalized) return normalized
  ctx.addIssue({ code: 'custom', message: invalidIranMobile })
  return z.NEVER
}) })
const phoneRegisterSchema = phoneSchema.extend({
  firstName: z.string().max(100).optional(),
  lastName: z.string().max(100).optional(),
})
const resetSchema = verifySchema.extend({ password })
const refreshSchema = z.object({ token: z.string().min(10).optional() })

type RequestMeta = { userAgent?: string; ip?: string }

function meta(request: FastifyRequest): RequestMeta {
  return { userAgent: request.headers['user-agent'], ip: request.ip }
}

async function establishSession(ctx: AppContext, user: typeof users.$inferSelect, request: FastifyRequest, reply: FastifyReply) {
  activitySubject(request, user)
  await ensureDefaultWallet(ctx.db, user.id)
  const session = await createSession(ctx.db, user.id, { ...meta(request), expectedEmail: user.email })
  reply.setCookie(AUTH_COOKIE, session.token, sessionCookieOptions())
  await writeAudit(ctx.db, { actorId: user.id, action: 'user.login.completed', metadata: { ip: request.ip } })
  return { user: publicUser(user), token: session.token }
}

function challengeResponse(
  challenge: { token: string; expiresIn: number; resendAfter: number },
  type: 'email' | 'sms' | 'totp',
  destination: string,
  developmentCode?: string,
  smsAutofill?: true,
) {
  return {
    challengeToken: challenge.token,
    challengeType: type,
    destination,
    expiresIn: challenge.expiresIn,
    resendAfter: challenge.resendAfter,
    ...(developmentCode ? { developmentCode } : {}),
    ...(smsAutofill ? { smsAutofill } : {}),
  }
}

async function deliverChallenge(db: AppContext['db'], kind: string, identifier: string, code: string, origin?: string): Promise<{ developmentCode?: string; smsAutofill?: true }> {
  if (kind === 'phone_login') return deliverAuthSms(db, 'phoneLogin', identifier, code, origin)
  if (kind === 'phone_register') return deliverAuthSms(db, 'phoneVerification', identifier, code)
  if (kind === 'phone_recovery') return deliverAuthSms(db, 'passwordRecovery', identifier, code)
  if (kind === 'phone_operation') return deliverAuthSms(db, 'accountOperation', identifier, code)
  if (kind === 'email_register') return sendEmailOtp(identifier, code, 'register')
  if (kind === 'password_recovery') return sendEmailOtp(identifier, code, 'recovery')
  return sendEmailOtp(identifier, code, 'login')
}

export const registerAuthRoutes: FastifyPluginAsync<{ ctx: AppContext }> = async (app, { ctx }) => {
  const { db } = ctx
  const authLimiter = { max: 20, timeWindow: '1 minute' }
  const sendLimiter = { max: 8, timeWindow: '10 minutes' }

  // Legacy endpoints stay compatible with existing API clients and seed/tests.
  app.post('/auth/register', { config: { rateLimit: authLimiter } }, async (request, reply) => {
    if (isProduction()) throw new BadRequestError('در محیط عملیاتی از مسیر ثبت‌نام تأییدشده استفاده کنید')
    const input = parse(registerSchema, request.body)
    const user = await registerUser(db, input)
    activitySubject(request, user)
    await ensureDefaultWallet(db, user.id)
    await writeAudit(db, { actorId: user.id, action: 'user.registered', metadata: { email: user.email } })
    const session = await login(db, input, meta(request))
    reply.setCookie(AUTH_COOKIE, session.token, sessionCookieOptions())
    return reply.status(201).send({ data: { user: publicUser(session.user), token: session.token } })
  })

  app.post('/auth/login', { config: { rateLimit: authLimiter } }, async (request, reply) => {
    if (isProduction()) throw new BadRequestError('در محیط عملیاتی از ورود چندمرحله‌ای استفاده کنید')
    const input = parse(loginSchema, request.body)
    const session = await login(db, input, meta(request))
    activitySubject(request, session.user)
    reply.setCookie(AUTH_COOKIE, session.token, sessionCookieOptions())
    return { data: { user: publicUser(session.user), token: session.token } }
  })

  app.post('/auth/register/start', { config: { rateLimit: sendLimiter } }, async (request, reply) => {
    const input = parse(registerSchema, request.body)
    if (internalEmail(input.email)) throw new BadRequestError('آدرس ایمیل واقعی وارد کنید.')
    const passwordHash = await hashPassword(input.password)
    const challenge = await db.transaction(async tx => {
      await tx.insert(users).values({ email: input.email, passwordHash, firstName: input.firstName, lastName: input.lastName, status: 'pending' })
        .onConflictDoNothing()
      const [user] = await tx.select().from(users).where(eq(users.email, input.email)).for('update')
      if (!user || user.status !== 'pending') throw new ConflictError('این ایمیل قبلاً ثبت شده است')
      const issued = await issueChallenge(tx, { kind: 'email_register', identifier: input.email, userId: user.id })
      await tx.update(users).set({ passwordHash, firstName: input.firstName ?? user.firstName,
        lastName: input.lastName ?? user.lastName, updatedAt: new Date() }).where(eq(users.id, user.id))
      return { issued, user }
    })
    activitySubject(request, challenge.user)
    const delivery = await sendEmailOtp(input.email, challenge.issued.code, 'register')
    await recordEmailDelivery(db, challenge.issued.token)
    return reply.status(202).send({ data: challengeResponse(challenge.issued, 'email', maskEmail(input.email), delivery.developmentCode) })
  })

  app.post('/auth/login/start', { config: { rateLimit: authLimiter } }, async (request, reply) => {
    const input = parse(loginSchema, request.body)
    const user = await verifyPrimaryCredentials(db, input)
    activitySubject(request, user)
    // Global policy: email + verified password grants one session, without a
    // second email OTP or TOTP challenge. Applies to admin and user roles.
    if (!getConfig().AUTH_LOGIN_SECOND_FACTOR_ENABLED) {
      return { data: await establishSession(ctx, user, request, reply) }
    }
    if (user.twoFactorEnabled) {
      const challenge = await issueChallenge(db, { kind: 'totp', identifier: user.email, userId: user.id })
      return reply.status(202).send({ data: challengeResponse(challenge, 'totp', 'برنامه احراز هویت') })
    }
    const challenge = await issueChallenge(db, { kind: 'email_login', identifier: user.email, userId: user.id })
    const delivery = await sendEmailOtp(user.email, challenge.code, 'login')
    await recordEmailDelivery(db, challenge.token)
    return reply.status(202).send({ data: challengeResponse(challenge, 'email', maskEmail(user.email), delivery.developmentCode) })
  })

  app.post('/auth/register/phone/start', { config: { rateLimit: sendLimiter } }, async (request, reply) => {
    const input = parse(phoneRegisterSchema, request.body)
    const normalized = input.mobile
    let user = await db.query.users.findFirst({ where: (t) => eq(t.mobile, normalized) })
    if (user?.status === 'active' || user?.mobileVerifiedAt) throw new ConflictError('این شماره همراه قبلاً ثبت شده است؛ وارد شوید')
    if (user?.status === 'disabled') throw new ForbiddenError('این حساب غیرفعال است')
    if (user) {
      const [updated] = await db.update(users).set({
        firstName: input.firstName?.trim() || user.firstName,
        lastName: input.lastName?.trim() || user.lastName,
        updatedAt: new Date(),
      }).where(eq(users.id, user.id)).returning()
      user = updated
    } else {
      const local = normalized.replace(/\D/g, '')
      const [created] = await db.insert(users).values({
        email: 'phone.' + local + '@accounts.serverhub.invalid',
        passwordHash: await hashPassword(randomBytes(32).toString('base64url')),
        mobile: normalized,
        firstName: input.firstName?.trim() || null,
        lastName: input.lastName?.trim() || null,
        status: 'pending',
      }).returning()
      user = created
    }
    if (!user) throw new Error('failed to prepare phone registration')
    activitySubject(request, user)
    const challenge = await issueChallenge(db, { kind: 'phone_register', identifier: normalized, userId: user.id })
    const delivery = await deliverAuthSms(db, 'phoneVerification', normalized, challenge.code)
    return reply.status(202).send({ data: challengeResponse(challenge, 'sms', maskMobile(normalized), delivery.developmentCode) })
  })

  app.post('/auth/phone/start', { config: { rateLimit: sendLimiter } }, async (request, reply) => {
    const { mobile: normalized } = parse(phoneSchema, request.body)
    const user = await db.query.users.findFirst({ where: (t) => eq(t.mobile, normalized) })
    if (!user || user.status === 'pending' || !user.mobileVerifiedAt) {
      throw new BadRequestError('این شماره همراه ثبت و تأیید نشده است؛ ابتدا ثبت‌نام کنید')
    }
    if (user.status === 'disabled') throw new ForbiddenError('این حساب غیرفعال است')
    const challenge = await issueChallenge(db, { kind: 'phone_login', identifier: normalized, userId: user.id })
    const delivery = await deliverAuthSms(db, 'phoneLogin', normalized, challenge.code, request.headers.origin)
    return reply.status(202).send({ data: challengeResponse(challenge, 'sms', maskMobile(normalized), delivery.developmentCode, delivery.smsAutofill) })
  })

  app.post('/auth/phone/password', { config: { rateLimit: authLimiter } }, async (request, reply) => {
    const input = parse(phoneSchema.extend({ password: loginSchema.shape.password.max(200) }), request.body)
    const user = await verifyMobileCredentials(db, input.mobile, input.password)
    activitySubject(request, user)
    if (user.twoFactorEnabled && user.totpSecretEncrypted) {
      const challenge = await issueChallenge(db, { kind: 'totp', identifier: user.email, userId: user.id, payload: { verifiedMobile: input.mobile } })
      return reply.status(202).send({ data: challengeResponse(challenge, 'totp', 'برنامه احراز هویت') })
    }
    return { data: await establishSession(ctx, user, request, reply) }
  })

  app.post('/auth/challenge/verify', { config: { rateLimit: authLimiter } }, async (request, reply) => {
    const input = parse(verifySchema, request.body)
    const { kind, userId } = await findChallenge(db, input.token)
    if (kind !== 'email_login' && kind !== 'email_register' && kind !== 'phone_login' && kind !== 'phone_register') throw new BadRequestError('نوع درخواست تأیید معتبر نیست')
    const account = userId ? await db.query.users.findFirst({ where: t => eq(t.id, userId), columns: { id: true, role: true } }) : undefined
    if (account) activitySubject(request, account, kind.endsWith('_register') ? 'register' : 'login')
    const challenge = await verifyChallengeCode(db, input.token, input.code, kind)
    if (!challenge.userId) throw new BadRequestError('حساب کاربری یافت نشد')
    if (challenge.kind === 'email_register') {
      if (internalEmail(challenge.identifier)) throw new ForbiddenError('آدرس ایمیل قابل تأیید نیست')
      const [activated] = await db.update(users).set({ status: 'active', emailVerifiedAt: new Date(), updatedAt: new Date() }).where(and(
        eq(users.id, challenge.userId), eq(users.status, 'pending'), eq(users.email, challenge.identifier),
      )).returning({ id: users.id })
      if (!activated) throw new ForbiddenError('ایمیل یا وضعیت حساب تغییر کرده است')
      await writeAudit(db, { actorId: challenge.userId, action: 'user.email_verified' })
    } else if (challenge.kind === 'phone_register') {
      const [activated] = await db.update(users).set({ status: 'active', mobileVerifiedAt: new Date(), updatedAt: new Date() }).where(and(
        eq(users.id, challenge.userId), eq(users.status, 'pending'), eq(users.mobile, challenge.identifier),
      )).returning({ id: users.id })
      if (!activated) throw new ForbiddenError('شماره یا وضعیت حساب تغییر کرده است')
      await writeAudit(db, { actorId: challenge.userId, action: 'user.mobile_verified' })
    }
    const user = await db.query.users.findFirst({ where: (t) => eq(t.id, challenge.userId!) })
    if (!user) throw new BadRequestError('حساب کاربری یافت نشد')
    if (challenge.kind === 'email_login' && (user.email !== challenge.identifier || internalEmail(user.email))) throw new ForbiddenError('ایمیل حساب تغییر کرده است')
    if (challenge.kind === 'phone_login' && (user.status !== 'active' || !user.mobileVerifiedAt || user.mobile !== challenge.identifier)) {
      throw new ForbiddenError('شماره همراه این حساب تأیید نشده است')
    }
    if (challenge.kind === 'phone_login' && user.twoFactorEnabled && user.totpSecretEncrypted) {
      const totpChallenge = await issueChallenge(db, { kind: 'totp', identifier: user.email, userId: user.id, payload: { verifiedMobile: challenge.identifier } })
      return reply.status(202).send({ data: challengeResponse(totpChallenge, 'totp', 'برنامه احراز هویت') })
    }
    return { data: await establishSession(ctx, user, request, reply) }
  })

  app.post('/auth/challenge/resend', { config: { rateLimit: sendLimiter } }, async (request, reply) => {
    const input = parse(tokenSchema, request.body)
    const old = await assertCanResend(db, input.token)
    if (!['email_login', 'email_register', 'phone_login', 'phone_register', 'phone_recovery', 'phone_operation', 'password_recovery'].includes(old.kind)) throw new BadRequestError('ارسال مجدد برای این روش امکان‌پذیر نیست')
    let canDeliver = true
    if (old.kind.startsWith('phone_')) {
      const account = old.userId ? await db.query.users.findFirst({ where: t => eq(t.id, old.userId!) }) : null
      if (!account && old.kind === 'phone_recovery') canDeliver = false // Same non-enumerating behavior as start.
      else if (!account || account.mobile !== old.identifier || (old.kind === 'phone_register'
        ? account.status !== 'pending'
        : account.status !== 'active' || !account.mobileVerifiedAt)) throw new BadRequestError('شماره یا وضعیت حساب تغییر کرده است؛ درخواست تازه ثبت کنید')
      if (old.kind === 'phone_operation' && old.payload?.sessionId !== requireUser(request).sessionId) throw new ForbiddenError('این کد به نشست جاری تعلق ندارد')
    } else {
      const account = old.userId ? await db.query.users.findFirst({ where: t => eq(t.id, old.userId!) }) : undefined
      canDeliver = !!account && account.email === old.identifier && !internalEmail(account.email)
        && (old.kind === 'email_register' ? account.status === 'pending' : account.status === 'active')
      if (!canDeliver && old.kind !== 'password_recovery') throw new BadRequestError('ایمیل یا وضعیت حساب تغییر کرده است؛ درخواست تازه ثبت کنید')
    }
    const challenge = await issueChallenge(db, {
      kind: old.kind as ChallengeKind,
      identifier: old.identifier,
      userId: old.userId ?? undefined,
      payload: old.payload ?? undefined,
      resendCount: old.resendCount + 1,
      resendToken: input.token,
    })
    const delivery = canDeliver ? await deliverChallenge(db, old.kind, old.identifier, challenge.code, request.headers.origin)
      .catch(error => { if (old.kind === 'password_recovery') return {} as { developmentCode?: string; smsAutofill?: true }; throw error }) : {}
    const isSms = old.kind.startsWith('phone_')
    if (!isSms) await recordEmailDelivery(db, challenge.token)
    return reply.status(202).send({ data: challengeResponse(challenge, isSms ? 'sms' : 'email', isSms ? maskMobile(old.identifier) : maskEmail(old.identifier), delivery.developmentCode, delivery.smsAutofill) })
  })

  app.post('/auth/password/forgot', { config: { rateLimit: sendLimiter } }, async (request, reply) => {
    const input = parse(z.object({ email }), request.body)
    const user = internalEmail(input.email) ? undefined : await db.query.users.findFirst({ where: (t) => and(eq(t.email, input.email), eq(t.status, 'active')) })
    const challenge = await issueChallenge(db, { kind: 'password_recovery', identifier: input.email, userId: user?.id })
    const delivery = user ? await sendEmailOtp(input.email, challenge.code, 'recovery').catch(() => ({} as { developmentCode?: string })) : {}
    await recordEmailDelivery(db, challenge.token)
    return reply.status(202).send({ data: challengeResponse(challenge, 'email', maskEmail(input.email), delivery.developmentCode) })
  })

  app.post('/auth/password/forgot/phone', { config: { rateLimit: sendLimiter } }, async (request, reply) => {
    const { mobile } = parse(phoneSchema, request.body)
    const user = await db.query.users.findFirst({ where: t => eq(t.mobile, mobile) })
    const eligible = user?.status === 'active' && !!user.mobileVerifiedAt
    const challenge = await issueChallenge(db, { kind: 'phone_recovery', identifier: mobile, userId: eligible ? user.id : undefined })
    const delivery = eligible ? await deliverAuthSms(db, 'passwordRecovery', mobile, challenge.code) : {}
    return reply.status(202).send({ data: challengeResponse(challenge, 'sms', maskMobile(mobile), delivery.developmentCode) })
  })

  app.post('/auth/account/operation/start', { config: { rateLimit: sendLimiter } }, async (request, reply) => {
    const auth = requireUser(request)
    const user = await db.query.users.findFirst({ where: t => eq(t.id, auth.id) })
    if (!user?.mobileVerifiedAt || !user.mobile || user.status !== 'active') throw new BadRequestError('شماره همراه تأییدشده لازم است')
    const challenge = await issueChallenge(db, { kind: 'phone_operation', identifier: user.mobile, userId: auth.id, payload: { operation: 'password_change', sessionId: auth.sessionId } })
    const delivery = await deliverAuthSms(db, 'accountOperation', user.mobile, challenge.code)
    return reply.status(202).send({ data: challengeResponse(challenge, 'sms', maskMobile(user.mobile), delivery.developmentCode) })
  })

  async function changePassword(token: string, code: string, newPassword: string, totp?: string, auth?: ReturnType<typeof requireUser>, currentPassword?: string) {
    const outcome = await db.transaction(async tx => {
      const raw = await findChallenge(tx, token)
      const allowed = auth ? ['phone_operation'] : ['password_recovery', 'phone_recovery']
      if (!allowed.includes(raw.kind)) throw new BadRequestError('نوع درخواست بازیابی معتبر نیست')
      if (auth && (raw.userId !== auth.id || raw.payload?.operation !== 'password_change' || raw.payload?.sessionId !== auth.sessionId)) throw new ForbiddenError()
      const user = raw.userId ? (await tx.select().from(users).where(eq(users.id, raw.userId)).for('update'))[0] : null
      if (raw.kind === 'password_recovery' && user && (user.status !== 'active' || user.email !== raw.identifier || internalEmail(user.email))) throw new BadRequestError('درخواست بازیابی دیگر معتبر نیست')
      if (raw.kind.startsWith('phone_') && raw.userId && (!user?.mobileVerifiedAt || user.mobile !== raw.identifier || user.status !== 'active')) throw new ForbiddenError('شماره تأییدشده تغییر کرده است')
      if (auth && user) await verifyPrimaryCredentials(db, { email: user.email, password: currentPassword ?? '' })
      try {
        if (user?.twoFactorEnabled && (!totp || !user.totpSecretEncrypted || !verifyTotp(decryptTotpSecret(user.totpSecretEncrypted), totp))) await recordChallengeFailure(tx, raw.id, raw.attempts, raw.maxAttempts)
        await verifyChallengeCode(tx, token, code)
      } catch (error) {
        if (error instanceof AppError) return error
        throw error
      }
      if (!user) return
      const passwordHash = await hashPassword(newPassword)
      await tx.update(users).set({ passwordHash, updatedAt: new Date() }).where(eq(users.id, user.id))
      await tx.update(sessions).set({ revokedAt: new Date() }).where(and(eq(sessions.userId, user.id), isNull(sessions.revokedAt), auth ? ne(sessions.id, auth.sessionId) : undefined))
      await writeAudit(tx, { actorId: user.id, action: 'user.password_reset' })
      await enqueueSms(tx, 'passwordChanged', user.id, `challenge:${raw.id}:password-changed`, {})
    })
    if (outcome instanceof AppError) throw outcome
  }
  app.post('/auth/password/reset', { config: { rateLimit: authLimiter } }, async request => {
    const input = parse(resetSchema.extend({ totp: otpCode.optional() }), request.body)
    await changePassword(input.token, input.code, input.password, input.totp)
    return { data: { ok: true } }
  })
  app.post('/auth/account/password', { config: { rateLimit: authLimiter } }, async request => {
    const auth = requireUser(request)
    const input = parse(resetSchema.extend({ currentPassword: z.string().min(1).max(200), totp: otpCode.optional() }), request.body)
    await changePassword(input.token, input.code, input.password, input.totp, auth, input.currentPassword)
    return { data: { ok: true } }
  })

  async function activeTotpLogin(token: string) {
    const enabled = getConfig().AUTH_LOGIN_SECOND_FACTOR_ENABLED
    const disabled = () => new ForbiddenError('تأیید دومرحله‌ای ورود غیرفعال است')
    const challenge = await findChallenge(db, token, 'totp').catch(error => {
      if (!enabled && error instanceof BadRequestError) throw disabled()
      throw error
    })
    const mobile = challenge.payload?.verifiedMobile
    if (!enabled && typeof mobile !== 'string') throw disabled()
    if (!challenge.userId) throw new BadRequestError('حساب کاربری یافت نشد')
    const user = await db.query.users.findFirst({ where: (t) => eq(t.id, challenge.userId!) })
    if (!user?.totpSecretEncrypted || !user.twoFactorEnabled || user.status !== 'active') throw new BadRequestError('تأیید دومرحله‌ای برای این حساب فعال نیست')
    if (typeof mobile === 'string' && (!user.mobileVerifiedAt || user.mobile !== mobile)) throw new ForbiddenError('شماره تأییدشده تغییر کرده است')
    return { user, challenge, secret: user.totpSecretEncrypted }
  }

  app.post('/auth/2fa/verify', { config: { rateLimit: authLimiter } }, async (request, reply) => {
    const input = parse(verifySchema, request.body)
    const { user, challenge, secret } = await activeTotpLogin(input.token)
    activitySubject(request, user)
    if (!verifyTotp(decryptTotpSecret(secret), input.code)) {
      await recordChallengeFailure(db, challenge.id, challenge.attempts, challenge.maxAttempts)
    }
    if (!(await consumeChallenge(db, challenge.id, challenge.maxAttempts))) throw new BadRequestError('این درخواست تأیید قبلاً استفاده شده است')
    return { data: await establishSession(ctx, user, request, reply) }
  })

  app.post('/auth/2fa/recovery', { config: { rateLimit: authLimiter } }, async (request, reply) => {
    const input = parse(z.object({ token: z.string().min(20), recoveryCode: z.string().min(8).max(30) }), request.body)
    const { challenge, user } = await activeTotpLogin(input.token)
    activitySubject(request, user)
    const hash = hashRecoveryCode(input.recoveryCode)
    const codes = user.recoveryCodesHash ?? []
    if (!codes.includes(hash)) await recordChallengeFailure(db, challenge.id, challenge.attempts, challenge.maxAttempts)
    await db.update(users).set({ recoveryCodesHash: codes.filter((item) => item !== hash), updatedAt: new Date() }).where(eq(users.id, user.id))
    if (!(await consumeChallenge(db, challenge.id))) throw new BadRequestError('این درخواست تأیید قبلاً استفاده شده است')
    return { data: await establishSession(ctx, user, request, reply) }
  })

  app.post('/auth/2fa/setup', async (request) => {
    if (!getConfig().AUTH_LOGIN_SECOND_FACTOR_ENABLED) throw new ForbiddenError('فعال‌سازی تأیید دومرحله‌ای در سایت غیرفعال است')
    const auth = requireUser(request)
    const user = await db.query.users.findFirst({ where: (t) => eq(t.id, auth.id) })
    if (!user) throw new BadRequestError('کاربر یافت نشد')
    if (user.twoFactorEnabled) throw new ConflictError('تأیید دومرحله‌ای از قبل فعال است؛ برای ساخت کلید جدید ابتدا آن را غیرفعال کنید')
    const secret = createTotpSecret()
    const recoveryCodes = createRecoveryCodes()
    await db.update(users).set({ totpSecretEncrypted: encryptTotpSecret(secret), recoveryCodesHash: recoveryCodes.map(hashRecoveryCode), twoFactorEnabled: false, updatedAt: new Date() }).where(eq(users.id, user.id))
    return { data: { secret, otpAuthUri: buildOtpAuthUri(secret, user.email), recoveryCodes } }
  })

  app.post('/auth/2fa/enable', async (request) => {
    if (!getConfig().AUTH_LOGIN_SECOND_FACTOR_ENABLED) throw new ForbiddenError('فعال‌سازی تأیید دومرحله‌ای در سایت غیرفعال است')
    const auth = requireUser(request)
    const input = parse(z.object({ code: otpCode }), request.body)
    const user = await db.query.users.findFirst({ where: (t) => eq(t.id, auth.id) })
    if (!user?.totpSecretEncrypted || !verifyTotp(decryptTotpSecret(user.totpSecretEncrypted), input.code)) throw new BadRequestError('کد برنامه احراز هویت نامعتبر است')
    await db.update(users).set({ twoFactorEnabled: true, updatedAt: new Date() }).where(eq(users.id, user.id))
    await writeAudit(db, { actorId: user.id, action: 'user.2fa_enabled' })
    return { data: { ok: true } }
  })

  app.post('/auth/2fa/disable', async (request) => {
    const auth = requireUser(request)
    const input = parse(loginSchema.pick({ password: true }).extend({ code: otpCode.optional() }), request.body)
    const user = await db.query.users.findFirst({ where: (t) => eq(t.id, auth.id) })
    if (!user) throw new BadRequestError('کاربر یافت نشد')
    await verifyPrimaryCredentials(db, { email: user.email, password: input.password })
    if (isActiveAdmin(user) && user.twoFactorEnabled &&
        (!input.code || !user.totpSecretEncrypted || !verifyTotp(decryptTotpSecret(user.totpSecretEncrypted), input.code))) {
      throw new ForbiddenError('برای غیرفعال کردن تأیید امنیتی مدیر سیستم، کد فعلی برنامه نیز الزامی است.')
    }
    await db.update(users).set({ twoFactorEnabled: false, totpSecretEncrypted: null, recoveryCodesHash: null, updatedAt: new Date() }).where(eq(users.id, user.id))
    await writeAudit(db, { actorId: user.id, action: 'user.2fa_disabled' })
    return { data: { ok: true } }
  })

  app.get('/auth/google/start', { config: { rateLimit: authLimiter } }, async (request) => {
    const query = parse(z.object({ redirectTo: z.string().max(200).optional() }), request.query ?? {})
    return { data: await beginGoogleOAuth(db, query.redirectTo) }
  })

  app.get('/auth/google/callback', async (request, reply) => {
    const query = parse(z.object({ code: z.string().min(1), state: z.string().min(20) }), request.query)
    const result = await completeGoogleOAuth(db, query.code, query.state)
    if (result.created) activitySubject(request, result.user, 'register')
    const session = await establishSession(ctx, result.user, request, reply)
    void session
    return reply.redirect(`${getConfig().FRONTEND_URL}/auth/callback?success=1&redirectTo=${encodeURIComponent(result.redirectTo)}`)
  })

  app.post('/auth/logout', async (request, reply) => {
    const user = request.user
    if (user) await logout(db, user.sessionId)
    reply.clearCookie(AUTH_COOKIE, { path: '/' })
    return { data: { ok: true } }
  })

  app.post('/auth/refresh', async (request, reply) => {
    const input = parse(refreshSchema, request.body ?? {})
    const token = input.token ?? request.cookies?.[AUTH_COOKIE]
    if (!token) throw new BadRequestError('توکن احراز هویت ارسال نشده است')
    const result = await rotateSession(db, token)
    if (!result) throw new BadRequestError('نشست منقضی شده است — دوباره وارد شوید')
    activitySubject(request, result.user)
    reply.setCookie(AUTH_COOKIE, result.token, sessionCookieOptions())
    return { data: { user: publicUser(result.user), token: result.token } }
  })

  app.get('/auth/me', async (request) => {
    const auth = requireUser(request)
    const row = await db.query.users.findFirst({ where: (t) => eq(t.id, auth.id) })
    if (!row) throw new BadRequestError('کاربر یافت نشد')
    return { data: publicUser(row) }
  })
}

function publicUser(u: { id: string; email: string; role: string; status: string; firstName?: string | null; lastName?: string | null; mobile?: string | null; twoFactorEnabled?: boolean; timezone?: string | null }) {
  return { id: u.id, email: internalEmail(u.email) ? '' : u.email, role: u.role, status: u.status, firstName: u.firstName ?? null, lastName: u.lastName ?? null, mobile: u.mobile ?? null, twoFactorEnabled: getConfig().AUTH_LOGIN_SECOND_FACTOR_ENABLED && (u.twoFactorEnabled ?? false), timezone: u.timezone ?? 'Asia/Tehran' }
}
