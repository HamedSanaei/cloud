import type { FastifyPluginAsync } from 'fastify'
import { and, eq, gt, isNull, ne, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { AppContext } from '../../app.js'
import { users } from '../../db/schema.js'
import { invalidIranMobile, normalizeIranMobile } from '../../contracts/iran-mobile.js'
import { requireUser } from '../../http/auth.js'
import { parse } from '../../http/validate.js'
import { BadRequestError, ConflictError, ForbiddenError } from '../../lib/errors.js'
import { writeAudit } from '../audit/service.js'
import { deliverAuthSms } from '../notifications/sms.js'
import { canonical, digest } from '../system/security.js'
import { consumeChallenge, findChallenge, issueChallenge, verifyChallengeCode } from './challenges.js'
import { maskMobile } from './delivery.js'
import { verifyPassword, type SessionUser } from './service.js'
import { decryptTotpSecret, verifyTotp } from './totp.js'

const kind = 'account_phone'
const tokenSchema = z.string().regex(/^ch_[A-Za-z0-9_-]{43}$/)
const codeSchema = z.string().regex(/^\d{6}$/)
const credentials = (account: typeof users.$inferSelect) => digest(canonical([
  account.mobile, account.mobileVerifiedAt?.toISOString() ?? null, account.email, account.passwordHash, account.twoFactorEnabled, account.totpSecretEncrypted,
]))
const unavailable = () => new ConflictError('این شماره همراه قبلاً ثبت شده است.')

export const registerAccountPhone: FastifyPluginAsync<{ ctx: AppContext }> = async (app, { ctx: { db } }) => {
  async function boundToken(user: SessionUser, token: string) {
    const row = await findChallenge(db, token, kind)
    if (row.userId !== user.id || row.payload?.sessionId !== user.sessionId) throw new ForbiddenError('کد به این نشست تعلق ندارد.')
    return row
  }
  const startLimit = { max: 8, timeWindow: '10 minutes' }
  app.post('/auth/account-phone/start', { config: { rateLimit: startLimit } }, async (request, reply) => {
    const user = requireUser(request)
    const { mobile: entered, token, password, totp } = parse(z.object({
      mobile: z.string().max(30), token: tokenSchema.optional(), password: z.string().max(200).optional(), totp: codeSchema.optional(),
    }).strict(), request.body)
    const mobile = normalizeIranMobile(entered)
    if (!mobile) throw new BadRequestError(invalidIranMobile)
    const account = await db.query.users.findFirst({ where: t => eq(t.id, user.id) })
    if (!account || account.status !== 'active') throw new ForbiddenError()
    if (account.mobileVerifiedAt && account.mobile === mobile) throw new BadRequestError('این شماره قبلاً تأیید شده است.')
    const credential = credentials(account)
    if (token) {
      const prior = await boundToken(user, token)
      if (prior.identifier !== mobile || prior.payload?.credential !== credential) throw new BadRequestError('برای این شماره کد تازه بگیرید.')
    } else if ((account.mobileVerifiedAt && (!password || !await verifyPassword(account.passwordHash, password))) ||
      (account.twoFactorEnabled && (!totp || !account.totpSecretEncrypted || !verifyTotp(decryptTotpSecret(account.totpSecretEncrypted), totp)))) {
      throw new ForbiddenError('برای تأیید شماره، رمز فعلی هنگام تغییر شماره و کد دومرحله‌ای در صورت فعال‌بودن آن لازم است.')
    }
    const owner = await db.query.users.findFirst({ where: t => and(eq(t.mobile, mobile), ne(t.id, user.id)), columns: { id: true } })
    if (owner) throw unavailable()
    const challenge = await issueChallenge(db, { kind, identifier: mobile, userId: user.id, resendToken: token, payload: { sessionId: user.sessionId, credential } })
    const delivery = await deliverAuthSms(db, 'phoneVerification', mobile, challenge.code)
    return reply.header('Cache-Control', 'no-store').status(202).send({ data: { token: challenge.token, destination: maskMobile(mobile),
      expiresIn: Math.max(0, Math.ceil((challenge.expiresAt.getTime() - Date.now()) / 1000)), resendAfter: challenge.resendAfter, ...delivery } })
  })
  app.post('/auth/account-phone/verify', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (request, reply) => {
    const user = requireUser(request)
    const { token, code } = parse(z.object({ token: tokenSchema, code: codeSchema }).strict(), request.body)
    const row = await boundToken(user, token)
    await verifyChallengeCode(db, token, code, kind, true)
    await db.transaction(async tx => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`sms-otp:${row.identifier}`}, 0))`)
      const [account] = await tx.select().from(users).where(eq(users.id, user.id)).for('no key update')
      const session = await tx.query.sessions.findFirst({ columns: { id: true }, where: t => and(eq(t.userId, user.id),
        eq(t.id, user.sessionId), isNull(t.revokedAt), gt(t.expiresAt, new Date())) })
      if (!account || account.status !== 'active' || !session || credentials(account) !== row.payload?.credential ||
        !await consumeChallenge(tx, row.id, row.maxAttempts)) throw new BadRequestError('درخواست تأیید دیگر معتبر نیست؛ کد تازه بگیرید.')
      const now = new Date()
      try { await tx.update(users).set({ mobile: row.identifier, mobileVerifiedAt: now, updatedAt: now }).where(eq(users.id, user.id)) }
      catch (error) {
        const pg = error as { code?: string; cause?: { code?: string } }
        if ((pg.cause?.code ?? pg.code) === '23505') throw unavailable()
        throw error
      }
      await writeAudit(tx, { actorId: user.id, action: 'user.phone_verified', targetType: 'user', targetId: user.id })
    })
    return reply.header('Cache-Control', 'no-store').send({ data: { verified: true } })
  })
}
