import { randomUUID, createHash } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { eq, inArray } from 'drizzle-orm'
import { buildApp } from '../../src/app.js'
import * as config from '../../src/config.js'
import { chargeRequests, customerActivity, orders, servers, smsOutbox, ticketReplyEmails, users, walletTransactions } from '../../src/db/schema.js'
import { createSession, registerUser } from '../../src/modules/auth/service.js'
import { ensureDefaultWallet } from '../../src/modules/wallets/service.js'
import { dispatchTicketReplyEmails, ticketReplyMessage } from '../../src/modules/tickets/email.js'
import { dispatchSms, smsPreference, updateSmsPreference } from '../../src/modules/notifications/sms.js'
import { dbAvailable, getTestContext, testLogger, truncateAll } from '../helpers.js'

const merchant = '11111111-1111-4111-8111-111111111111' // Synthetic, never sent to a real gateway.
describe.skipIf(!dbAvailable)('site wallet gateway and ticket ownership integration', () => {
  let ctx: Awaited<ReturnType<typeof getTestContext>>, app: FastifyInstance, sequence = 0
  let creates = 0, mismatch = false, timeout = false
  let referenceOverride: string | undefined
  const invoices = new Map<string, string>()
  beforeAll(async () => {
    ctx = await getTestContext(); await truncateAll(ctx.db)
    vi.spyOn(config, 'getConfig').mockReturnValue({ ...config.getConfig(), DATA_AUTHORITY: 'site', TABAPAY_ENABLED: true,
      TABAPAY_MERCHANT: merchant, TABAPAY_SANDBOX: true, FRONTEND_URL: 'https://example.test' })
    app = await buildApp({ db: ctx.db, queues: ctx.queues, logger: testLogger }); await app.ready()
  })
  beforeEach(() => {
    creates = 0; mismatch = false; timeout = false
    referenceOverride = undefined
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toMatch(/^https:\/\/api\.tabapay\.ir\/v1\/sandbox\/(create|verify)$/)
      expect(init.redirect).toBe('error')
      const form = init.body as FormData
      if (url.endsWith('/create')) {
        creates++
        if (timeout) throw new Error('simulated ambiguous create')
        const token = randomUUID(); invoices.set(token, String(form.get('amount')))
        return new Response(JSON.stringify({ responseCode: 1, status: 'success', token, url: `https://api.tabapay.ir/sandbox/pay/${token}` }))
      }
      const token = String(form.get('token')), amount = invoices.get(token)
      expect(form.get('amount')).toBe(amount)
      return new Response(JSON.stringify({ responseCode: '2', status: 'success', token,
        amount: Number(amount) + (mismatch ? 10 : 0), shaparakRefNumber: referenceOverride ?? BigInt('0x' + token.replaceAll('-', '')).toString() }))
    }))
  })
  afterAll(async () => { await app?.close(); await ctx?.close(); vi.restoreAllMocks(); vi.unstubAllGlobals() })
  async function account(admin = false) {
    const user = await registerUser(ctx.db, { email: `wallet-ticket-${++sequence}@test.local`, password: 'Fixture-only-123!' })
    if (admin) await ctx.db.update(users).set({ role: 'admin' }).where(eq(users.id, user.id))
    const wallet = await ensureDefaultWallet(ctx.db, user.id)
    return { user, wallet, remoteAddress: `192.0.2.${sequence}`, headers: { authorization: `Bearer ${(await createSession(ctx.db, user.id, {})).token}` } }
  }
  async function intent(a: Awaited<ReturnType<typeof account>>, key = randomUUID(), amountToman = 20000) {
    const response = await app.inject({ method: 'POST', url: '/api/wallets/recharges', remoteAddress: a.remoteAddress, headers: { ...a.headers, 'idempotency-key': key }, payload: { amountToman } })
    expect(response.statusCode).toBe(200)
    return response.json().data as { id: string; status: string; paymentUrl: string | null }
  }
  async function balance(walletId: string) { return (await ctx.db.query.wallets.findFirst({ where: t => eq(t.id, walletId) }))!.balanceRial }

  it('provisions a single wallet at account creation and rejects legacy create requests', async () => {
    const a = await account()
    for (const isDefault of [true, false]) {
      const response = await app.inject({ method: 'POST', url: '/api/wallets', headers: a.headers, payload: { name: 'second', isDefault } })
      expect(response.statusCode).toBe(409)
    }
    expect((await app.inject({ url: '/api/wallets', headers: a.headers })).json().data).toEqual([expect.objectContaining({ id: a.wallet.id })])
  })
  it('lists persisted TabaPay results for the financial admin without duplicating callbacks or listing offline charges', async () => {
    const a = await account(), b = await account(), admin = await account(true)
    const one = await intent(a), two = await intent(b, randomUUID(), 31000)
    await ctx.db.insert(chargeRequests).values({ userId: a.user.id, number: 'OFFLINE-TRANSACTION', amountRial: 999000, status: 'approved' })
    const token = one.paymentUrl!.split('/').pop()
    for (let i = 0; i < 2; i++) expect((await app.inject('/api/v1/payments/tabapay/callback?token=' + token)).statusCode).toBe(302)
    const url = '/api/admin/console/finance/tabapay'
    expect((await app.inject({ url, headers: a.headers })).statusCode).toBe(403)
    expect((await app.inject({ url, headers: admin.headers })).statusCode).toBe(403)
    await ctx.db.update(users).set({ role: 'super_admin' }).where(eq(users.id, admin.user.id))
    const response = await app.inject({ url, headers: admin.headers })
    expect(response.statusCode).toBe(200)
    const relevant = response.json().data.items.filter((row: { id: string }) => [one.id, two.id].includes(row.id))
    expect(relevant).toEqual([
      expect.objectContaining({ id: two.id, userId: b.user.id, amountRial: 310000, status: 'pending', createdAt: expect.any(String) }),
      expect.objectContaining({ id: one.id, userId: a.user.id, amountRial: 200000, status: 'succeeded', providerReference: expect.stringMatching(/^\d+$/) }),
    ])
    expect(response.body).not.toMatch(/OFFLINE-TRANSACTION|gatewayToken|merchantFingerprint/)
  })

  it('scopes activity to one customer, records request outcomes, and keeps distinct final evidence and stable cursors', async () => {
    const owner = await account(), other = await account(), admin = await account(true)
    const path = '/api/admin/console/users/' + owner.user.id + '/activity'
    const attempt = (url: string, method: 'POST' | 'PATCH', payload: object, headers = owner.headers) =>
      app.inject({ url, method, payload, headers })
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: owner.user.email, password: 'Fixture-only-123!' } })
    expect(login.statusCode).toBe(200)
    const observed = await attempt('/api/customer-activity/page', 'POST', { page: 'wallet' })
    expect(observed.statusCode).toBe(200)
    const rejected = await attempt('/api/users/me?otp=fixture-url-secret', 'PATCH', { firstName: { secret: 'fixture-body-secret' } })
    expect(rejected.statusCode).toBe(422)
    const created = await attempt('/api/tickets', 'POST', { department: 'technical', title: 'Timeline fixture', description: 'fixture-ticket-secret' })
    expect(created.statusCode).toBe(200)
    const payment = await intent(owner)
    await attempt('/api/customer-activity/page', 'POST', { page: 'servers' }, other.headers)
    await ctx.db.update(customerActivity).set({ occurredAt: new Date('2026-01-01T00:00:00.123Z') })
      .where(inArray(customerActivity.id, [String(observed.headers['x-request-id']), String(rejected.headers['x-request-id'])]))

    expect((await app.inject({ url: path, headers: owner.headers })).statusCode).toBe(403)
    const read = (url: string) => app.inject({ url, headers: admin.headers })
    const complete = await read(path)
    expect(complete.statusCode).toBe(200)
    expect(complete.headers['cache-control']).toBe('private, no-store')
    expect(complete.json().data.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ action: 'login', result: 'success' }),
      expect.objectContaining({ action: 'profile_update', result: 'failed', httpStatus: 422, referenceId: null }),
      expect.objectContaining({ action: 'ticket_create', result: 'success', referenceId: created.json().data.id }),
      expect.objectContaining({ action: 'payment_create', result: 'accepted', operation: { kind: 'payment', id: payment.id, status: 'pending' } }),
    ]))
    expect(complete.body).not.toMatch(/fixture-(ticket|url|body)-secret|Fixture-only-123!|page.servers/)
    const failed = await read(path + '?result=failed')
    expect(failed.json().data.items).toHaveLength(1)
    const all = complete.json().data.items.map((event: { id: string }) => event.id)
    const scanned: string[] = []
    let cursor: string | null = null
    do {
      const response = await read(path + '?limit=1' + (cursor ? '&cursor=' + cursor : ''))
      expect(response.statusCode).toBe(200)
      scanned.push(response.json().data.items[0].id)
      cursor = response.json().data.nextCursor
    } while (cursor && scanned.length <= all.length)
    expect(scanned).toEqual(all)
    expect((await read('/api/admin/console/users/' + other.user.id + '/activity?cursor=' + all[0])).statusCode).toBe(404)
  })

  it('persists a single intent on concurrent retry and never credits on creation', async () => {
    const a = await account(), key = randomUUID()
    const [first, second] = await Promise.all([intent(a, key), intent(a, key)])
    expect(first.id).toBe(second.id); expect(creates).toBe(1); expect(await balance(a.wallet.id)).toBe(0)
    expect((await intent(a, key)).paymentUrl).toMatch(/^https:\/\/api\.tabapay\.ir\/sandbox\/pay\//)
  })
  it('credits exactly the frozen Rial gross amount once across concurrent verifies and callback replay', async () => {
    const a = await account(), payment = await intent(a)
    const verify = () => app.inject({ method: 'POST', url: `/api/wallets/recharges/${payment.id}/verify`, headers: a.headers, payload: {} })
    expect((await Promise.all([verify(), verify()])).every(r => r.statusCode === 200)).toBe(true)
    const token = payment.paymentUrl!.split('/').pop()!
    const callback = await app.inject(`/api/v1/payments/tabapay/callback?token=${token}&amount=1&status=error`)
    expect(callback.statusCode).toBe(302)
    expect(callback.headers.location).toBe(`https://example.test/wallet?payment=${payment.id}`)
    expect(await balance(a.wallet.id)).toBe(200000)
    const ledger = await ctx.db.query.walletTransactions.findMany({ where: t => eq(t.referenceId, payment.id) })
    expect(ledger).toHaveLength(1); expect(ledger[0]!.amountRial).toBe(200000)
    const notices = await app.inject({ url: '/api/notifications', headers: a.headers })
    expect(notices.json().data).toEqual([expect.objectContaining({ title: 'کیف پول شارژ شد', href: '/wallet' })])
    const [charge] = (await app.inject({ url: '/api/charge-requests', headers: a.headers })).json().data
    expect(charge).toMatchObject({ paymentId: payment.id, paymentStatus: 'succeeded', paymentReference: expect.stringMatching(/^\d+$/) })
    expect(charge.invoiceNumber).toBeUndefined()
  })
  it('tracks the same owned request and preserves historical payment references', async () => {
    const a = await account(), b = await account(), payment = await intent(a)
    const [charge] = (await app.inject({ url: '/api/charge-requests', headers: a.headers })).json().data
    const url = '/api/charge-requests/' + charge.id
    expect((await app.inject({ url, headers: b.headers })).statusCode).toBe(404)
    expect((await app.inject({ url, headers: a.headers })).json().data).toMatchObject({ paymentId: payment.id, status: 'processing', paymentStatus: 'pending' })
    expect(creates).toBe(1)
    const [historical] = await ctx.db.insert(chargeRequests).values({ userId: a.user.id, number: 'PAY-HISTORICAL', amountRial: 200000, status: 'approved', invoiceNumber: '4500123' }).returning()
    const detail = (await app.inject({ url: '/api/charge-requests/' + historical!.id, headers: a.headers })).json().data
    expect(detail.paymentReference).toBe('4500123')
    expect(detail.invoiceNumber).toBeUndefined()
  })

  it('returns the complete seven-day and high-volume daily ledger through stable pages', async () => {
    const a = await account(), foreign = await account()
    const now = new Date('2026-11-19T12:00:00Z')
    const transaction = { walletId: a.wallet.id, userId: a.user.id, type: 'renewal' as const, amountRial: -1000, balanceBeforeRial: 2000, balanceAfterRial: 1000 }
    await ctx.db.insert(walletTransactions).values([
      ...Array.from({ length: 168 }, (_, index) => ({ ...transaction, createdAt: new Date(now.getTime() - (index < 80 ? 1 : 2 + index % 5) * 86400000 + 60000) })),
      { ...transaction, createdAt: new Date(now.getTime() - 8 * 86400000) },
      { ...transaction, walletId: foreign.wallet.id, userId: foreign.user.id, createdAt: new Date(now.getTime() - 3000) },
    ])
    for (const [days, count] of [[1, 80], [7, 168]]) {
      const query = new URLSearchParams({ since: new Date(now.getTime() - days! * 86400000).toISOString(), until: now.toISOString(), limit: '50' })
      const ids = []
      let offset: number | null = 0
      while (offset !== null) {
        query.set('offset', String(offset))
        const { data, pagination } = (await app.inject({ url: '/api/wallets/transactions?' + query, headers: a.headers })).json()
        ids.push(...data.map((row: { id: string }) => row.id))
        offset = pagination.nextOffset
      }
      expect(ids).toHaveLength(count!)
      expect(new Set(ids).size).toBe(count!)
    }
  })
  it('rejects foreign wallets, foreign receipt reads and forged webhooks', async () => {
    const a = await account(), b = await account(), payment = await intent(a)
    expect((await app.inject({ method: 'POST', url: '/api/wallets/recharges', headers: { ...b.headers, 'idempotency-key': randomUUID() }, payload: { walletId: a.wallet.id, amountToman: 20000 } })).statusCode).toBe(404)
    expect((await app.inject({ url: `/api/wallets/recharges/${payment.id}`, headers: b.headers })).statusCode).toBe(404)
    const token = payment.paymentUrl!.split('/').pop()!
    expect((await app.inject({ method: 'POST', url: '/api/v1/payments/tabapay/callback', payload: { token, amount: 200000 } })).statusCode).toBe(403)
    expect(await balance(a.wallet.id)).toBe(0)
    const response = await app.inject({ method: 'POST', url: '/api/v1/payments/tabapay/callback', headers: { authorize: createHash('md5').update(merchant).digest('hex') }, payload: { token } })
    expect(response.json()).toEqual({ status: 'success' }); expect(await balance(a.wallet.id)).toBe(200000)
  })
  it('never credits a provider amount mismatch', async () => {
    const a = await account(), payment = await intent(a); mismatch = true
    const response = await app.inject({ method: 'POST', url: `/api/wallets/recharges/${payment.id}/verify`, headers: a.headers, payload: {} })
    expect(response.json().data.status).toBe('pending'); expect(await balance(a.wallet.id)).toBe(0)
  })
  it('rolls back the entire credit when the issuer reference was already used by a different payment', async () => {
    const a = await account(), first = await intent(a), second = await intent(a)
    referenceOverride = '987654321'
    const verify = (id: string) => app.inject({ method: 'POST', url: `/api/wallets/recharges/${id}/verify`, headers: a.headers, payload: {} })
    expect((await verify(first.id)).statusCode).toBe(200)
    expect((await verify(second.id)).statusCode).toBe(500)
    expect(await balance(a.wallet.id)).toBe(200000)
    expect(await ctx.db.query.walletTransactions.findMany({ where: t => eq(t.referenceId, second.id) })).toHaveLength(0)
    expect((await ctx.db.query.walletPayments.findFirst({ where: t => eq(t.id, second.id) }))!.status).toBe('pending')
  })
  it('rejects changed retry payloads and gateway bounds before another issuer create', async () => {
    const a = await account(), key = randomUUID(); await intent(a, key)
    const create = (amountToman: number, idempotencyKey = randomUUID()) => app.inject({ method: 'POST', url: '/api/wallets/recharges', remoteAddress: a.remoteAddress, headers: { ...a.headers, 'idempotency-key': idempotencyKey }, payload: { walletId: a.wallet.id, amountToman } })
    expect((await create(30000, key)).statusCode).toBe(409)
    expect((await create(9999)).statusCode).toBe(422)
    expect((await create(50000001)).statusCode).toBe(422)
    expect(creates).toBe(1); expect(await balance(a.wallet.id)).toBe(0)
  })
  it('does not recreate an ambiguous gateway request with the same key', async () => {
    const a = await account(), key = randomUUID(); timeout = true
    expect((await intent(a, key)).status).toBe('unknown')
    expect((await intent(a, key)).status).toBe('unknown')
    expect(creates).toBe(1); expect(await balance(a.wallet.id)).toBe(0)
  })
  async function serverFor(a: Awaited<ReturnType<typeof account>>) {
    const details = { userId: a.user.id, provider: 'hetzner', providerProductId: 'fixture', providerLocation: 'nbg1', hostname: 'support-fixture', operatingSystem: 'ubuntu' }
    const [order] = await ctx.db.insert(orders).values({ ...details, orderNumber: randomUUID(), totalRial: 1000 }).returning()
    return (await ctx.db.insert(servers).values({ ...details, orderId: order!.id, status: 'active', vcpu: 2, memoryMb: 2048, diskGb: 20, ipv4: '192.0.2.10' }).returning())[0]!
  }
  it('announces staff-created conversations once and counts unread conversations for only their owner', async () => {
    const owner = await account(), stranger = await account(), admin = await account(true)
    const post = (url: string, actor: typeof owner, payload: object) => app.inject({ method: 'POST', url, headers: actor.headers, payload })
    const get = (url: string, actor: typeof owner) => app.inject({ url, headers: actor.headers })
    const create = { requestId: randomUUID(), userId: owner.user.id, title: 'پیگیری سرویس', body: 'پیام نخست پشتیبانی', department: 'technical' }
    const second = { ...create, requestId: randomUUID() }, url = '/api/admin/console/tickets'
    await post(url, admin, create)
    await post(url, admin, create)
    await post(url, admin, second)
    const bell = (await get('/api/notifications', owner)).json().data
    expect(bell).toHaveLength(2)
    expect(bell).toEqual(expect.arrayContaining([expect.objectContaining({ href: '/tickets?ticket=' + create.requestId, title: 'پیام جدید پشتیبانی' })]))
    expect((await get('/api/notifications', stranger)).json().data).toEqual([])
    const summary = async (actor: typeof owner) => (await get('/api/tickets/summary', actor)).json().data.unread
    expect(await summary(owner)).toBe(2)
    expect(await summary(stranger)).toBe(0)
    await post(url + '/' + second.requestId + '/action', admin, { requestId: randomUUID(), reply: 'Another staff message' })
    expect(await summary(owner)).toBe(2)
    const path = '/api/tickets/' + second.requestId, detail = (await get(path, owner)).json().data
    const read = { replyIds: detail.replies.map((reply: { id: string }) => reply.id) }
    expect((await post(path + '/read', stranger, read)).statusCode).toBe(404)
    expect((await post(path + '/read', owner, read)).statusCode).toBe(200)
    expect(await summary(owner)).toBe(1)
    const first = (await get('/api/tickets/' + create.requestId, owner)).json().data
    await post('/api/tickets/' + create.requestId + '/read', owner, { replyIds: [first.replies[0].id] })
    expect(await summary(owner)).toBe(0)
  })
  it('keeps staff and customer messages in one authorized thread and queues the two channels once', async () => {
    const owner = await account(), stranger = await account(), admin = await account(true)
    await ctx.db.update(users).set({ emailVerifiedAt: new Date() }).where(eq(users.id, owner.user.id))
    const post = (url: string, actor: typeof owner, payload: object) => app.inject({ method: 'POST', url, headers: actor.headers, payload })
    const create = { requestId: randomUUID(), userId: owner.user.id, title: 'پیگیری سرویس', body: 'پیام نخست پشتیبانی', department: 'technical' }
    expect((await post('/api/admin/console/tickets', stranger, create)).statusCode).toBe(403)
    expect((await post('/api/admin/console/tickets', admin, create)).json().data.id).toBe(create.requestId)
    expect((await post('/api/admin/console/tickets', admin, create)).json().data.id).toBe(create.requestId)
    const customerPath = `/api/tickets/${create.requestId}`, adminPath = `/api/admin/console/tickets/${create.requestId}`
    const message = { requestId: randomUUID(), body: 'پیام تکمیلی مشتری' }
    expect((await post(customerPath + '/replies', stranger, message)).statusCode).toBe(404)
    const result = await post(customerPath + '/replies', owner, message)
    expect(result.statusCode).toBe(200)
    expect((await post(customerPath + '/replies', owner, message)).json()).toEqual(result.json())
    const open = await app.inject({ url: adminPath, headers: admin.headers })
    expect(open.json().data).toMatchObject({ status: 'review', replies: [
      { body: create.body, sender: admin.user.email, fromCustomer: false },
      { body: message.body, sender: owner.user.email, fromCustomer: true },
    ] })
    expect((await app.inject({ url: adminPath, headers: owner.headers })).statusCode).toBe(403)
    const reply = { requestId: randomUUID(), reply: 'نتیجه بررسی پشتیبانی' }
    expect((await post(adminPath + '/action', admin, reply)).json().data.status).toBe('answered')
    expect((await post(adminPath + '/action', admin, reply)).json().data.status).toBe('answered')
    const conversation = (await app.inject({ url: customerPath, headers: owner.headers })).json().data
    expect(conversation.replies).toMatchObject([
      { body: create.body, fromCustomer: false, read: false },
      { body: message.body, fromCustomer: true, read: true },
      { body: reply.reply, fromCustomer: false, read: false },
    ])
    const replyId = conversation.replies[2].id
    expect(await ctx.db.query.smsOutbox.findMany({ where: t => eq(t.eventId, `ticket-reply:${replyId}`) })).toHaveLength(1)
    const deliver = vi.fn<() => Promise<'retry' | 'accepted'>>().mockResolvedValueOnce('retry').mockResolvedValue('accepted')
    await dispatchTicketReplyEmails(ctx.db, deliver)
    await dispatchTicketReplyEmails(ctx.db, deliver)
    expect(deliver).toHaveBeenCalledTimes(1)
    await ctx.db.update(ticketReplyEmails).set({ nextAttemptAt: new Date(0) }).where(eq(ticketReplyEmails.replyId, replyId))
    await dispatchTicketReplyEmails(ctx.db, deliver)
    await dispatchTicketReplyEmails(ctx.db, deliver)
    expect(deliver).toHaveBeenCalledTimes(2)
    expect(deliver.mock.calls[1]).toEqual(deliver.mock.calls[0])
    expect(await ctx.db.query.ticketReplyEmails.findFirst({ where: t => eq(t.replyId, replyId) })).toMatchObject({ status: 'accepted', attempts: 2 })
    expect((await post(adminPath + '/action', admin, { requestId: randomUUID(), close: true })).json().data.status).toBe('closed')
    expect((await post(customerPath + '/replies', owner, { ...message, requestId: randomUUID() })).statusCode).toBe(409)
    expect((await app.inject({ url: adminPath, headers: admin.headers })).json().data.replies).toHaveLength(3)
  })

  it('lists only owned servers, accepts general tickets, rejects foreign references and exposes the saved relation to owner/admin', async () => {
    const a = await account(), b = await account(), admin = await account(true), server = await serverFor(a)
    const list = await app.inject({ url: '/api/tickets/servers', headers: a.headers })
    expect(list.json().data.map((s: { id: string }) => s.id)).toEqual([server.id])
    expect((await app.inject({ url: '/api/tickets/servers', headers: b.headers })).json().data).toEqual([])
    const ticket = { title: 'مشکل شبکه سرور', department: 'technical', description: 'شرح درخواست', serverId: server.id }
    expect((await app.inject({ method: 'POST', url: '/api/tickets', headers: b.headers, payload: ticket })).statusCode).toBe(404)
    const created = await app.inject({ method: 'POST', url: '/api/tickets', headers: a.headers, payload: ticket })
    expect(created.json().data.relatedServer).toMatchObject({ id: server.id, name: server.hostname, ip: server.ipv4 })
    const id = created.json().data.id
    const notices = await app.inject({ url: '/api/notifications', headers: a.headers })
    expect(notices.json().data).toEqual([expect.objectContaining({ title: 'تیکت ثبت شد', href: `/tickets?ticket=${id}` })])
    expect((await app.inject({ url: `/api/tickets/${id}`, headers: b.headers })).statusCode).toBe(404)
    expect((await app.inject({ url: '/api/admin/console/tickets', headers: b.headers })).statusCode).toBe(403)
    expect((await app.inject({ url: '/api/admin/console/tickets', headers: admin.headers })).json().data.items[0].relatedServer.id).toBe(server.id)
    expect((await app.inject({ method: 'POST', url: '/api/tickets', headers: b.headers, payload: { ...ticket, serverId: null } })).statusCode).toBe(200)
    await ctx.db.delete(servers).where(eq(servers.id, server.id)) // Disposable fixture only, no provider call.
    const historical = (await app.inject({ url: `/api/tickets/${id}`, headers: a.headers })).json().data
    expect(historical.serverId).toBeNull(); expect(historical.relatedServer.name).toBe(server.hostname)
    expect((await app.inject({ method: 'POST', url: '/api/tickets', headers: a.headers, payload: ticket })).statusCode).toBe(404)
  })

  it('delivers the email once while ticket SMS waits for valid credit and sends once after top-up', async () => {
    const owner = await account(), admin = await account(true)
    const mobile = '+989122000001'
    await ctx.db.update(users).set({ emailVerifiedAt: new Date(), mobile, mobileVerifiedAt: new Date() }).where(eq(users.id, owner.user.id))
    const c = config.getConfig()
    const previous = { AUTH_DELIVERY_MODE: c.AUTH_DELIVERY_MODE, PARSGREEN_SIGNATURE: c.PARSGREEN_SIGNATURE, PARSGREEN_FROM: c.PARSGREEN_FROM }
    const preference = await smsPreference(ctx.db, 'ticketReplied')
    Object.assign(c, { AUTH_DELIVERY_MODE: 'live', PARSGREEN_SIGNATURE: 'fixture-signature', PARSGREEN_FROM: '100000001' })
    await updateSmsPreference(ctx.db, admin.user.id, 'ticketReplied', true, preference.version)
    try {
      const ticket = await app.inject({ method: 'POST', url: '/api/tickets', headers: owner.headers,
        payload: { department: 'technical', title: 'کانال‌های اعلان', description: 'آزمون تحویل با دادهٔ ساختگی' } })
      expect(ticket.statusCode, ticket.body).toBe(200)
      const ticketId = ticket.json().data.id
      const request = { method: 'POST' as const, url: `/api/admin/console/tickets/${ticketId}/action`, headers: admin.headers,
        payload: { requestId: randomUUID(), reply: 'متن خصوصی پاسخ آزمایشی' } }
      expect((await app.inject(request)).statusCode).toBe(200)
      expect((await app.inject(request)).statusCode).toBe(200)
      const conversation = await app.inject({ url: `/api/tickets/${ticketId}`, headers: owner.headers })
      const replyId = conversation.json().data.replies.at(-1).id
      const matches = (headers: typeof owner.headers) => app.inject({ url: `/api/tickets?search=${ticketId.toUpperCase()}`, headers })
      expect((await matches(owner.headers)).json().data).toEqual([expect.objectContaining({ id: ticketId })])
      expect((await matches(admin.headers)).json().data).toEqual([])
      const mail = vi.fn(async (_to: string, _ticket: string, _reply: string, _createdAt: Date) => 'accepted' as const)
      const sms = vi.fn<NonNullable<Parameters<typeof dispatchSms>[1]>>().mockResolvedValue({})
      const readCredit = vi.fn<() => Promise<number>>().mockResolvedValueOnce(0).mockRejectedValueOnce(new Error('credit check unavailable')).mockResolvedValue(100_000)
      const sendSms = () => dispatchSms(ctx.db, sms, 5, readCredit)
      await Promise.all([dispatchTicketReplyEmails(ctx.db, mail), sendSms()])
      const saved = (await ctx.db.query.ticketReplies.findFirst({ where: t => eq(t.id, replyId) }))!
      expect(mail).toHaveBeenCalledExactlyOnceWith(owner.user.email, ticketId, replyId, saved.createdAt)
      expect(sms).not.toHaveBeenCalled()
      const smsEvent = `ticket-reply:${replyId}`
      const matchingSms = () => ctx.db.query.smsOutbox.findMany({ where: t => eq(t.eventId, smsEvent) })
      const makeDue = () => ctx.db.update(smsOutbox).set({ nextAttemptAt: new Date(0) }).where(eq(smsOutbox.eventId, smsEvent))
      expect(await matchingSms()).toEqual([expect.objectContaining({ status: 'waiting_credit', attempts: 0, attemptedAt: null })])
      await sendSms()
      expect(readCredit).toHaveBeenCalledTimes(1)
      await makeDue()
      await sendSms()
      expect(await matchingSms()).toEqual([expect.objectContaining({ status: 'waiting_credit_check', attempts: 0, attemptedAt: null })])
      expect(sms).not.toHaveBeenCalled()
      await makeDue()
      await Promise.all([dispatchTicketReplyEmails(ctx.db, mail), sendSms(), sendSms()])
      await sendSms()
      expect(mail).toHaveBeenCalledTimes(1)
      expect(sms).toHaveBeenCalledExactlyOnceWith(mobile, expect.stringContaining(ticketId), { stopOnUnknown: true })
      expect(await matchingSms()).toEqual([expect.objectContaining({ status: 'accepted', attempts: 1 })])
      const message = ticketReplyMessage('https://example.test', ticketId, replyId, saved.createdAt)
      const url = `https://example.test/tickets?ticket=${ticketId}`
      expect(message.text).toContain(url)
      expect(message.html.split(`href="${url}"`)).toHaveLength(3)
      expect(message.html).not.toContain(request.payload.reply)
      expect(message.text).not.toContain(request.payload.reply)
    } finally {
      await updateSmsPreference(ctx.db, admin.user.id, 'ticketReplied', preference.enabled, preference.version + 1)
      Object.assign(c, previous)
    }
  })
})
