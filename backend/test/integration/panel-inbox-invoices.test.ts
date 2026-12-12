import { randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../../src/app.js'
import { invoiceItems, invoices, orders, servers, smsOutbox, users } from '../../src/db/schema.js'
import { ProviderRetryableError } from '../../src/lib/errors.js'
import { createSession, registerUser } from '../../src/modules/auth/service.js'
import * as config from '../../src/config.js'
import * as delivery from '../../src/modules/auth/delivery.js'
import { dispatchSms, smsPreference, updateSmsPreference } from '../../src/modules/notifications/sms.js'
import { dispatchTicketCreatedEmails } from '../../src/modules/tickets/admin-email.js'
import { dispatchTicketReplyEmails } from '../../src/modules/tickets/email.js'
import { createSupportTicket, replyAsCustomer, staffTicketAction } from '../../src/modules/tickets/service.js'
import { applyWalletTransaction, creditWallet, ensureDefaultWallet } from '../../src/modules/wallets/service.js'
import { dbAvailable, getTestContext, testLogger, truncateAll, type TestContext } from '../helpers.js'

describe.skipIf(!dbAvailable)('admin inbox, independent ticket delivery and customer invoice detail', () => {
  let ctx: TestContext, app: FastifyInstance
  beforeAll(async () => {
    ctx = await getTestContext()
    await truncateAll(ctx.db)
    app = await buildApp({ db: ctx.db, queues: ctx.queues, logger: testLogger })
    await app.ready()
  })
  afterAll(async () => { await app?.close(); await ctx?.close() })

  async function account(role: 'admin' | 'super_admin' | 'user', mobile?: string) {
    const email = randomUUID() + '@example.test'
    const user = await registerUser(ctx.db, { email, password: 'Fixture-password-123!' })
    await ctx.db.update(users).set({ role, emailVerifiedAt: new Date(), ...(mobile ? { mobile, mobileVerifiedAt: new Date() } : {}) }).where(eq(users.id, user.id))
    const { token } = await createSession(ctx.db, user.id, {})
    return { id: user.id, email, headers: { authorization: 'Bearer ' + token } }
  }

  it('groups by customer, counts unanswered tickets for every admin, and queues each configured recipient once', async () => {
    const [first, second, customer] = await Promise.all([account('super_admin'), account('admin'), account('user')])
    const inbox = '/api/admin/console/inbox', settings = '/api/admin/console/ticket-email-recipients'
    const count = async (headers: typeof first.headers) => {
      const response = await app.inject({ url: inbox, headers })
      expect(response.statusCode).toBe(200)
      return response.json().data.tickets as number
    }
    const initial = await count(first.headers)
    const denied = await app.inject({ method: 'PATCH', url: settings, headers: second.headers, payload: { emails: [second.email] } })
    expect(denied.statusCode).toBe(403)
    const configured = await app.inject({ method: 'PATCH', url: settings, headers: first.headers,
      payload: { emails: [first.email, second.email, second.email.toUpperCase()] } })
    expect(configured.statusCode).toBe(200)
    expect(configured.json().data).toEqual([first.email, second.email].sort())

    const service = { department: 'technical', description: 'Report from fixture' }
    const [one, two] = await Promise.all([
      createSupportTicket(ctx.db, customer.id, { ...service, title: 'First ticket' }),
      createSupportTicket(ctx.db, customer.id, { ...service, title: 'Second ticket' }),
    ])
    const listing = await app.inject({ url: '/api/admin/console/tickets?limit=1', headers: first.headers })
    expect(listing.statusCode).toBe(200)
    expect(listing.json().data.items.map((item: { id: string; ownerId: string }) => [item.id, item.ownerId]).sort())
      .toEqual([[one.id, customer.id], [two.id, customer.id]].sort())
    expect(await count(first.headers)).toBe(initial + 2)
    const detail = { url: '/api/admin/console/tickets/' + one.id, headers: first.headers }
    expect((await app.inject(detail)).statusCode).toBe(200)
    expect(await count(first.headers)).toBe(initial + 2)
    expect(await count(second.headers)).toBe(initial + 2)
    await staffTicketAction(ctx.db, first.id, one.id, { requestId: randomUUID(), reply: 'Support reply' })
    expect(await count(first.headers)).toBe(initial + 1)
    expect(await count(second.headers)).toBe(initial + 1)
    await replyAsCustomer(ctx.db, customer.id, one.id, { requestId: randomUUID(), body: 'New evidence' })
    await replyAsCustomer(ctx.db, customer.id, one.id, { requestId: randomUUID(), body: 'Another message' })
    expect(await count(first.headers)).toBe(initial + 2)
    await staffTicketAction(ctx.db, first.id, two.id, { requestId: randomUUID(), close: true })
    expect(await count(first.headers)).toBe(initial + 1)

    const send = vi.fn(async () => 'accepted' as const)
    await dispatchTicketCreatedEmails(ctx.db, send)
    await dispatchTicketCreatedEmails(ctx.db, send)
    expect(send.mock.calls).toHaveLength(4)
    expect(send).toHaveBeenCalledWith(second.email, { id: one.id, title: 'First ticket' })
  })

  it('retries a definitive temporary ticket SMS rejection without replaying its accepted email', async () => {
    const prior = config.getConfig()
    const runtime = vi.spyOn(config, 'getConfig').mockReturnValue({ ...prior, AUTH_DELIVERY_MODE: 'live',
      PARSGREEN_SIGNATURE: 'fixture-only', PARSGREEN_FROM: 'fixture-sender' })
    try {
      const staff = await account('admin'), customer = await account('user', '+989120000124')
      const prefs = await smsPreference(ctx.db, 'ticketReplied')
      await updateSmsPreference(ctx.db, staff.id, 'ticketReplied', true, prefs.version)
      const ticket = await createSupportTicket(ctx.db, customer.id, { title: 'Retry', department: 'technical' })
      await staffTicketAction(ctx.db, staff.id, ticket.id, { requestId: randomUUID(), reply: 'Reply for test transport' })
      const where = and(eq(smsOutbox.key, 'ticketReplied'), eq(smsOutbox.userId, customer.id))
      const sendMail = vi.fn(async (_recipient: string) => 'accepted' as const)
      await dispatchTicketReplyEmails(ctx.db, sendMail)
      const sendSms = vi.fn(async () => ({})).mockRejectedValueOnce(new ProviderRetryableError('Confirmed zero accepted'))
      const readCredit = async () => 100_000
      await dispatchSms(ctx.db, sendSms, 5, readCredit)
      expect(await ctx.db.query.smsOutbox.findFirst({ where })).toMatchObject({ status: 'pending', attempts: 1 })
      await dispatchSms(ctx.db, sendSms, 5, readCredit)
      expect(sendSms).toHaveBeenCalledTimes(1)
      await ctx.db.update(smsOutbox).set({ nextAttemptAt: new Date(0) }).where(where)
      await dispatchSms(ctx.db, sendSms, 5, readCredit)
      await dispatchTicketReplyEmails(ctx.db, sendMail)
      expect(await ctx.db.query.smsOutbox.findFirst({ where })).toMatchObject({ status: 'accepted', attempts: 2 })
      expect(sendSms).toHaveBeenCalledTimes(2)
      expect(sendMail.mock.calls.filter(([recipient]) => recipient === customer.email)).toHaveLength(1)
    } finally { runtime.mockRestore() }
  })

  it('filters initial invoices by owned server ID and reads payment method from the purchase ledger', async () => {
    const customer = await account('user'), stranger = await account('user')
    const wallet = await ensureDefaultWallet(ctx.db, customer.id)
    await creditWallet(ctx.db, customer.id, wallet.id, 100_000, { type: 'manual_credit' })
    const offer = { userId: customer.id, walletId: wallet.id, provider: 'hetzner', providerProductId: 'fixture', providerLocation: 'hel1',
      hostname: 'Original', operatingSystem: 'Linux', billingInterval: 'HOURLY' as const, totalRial: 12345 }
    const [order] = await ctx.db.insert(orders).values({ ...offer, orderNumber: 'ORDER-FILTER-1', status: 'active' }).returning()
    const [server] = await ctx.db.insert(servers).values({ ...offer, orderId: order!.id, hostname: 'Renamed', vcpu: 2, memoryMb: 2048, diskGb: 20 }).returning()
    const [invoice] = await ctx.db.insert(invoices).values({ userId: customer.id, invoiceNumber: 'INV-FILTER-1', orderId: order!.id, status: 'paid',
      description: 'Original purchase', subtotalRial: 12345, taxRial: 0, totalRial: 12345, dueAt: new Date() }).returning()
    await ctx.db.insert(invoiceItems).values({ invoiceId: invoice!.id, description: 'Compute', quantity: 1, unitAmountRial: 12345, totalRial: 12345 })
    await applyWalletTransaction(ctx.db, customer.id, wallet.id, { type: 'purchase', amountRial: 12345, referenceType: 'order', referenceId: order!.id })
    const url = '/api/invoices?serverId=' + server!.id + '&status=paid&search=INV-FILTER'
    const response = await app.inject({ url, headers: customer.headers })
    expect(response.statusCode).toBe(200)
    expect(response.json().data.map((row: { number: string }) => row.number)).toEqual(['INV-FILTER-1'])
    expect((await app.inject({ url, headers: stranger.headers })).json().data).toEqual([])
    const detail = await app.inject({ url: '/api/invoices/' + invoice!.id, headers: customer.headers })
    expect(detail.json().data).toMatchObject({ order: { hostname: 'Original', billingInterval: 'HOURLY' }, paymentMethod: 'wallet',
      amount: 1234.5, items: [{ quantity: 1, unitAmountRial: 12345 }] })
  })

  it('shares a session-bound challenge across verified email and SMS and invalidates the old code on switch', async () => {
    const customer = await account('user', '+989120000125')
    const mocked = vi.spyOn(delivery, 'sendParsGreenSms').mockImplementation(async (_phone, text) => ({ developmentCode: text.match(/[0-9]{6}/)?.[0] }))
    const phone = await app.inject({ url: '/api/auth/operation-email/channels', headers: customer.headers })
    expect(phone.json().data).toMatchObject({ sms: expect.stringContaining('*'), email: expect.stringContaining('@') })
    const intent = { action: 'delete', key: randomUUID(), payload: { serverId: randomUUID(), hostname: 'fixture' } }
    const start = (channel: string) => app.inject({ method: 'POST', url: '/api/auth/operation-email/start', headers: customer.headers, payload: { ...intent, channel } })
    try {
      const email = await start('email')
      expect(email.statusCode).toBe(202)
      expect((await start('sms')).statusCode).toBe(429)
      const { authChallenges } = await import('../../src/db/schema.js')
      await ctx.db.update(authChallenges).set({ resendAfter: new Date(0) }).where(eq(authChallenges.userId, customer.id))
      const sms = await start('sms')
      expect(sms.statusCode).toBe(202)
      expect(mocked).toHaveBeenCalledTimes(1)
      expect(sms.json().data.token).not.toBe(email.json().data.token)
      const cancel = (token: string) => app.inject({ method: 'POST', url: '/api/auth/operation-email/cancel', headers: customer.headers, payload: { token } })
      expect((await cancel(email.json().data.token)).statusCode).toBe(400)
      expect((await cancel(sms.json().data.token)).json().data.cancelled).toBe(true)
    } finally { mocked.mockRestore() }
  })
})
