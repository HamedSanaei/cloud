import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../../src/app.js'
import { authChallenges, users } from '../../src/db/schema.js'
import { getConfig } from '../../src/config.js'
import { dbAvailable, getTestContext, testLogger, truncateAll } from '../helpers.js'
import { createSession, registerUser } from '../../src/modules/auth/service.js'
import { createTotpSecret, encryptTotpSecret, generateTotpCode } from '../../src/modules/auth/totp.js'

// SMS is the first authentication factor for passwordless phone login.
// Email registration and password recovery still require ownership proof.
const skip = !dbAvailable || getConfig().AUTH_DELIVERY_MODE !== 'log'

describe.skipIf(skip)('site-wide single-step sign-in (integration)', () => {
  let app: FastifyInstance
  let ctx: Awaited<ReturnType<typeof getTestContext>>

  beforeAll(async () => {
    ctx = await getTestContext()
    await truncateAll(ctx.db)
    app = await buildApp({ db: ctx.db, queues: ctx.queues, logger: testLogger })
    await app.ready()
  })

  afterAll(async () => {
    await app?.close()
    await ctx?.close()
  })

  it('adds a phone with session-bound SMS proof and rejects competing accounts and bypass attempts', async () => {
    const mobile = '+989128880133'
    const accounts = await Promise.all(['phone-profile-a@fixture.test', 'phone-profile-b@fixture.test'].map(async email => {
      const user = await registerUser(ctx.db, { email, password: 'SafePassword123!' })
      const session = await createSession(ctx.db, user.id, {})
      return { user, headers: { authorization: `Bearer ${session.token}` } }
    }))
    const post = (owner: typeof accounts[number], path: string, payload: object) =>
      app.inject({ method: 'POST', url: `/api/auth/account-phone/${path}`, headers: owner.headers, payload })
    expect((await app.inject({ method: 'PUT', url: '/api/profile', payload: { mobile }, headers: accounts[0]!.headers })).statusCode).toBe(422)
    const first = await Promise.all(accounts.map(account => post(account, 'start', { mobile })))
    expect(first.map(response => response.statusCode).sort()).toEqual([202, 429])
    const winner = first.findIndex(response => response.statusCode === 202)
    const owner = accounts[winner]!, other = accounts[1 - winner]!
    const routeData = first[winner]!.json().data as { token: string; developmentCode: string }
    const proof = { token: routeData.token, code: routeData.developmentCode }
    expect((await post(other, 'verify', proof)).statusCode).toBe(403)
    expect((await post(owner, 'verify', { ...proof, code: proof.code === '000000' ? '000001' : '000000' })).statusCode).toBe(400)
    expect((await app.inject({ url: '/api/profile', headers: owner.headers })).json().data).toMatchObject({ mobile: '', mobileVerified: false })
    await ctx.db.update(authChallenges).set({ expiresAt: new Date(0) }).where(eq(authChallenges.userId, owner.user.id))
    expect((await post(owner, 'verify', proof)).statusCode).toBe(410)
    const second = (await post(owner, 'start', { mobile: '09128880133' })).json().data
    const results = await Promise.all([1, 2].map(() => post(owner, 'verify', { token: second.token, code: second.developmentCode })))
    expect(results.map(response => response.statusCode).sort()).toEqual([200, 400])
    expect((await app.inject({ url: '/api/profile', headers: owner.headers })).json().data).toMatchObject({ mobile, mobileVerified: true })
    expect((await post(other, 'start', { mobile })).statusCode).toBe(409)
  })

  it('keeps email verification for signup but signs in immediately with a correct password', async () => {
    const start = await app.inject({ method: 'POST', url: '/api/v1/auth/register/start', payload: { email: 'otp@test.local', password: 'SafePassword123!' } })
    expect(start.statusCode).toBe(202)
    const first = start.json<{ data: { challengeToken: string; developmentCode: string } }>().data
    const verified = await app.inject({ method: 'POST', url: '/api/v1/auth/challenge/verify', payload: { token: first.challengeToken, code: first.developmentCode } })
    expect(verified.statusCode).toBe(200)

    const invalid = await app.inject({ method: 'POST', url: '/api/v1/auth/login/start', payload: { email: 'otp@test.local', password: 'wrong' } })
    expect(invalid.statusCode).toBe(401)

    const signedIn = await app.inject({ method: 'POST', url: '/api/v1/auth/login/start', payload: { email: 'otp@test.local', password: 'SafePassword123!' } })
    expect(signedIn.statusCode).toBe(200)
    const data = signedIn.json<{ data: { token: string; user: { role: string; twoFactorEnabled: boolean }; challengeToken?: string } }>().data
    expect(data.token).toMatch(/^cls_/)
    expect(data.user.role).toBe('user')
    expect(data.user.twoFactorEnabled).toBe(false)
    expect(data.challengeToken).toBeUndefined()
    const me = await app.inject({ url: '/api/v1/auth/me', headers: { authorization: 'Bearer ' + data.token } })
    expect(me.statusCode).toBe(200)
  })

  it('does not require TOTP for an admin even with an old two-factor-enabled record', async () => {
    await ctx.db.update(users).set({ role: 'admin', twoFactorEnabled: true }).where(eq(users.email, 'otp@test.local'))
    const signedIn = await app.inject({ method: 'POST', url: '/api/v1/auth/login/start', payload: { email: 'otp@test.local', password: 'SafePassword123!' } })
    expect(signedIn.statusCode).toBe(200)
    const data = signedIn.json<{ data: { token: string; user: { role: string; twoFactorEnabled: boolean }; challengeToken?: string } }>().data
    expect(data.user.role).toBe('admin')
    expect(data.user.twoFactorEnabled).toBe(false)
    expect(data.challengeToken).toBeUndefined()

    const headers = { authorization: 'Bearer ' + data.token }
    const setup = await app.inject({ method: 'POST', url: '/api/v1/auth/2fa/setup', headers })
    expect(setup.statusCode).toBe(403)
    const enabled = await app.inject({ method: 'POST', url: '/api/v1/auth/2fa/enable', headers, payload: { code: '123456' } })
    expect(enabled.statusCode).toBe(403)
    const verify = await app.inject({ method: 'POST', url: '/api/v1/auth/2fa/verify', payload: { token: 'a'.repeat(24), code: '123456' } })
    expect(verify.statusCode).toBe(403)
  })

  it('retains cooldown on password-recovery email challenges', async () => {
    const start = await app.inject({ method: 'POST', url: '/api/v1/auth/password/forgot', payload: { email: 'otp@test.local' } })
    const token = start.json<{ data: { challengeToken: string } }>().data.challengeToken
    const resend = await app.inject({ method: 'POST', url: '/api/v1/auth/challenge/resend', payload: { token } })
    expect(resend.statusCode).toBe(429)
    expect(resend.json<{ error: string }>().error).toBe('cooldown')
  })

  it('requires SMS ownership for phone-only login but no additional TOTP', async () => {
    const unknown = await app.inject({ method: 'POST', url: '/api/v1/auth/phone/start', payload: { mobile: '09123456789' } })
    expect(unknown.statusCode).toBe(400)
    const start = await app.inject({ method: 'POST', url: '/api/v1/auth/register/phone/start', payload: { mobile: '۰۹۱۲۳۴۵۶۷۸۹', firstName: 'Test' } })
    expect(start.statusCode).toBe(202)
    const challenge = start.json<{ data: { challengeToken: string; developmentCode: string } }>().data
    const pending = await app.inject({ method: 'POST', url: '/api/v1/auth/phone/start', payload: { mobile: '09123456789' } })
    expect(pending.statusCode).toBe(400)
    const verified = await app.inject({ method: 'POST', url: '/api/v1/auth/challenge/verify', payload: { token: challenge.challengeToken, code: challenge.developmentCode } })
    expect(verified.statusCode).toBe(200)
    const user = await ctx.db.query.users.findFirst({ where: t => eq(t.mobile, '+989123456789') })
    expect(user).toBeTruthy()
    await ctx.db.update(users).set({ twoFactorEnabled: true }).where(eq(users.id, user!.id))

    const login = await app.inject({ method: 'POST', url: '/api/v1/auth/phone/start', payload: { mobile: '09123456789' } })
    expect(login.statusCode).toBe(202)
    const sms = login.json<{ data: { challengeToken: string; developmentCode: string } }>().data
    const signedIn = await app.inject({ method: 'POST', url: '/api/v1/auth/challenge/verify', payload: { token: sms.challengeToken, code: sms.developmentCode } })
    expect(signedIn.statusCode).toBe(200)
    const data = signedIn.json<{ data: { token: string; user: { twoFactorEnabled: boolean }; challengeToken?: string } }>().data
    expect(data.token).toMatch(/^cls_/)
    expect(data.challengeToken).toBeUndefined()
    expect(data.user.twoFactorEnabled).toBe(false)
  })

  it('accepts a recovered password only on a verified phone and requires configured TOTP', async () => {
    const mobile = '+989121234567'
    const { id } = await registerUser(ctx.db, { email: 'phone-password@test.local', mobile, password: 'Initial-password123!' })
    const post = (path: string, payload: object) => app.inject({ method: 'POST', url: `/api${path}`, payload, remoteAddress: '192.0.2.150' })
    const login = (password: string) => post('/auth/phone/password', { mobile: '۰۹۱۲۱۲۳۴۵۶۷', password })
    expect((await login('Initial-password123!')).statusCode).toBe(401)
    await ctx.db.update(users).set({ mobileVerifiedAt: new Date() }).where(eq(users.id, id))
    const recovered = await post('/auth/password/forgot/phone', { mobile })
    expect(recovered.statusCode).toBe(202)
    const { challengeToken, developmentCode } = recovered.json().data
    expect((await post('/auth/password/reset', { token: challengeToken, code: developmentCode, password: 'Recovered-password123!' })).statusCode).toBe(200)
    expect((await login('Initial-password123!')).statusCode).toBe(401)
    expect((await login('Recovered-password123!')).json().data.token).toMatch(/^cls_/)

    const secret = createTotpSecret()
    await ctx.db.update(users).set({ twoFactorEnabled: true, totpSecretEncrypted: encryptTotpSecret(secret) }).where(eq(users.id, id))
    const step = await login('Recovered-password123!')
    expect(step.statusCode).toBe(202)
    expect(step.json().data.challengeType).toBe('totp')
    expect(step.json().data.token).toBeUndefined()
    const verified = await post('/auth/2fa/verify', { token: step.json().data.challengeToken, code: generateTotpCode(secret) })
    expect(verified.json().data.token).toMatch(/^cls_/)
  })

  it('persists accepted legal profile fields and revokes only the selected owned session', async () => {
    const owner = await registerUser(ctx.db, { email: 'legal-profile@test.local', password: 'FixturePassword123!' })
    const foreign = await registerUser(ctx.db, { email: 'foreign-session@test.local', password: 'FixturePassword123!' })
    const [current, target, spared, other] = await Promise.all([
      createSession(ctx.db, owner.id, {}), createSession(ctx.db, owner.id, {}),
      createSession(ctx.db, owner.id, {}), createSession(ctx.db, foreign.id, {}),
    ])
    const headers = { authorization: `Bearer ${current.token}` }
    const profileUrl = '/api/profile'
    expect((await app.inject({ method: 'PUT', url: profileUrl, headers, payload: { firstName: 'نام تازه', legalEnabled: true, companyName: 'شرکت آزمایشی' } })).statusCode).toBe(200)
    expect((await app.inject({ url: profileUrl, headers })).json().data).toMatchObject({ firstName: 'نام تازه', legalEnabled: true, companyName: 'شرکت آزمایشی' })
    expect((await app.inject({ method: 'PUT', url: profileUrl, headers, payload: { firstName: 'x'.repeat(101) } })).json().message).toContain('حداکثر ۱۰۰ نویسه')

    const end = (id: string) => app.inject({ method: 'DELETE', url: '/api/sessions/' + id, headers })
    expect((await end(other.sessionId)).statusCode).toBe(404)
    expect((await end(current.sessionId)).statusCode).toBe(404)
    expect((await end(target.sessionId)).statusCode).toBe(200)
    const list = (await app.inject({ url: '/api/sessions', headers })).json().data as { id: string }[]
    expect(list.map(item => item.id).sort()).toEqual([current.sessionId, spared.sessionId].sort())
    expect((await app.inject({ url: '/api/auth/me', headers: { authorization: `Bearer ${target.token}` } })).statusCode).toBe(401)
  })

  it('verifies a real address for a phone account and protects subsequent email changes', async () => {
    const account = await registerUser(ctx.db, { email: 'phone.989000000000@accounts.serverhub.invalid', password: 'FixturePassword123!' })
    await registerUser(ctx.db, { email: 'claimed-address@test.local', password: 'FixturePassword123!' })
    const [current, other] = await Promise.all([createSession(ctx.db, account.id, {}), createSession(ctx.db, account.id, {})])
    const headers = { authorization: `Bearer ${current.token}` }
    const request = (path: string, payload: object, token = current.token) => app.inject({ method: 'POST', url: '/api/auth/account-email/' + path,
      headers: { authorization: `Bearer ${token}` }, remoteAddress: '192.0.2.152', payload })
    expect((await app.inject({ url: '/api/profile', headers })).json().data).toMatchObject({ email: '', emailVerified: false })
    expect((await request('start', { email: account.email })).statusCode).toBe(400)
    const conflict = await request('start', { email: ' CLAIMED-ADDRESS@test.local ' })
    expect(conflict.statusCode).toBe(409)
    expect(conflict.json().message).toContain('ایمیل دیگری')
    const initial = await request('start', { email: ' Fresh-Address@test.local ' })
    expect(initial.statusCode, initial.body).toBe(202)
    const proof = { token: initial.json().data.token, code: initial.json().data.developmentCode }
    expect((await request('verify', proof, other.token)).statusCode).toBe(403)
    expect((await request('verify', proof)).statusCode).toBe(200)
    expect((await request('verify', proof)).statusCode).toBe(400)
    expect((await app.inject({ url: '/api/profile', headers })).json().data).toMatchObject({ email: 'fresh-address@test.local', emailVerified: true })
    const replacement = 'new-address@test.local'
    expect((await request('start', { email: replacement })).statusCode).toBe(403)
    await ctx.db.update(authChallenges).set({ resendAfter: new Date(0) }).where(eq(authChallenges.userId, account.id))
    const change = await request('start', { email: replacement, password: 'FixturePassword123!' })
    expect(change.statusCode, change.body).toBe(202)
    expect((await app.inject({ url: '/api/profile', headers })).json().data.email).toBe('fresh-address@test.local')
    expect((await request('verify', { token: change.json().data.token, code: change.json().data.developmentCode })).statusCode).toBe(200)
    expect((await app.inject({ url: '/api/profile', headers })).json().data).toMatchObject({ email: replacement, emailVerified: true })
  })
})
