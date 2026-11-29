import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
import { and, desc, eq, gt, inArray, isNull, sql } from 'drizzle-orm'
import { getConfig } from '../../config.js'
import type { DbOrTx } from '../../db/index.js'
import { authChallenges } from '../../db/schema.js'
import { AppError, BadRequestError, ForbiddenError } from '../../lib/errors.js'

export type ChallengeKind = 'email_login' | 'email_register' | 'phone_login' | 'phone_register' | 'phone_recovery' | 'phone_operation' | 'account_phone' | 'password_recovery' | 'totp' | 'google_oauth' | 'server_operation_email' | 'account_email'

// Keep SMS attempt limits and cooldown configuration independent of email.
const SMS_MAX_ATTEMPTS = 3
const EMAIL_RESEND_SECONDS = 60
const smsKinds = ['phone_login', 'phone_register', 'phone_recovery', 'phone_operation', 'account_phone']
const emailKinds: ChallengeKind[] = ['email_login', 'email_register', 'password_recovery', 'server_operation_email', 'account_email']
function lockedOtp(): AppError {
  return new AppError(403, 'otp_locked', 'تعداد تلاش‌ها بیش از حد مجاز است؛ پس از پایان اعتبار کد، دوباره درخواست دهید', { attemptsRemaining: 0 })
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export async function recordEmailDelivery(db: DbOrTx, token: string) {
  await db.update(authChallenges).set({ resendAfter: new Date(Date.now() + EMAIL_RESEND_SECONDS * 1000) })
    .where(and(eq(authChallenges.tokenHash, hashToken(token)), inArray(authChallenges.kind, emailKinds), isNull(authChallenges.consumedAt)))
}

function hashCode(id: string, code: string): string {
  return createHmac('sha256', getConfig().AUTH_SECRET).update(`${id}:${code}`).digest('hex')
}

function codeMatches(id: string, expectedHash: string, code: string): boolean {
  const expected = Buffer.from(expectedHash)
  const actual = Buffer.from(hashCode(id, code))
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}

export async function issueChallenge(
  db: DbOrTx,
  input: {
    kind: ChallengeKind
    identifier: string
    userId?: string
    payload?: Record<string, unknown>
    resendCount?: number
    code?: string
    resendToken?: string
    attempts?: number
    maxAttempts?: number
    expiresAt?: Date
  },
) {
  const config = getConfig()
  const resendSeconds = emailKinds.includes(input.kind) ? EMAIL_RESEND_SECONDS : config.AUTH_OTP_RESEND_SECONDS
  const id = randomUUID()
  const token = `ch_${randomBytes(32).toString('base64url')}`
  const code = input.code ?? String(randomInt(0, 1_000_000)).padStart(6, '0')
  const now = Date.now()
  const expiresAt = input.expiresAt ?? new Date(now + config.AUTH_OTP_TTL_SECONDS * 1000)

  if (smsKinds.includes(input.kind)) {
    return db.transaction(async tx => {
      // Serialize sends per normalized phone across login, registration and tabs.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`sms-otp:${input.identifier}`}, 0))`)
      const [previous] = await tx.select().from(authChallenges).where(and(
        eq(authChallenges.identifier, input.identifier), inArray(authChallenges.kind, smsKinds), isNull(authChallenges.consumedAt), gt(authChallenges.expiresAt, new Date()),
      )).orderBy(desc(authChallenges.createdAt)).limit(1).for('update')
      if (input.resendToken && (!previous || previous.tokenHash !== hashToken(input.resendToken) || previous.consumedAt)) {
        throw new BadRequestError('درخواست تأیید معتبر نیست؛ دوباره از ابتدا تلاش کنید')
      }
      const continuing = previous && !previous.consumedAt
      if (continuing && previous.attempts >= Math.min(previous.maxAttempts, SMS_MAX_ATTEMPTS)) throw lockedOtp()
      const wait = continuing ? Math.ceil((previous.resendAfter.getTime() - Date.now()) / 1000) : 0
      if (wait > 0) throw new AppError(429, 'cooldown', `ارسال مجدد تا ${wait} ثانیه دیگر امکان‌پذیر است`, { retryAfter: wait })
      if (continuing && previous.resendCount >= config.AUTH_OTP_MAX_RESENDS) throw new ForbiddenError('حداکثر تعداد ارسال مجدد انجام شده است؛ پس از پایان اعتبار کد دوباره تلاش کنید')
      const expiresAt = continuing ? previous.expiresAt : new Date(Date.now() + config.AUTH_OTP_TTL_SECONDS * 1000)
      await tx.update(authChallenges).set({ consumedAt: new Date() }).where(and(
        eq(authChallenges.identifier, input.identifier), inArray(authChallenges.kind, smsKinds), isNull(authChallenges.consumedAt),
      ))
      await tx.insert(authChallenges).values({
        id, tokenHash: hashToken(token), codeHash: hashCode(id, code), kind: input.kind, identifier: input.identifier,
        userId: input.userId ?? null, payload: input.payload, maxAttempts: SMS_MAX_ATTEMPTS,
        attempts: continuing ? previous.attempts : 0, resendCount: continuing ? previous.resendCount + 1 : 0,
        expiresAt, resendAfter: new Date(Date.now() + config.AUTH_OTP_RESEND_SECONDS * 1000),
      })
      return { token, code, expiresAt, expiresIn: Math.max(0, Math.floor((expiresAt.getTime() - Date.now()) / 1000)), resendAfter: config.AUTH_OTP_RESEND_SECONDS }
    })
  }

  const persist = async (target: DbOrTx, previous?: typeof authChallenges.$inferSelect) => {
    await target.update(authChallenges).set({ consumedAt: new Date() })
      .where(and(eq(authChallenges.kind, input.kind), eq(authChallenges.identifier, input.identifier), isNull(authChallenges.consumedAt)))

    await target.insert(authChallenges).values({
      id,
      tokenHash: hashToken(token),
      codeHash: hashCode(id, code),
      kind: input.kind,
      identifier: input.identifier,
      userId: input.userId ?? null,
      payload: input.payload,
      maxAttempts: Math.min(input.maxAttempts ?? config.AUTH_OTP_MAX_ATTEMPTS, config.AUTH_OTP_MAX_ATTEMPTS),
      attempts: previous?.attempts ?? input.attempts ?? 0,
      resendCount: previous ? previous.resendCount + 1 : input.resendCount ?? 0,
      expiresAt,
      resendAfter: new Date(Date.now() + resendSeconds * 1000),
    })
  }

  if (input.kind === 'email_login' || input.kind === 'email_register' || input.kind === 'password_recovery') {
    await db.transaction(async tx => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`email-otp:${input.kind}:${input.identifier}`}, 0))`)
      const [previous] = await tx.select().from(authChallenges).where(and(eq(authChallenges.kind, input.kind),
        eq(authChallenges.identifier, input.identifier), isNull(authChallenges.consumedAt), gt(authChallenges.expiresAt, new Date())))
        .orderBy(desc(authChallenges.createdAt), desc(authChallenges.id)).limit(1).for('update')
      if (input.resendToken && previous?.tokenHash !== hashToken(input.resendToken)) throw new BadRequestError('درخواست تأیید معتبر نیست؛ دوباره از ابتدا تلاش کنید')
      if (previous) {
        const wait = Math.ceil((previous.resendAfter.getTime() - Date.now()) / 1000)
        if (wait > 0) throw new AppError(429, 'cooldown', `ارسال مجدد تا ${wait} ثانیه دیگر امکان‌پذیر است`, { retryAfter: wait })
        if (previous.attempts >= previous.maxAttempts || previous.resendCount >= config.AUTH_OTP_MAX_RESENDS) {
          throw new ForbiddenError('تعداد تلاش یا ارسال به حد مجاز رسیده است؛ پس از پایان اعتبار دوباره تلاش کنید')
        }
      }
      await persist(tx, previous)
    })
  } else await persist(db)

  return {
    token,
    code,
    expiresAt,
    expiresIn: Math.max(0, Math.ceil((expiresAt.getTime() - Date.now()) / 1000)),
    resendAfter: resendSeconds,
  }
}

export async function findChallenge(db: DbOrTx, token: string, kind?: ChallengeKind) {
  const row = await db.query.authChallenges.findFirst({ where: (t) => eq(t.tokenHash, hashToken(token)) })
  if (!row || (kind && row.kind !== kind)) throw new BadRequestError('درخواست تأیید معتبر نیست؛ دوباره از ابتدا تلاش کنید')
  if (row.consumedAt) throw new BadRequestError('درخواست تأیید مصرف شده است؛ دوباره از ابتدا تلاش کنید')
  if (row.expiresAt <= new Date()) throw new AppError(410, 'challenge_expired', 'درخواست تأیید منقضی شده است؛ از ابتدا کد جدید درخواست کنید')
  if (smsKinds.includes(row.kind)) row.maxAttempts = Math.min(row.maxAttempts, SMS_MAX_ATTEMPTS)
  if (row.attempts >= row.maxAttempts) {
    if (smsKinds.includes(row.kind)) throw lockedOtp()
    throw new ForbiddenError('تعداد تلاش‌ها بیش از حد مجاز است؛ کد جدید دریافت کنید')
  }
  return row
}

export async function verifyChallengeCode(db: DbOrTx, token: string, code: string, kind?: ChallengeKind, deferConsumption = false) {
  const row = await findChallenge(db, token, kind)
  if (!codeMatches(row.id, row.codeHash, code)) {
    const [updated] = await db
      .update(authChallenges)
      .set({ attempts: sql`${authChallenges.attempts} + 1` })
      .where(and(eq(authChallenges.id, row.id), isNull(authChallenges.consumedAt), gt(authChallenges.expiresAt, new Date()), sql`${authChallenges.attempts} < ${row.maxAttempts}`))
      .returning({ attempts: authChallenges.attempts })
    if (!updated || updated.attempts >= row.maxAttempts) {
      if (smsKinds.includes(row.kind)) throw lockedOtp()
      throw new ForbiddenError('تعداد تلاش‌ها بیش از حد مجاز است؛ کد جدید دریافت کنید')
    }
    throw new BadRequestError('کد تأیید نامعتبر است', { attemptsRemaining: row.maxAttempts - updated.attempts })
  }
  if (deferConsumption) return row
  const consumed = await consumeChallenge(db, row.id, row.maxAttempts)
  if (!consumed) throw new BadRequestError('کد تأیید قبلاً استفاده شده یا منقضی شده است')
  return row
}

export async function consumeChallenge(db: DbOrTx, challengeId: string, maxAttempts?: number): Promise<boolean> {
  const [consumed] = await db
    .update(authChallenges)
    .set({ consumedAt: new Date() })
    .where(and(eq(authChallenges.id, challengeId), isNull(authChallenges.consumedAt), gt(authChallenges.expiresAt, new Date()),
      maxAttempts === undefined ? undefined : sql`${authChallenges.attempts} < ${maxAttempts}`))
    .returning({ id: authChallenges.id })
  return Boolean(consumed)
}

export async function recordChallengeFailure(db: DbOrTx, challengeId: string, attempts: number, maxAttempts: number): Promise<never> {
  const [updated] = await db
    .update(authChallenges)
    .set({ attempts: sql`${authChallenges.attempts} + 1` })
    .where(and(eq(authChallenges.id, challengeId), isNull(authChallenges.consumedAt), gt(authChallenges.expiresAt, new Date())))
    .returning({ attempts: authChallenges.attempts })
  const next = updated?.attempts ?? attempts + 1
  if (next >= maxAttempts) throw new ForbiddenError('تعداد تلاش‌ها بیش از حد مجاز است؛ دوباره وارد شوید')
  throw new BadRequestError('کد تأیید نامعتبر است', { attemptsRemaining: maxAttempts - next })
}

export async function assertCanResend(db: DbOrTx, token: string) {
  const row = await findChallenge(db, token)
  const config = getConfig()
  if (row.resendCount >= config.AUTH_OTP_MAX_RESENDS) {
    throw new ForbiddenError('حداکثر تعداد ارسال مجدد انجام شده است؛ کمی بعد دوباره تلاش کنید')
  }
  const waitSeconds = Math.ceil((row.resendAfter.getTime() - Date.now()) / 1000)
  if (waitSeconds > 0) throw new AppError(429, 'cooldown', `ارسال مجدد تا ${waitSeconds} ثانیه دیگر امکان‌پذیر است`, { retryAfter: waitSeconds })
  return row
}
