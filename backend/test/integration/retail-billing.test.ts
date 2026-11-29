import { nativePeriod } from '../../src/modules/pricing/periods.js'
import type { ProviderBillingOption } from '../../src/modules/providers/provider.interface.js'
import type { CustomerProvider } from '../../src/modules/providers/customer.interface.js'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { getTestContext, truncateAll, dbAvailable, type TestContext } from '../helpers.js'
import { subscriptions, users, fxRates, servers, providerProducts, settings } from '../../src/db/schema.js'
import { createSession, registerUser } from '../../src/modules/auth/service.js'
import { buildApp } from '../../src/app.js'
import { testLogger } from '../helpers.js'
import { syncProviderCatalog, enableAllOffersForSale, findOfferByProductAndLocation } from '../../src/modules/catalog/service.js'
import { getProvider, registerProvider, registerConfiguredProviders } from '../../src/modules/providers/registry.js'
import { euroMarketSource, setFxRate, updatePricingRules } from '../../src/modules/pricing/service.js'
import { renewalPrice } from '../../src/modules/pricing/renewal.js'
import { createQuote } from '../../src/modules/quotes/service.js'
import { createOrderFromQuote } from '../../src/modules/orders/service.js'
import { applyWalletTransaction, ensureDefaultWallet, creditWallet } from '../../src/modules/wallets/service.js'
import { handleProvision, handleRenewalSweep } from '../../src/modules/provisioning/handlers.js'

// Provider transport is an isolated fixture; wallet, quote, order and renewal use PostgreSQL.
describe.skipIf(!dbAvailable)('hourly billing and grandfathered daily boundaries', () => {
  let ctx: TestContext
  beforeAll(async () => {
    ctx = await getTestContext()
    await truncateAll(ctx.db)
    await setFxRate(ctx.db, '620000', { source: 'market', note: euroMarketSource })
    const original = getProvider('leaseweb')
    registerProvider({
      ...original,
      id: 'hetzner',
      async syncCatalog() {
        const catalog = await original.syncCatalog()
        return { ...catalog, offers: catalog.offers.map((offer) => ({ ...offer, provider: 'hetzner', category: 'cloud' as const, billingOptions: [{ billingCycle: 'hourly', amount: '0.0055' }, ...offer.billingOptions] })) }
      },
    })
    await syncProviderCatalog(ctx.db, getProvider('hetzner'), { mode: 'live' })
    await enableAllOffersForSale(ctx.db, 'hetzner')
  })
  afterAll(async () => { registerConfiguredProviders(); await ctx.close() })
  afterEach(() => vi.useRealTimers())

  async function buy(period: 'hourly' | 'daily' | 'monthly', email: string) {
    const user = await registerUser(ctx.db, { email, password: 'Retail-boundary-123!' })
    const wallet = await ensureDefaultWallet(ctx.db, user.id)
    await creditWallet(ctx.db, user.id, wallet.id, 1000000000, { type: 'manual_credit' })
    const offer = await findOfferByProductAndLocation(ctx.db, 'hetzner', 'VPS02_4', 'FRA-01')
    const quote = await createQuote(ctx.db, {
      userId: user.id, offerId: offer!.id, locationCode: 'FRA-01',
      billingOption: period === 'monthly' ? (offer!.billingOptions as ProviderBillingOption[]).find(o => nativePeriod(o) === 'monthly')! : { billingCycle: 'hourly' }, billingPeriod: period, operatingSystem: 'ubuntu-24.04',
    })
    const result = await createOrderFromQuote(ctx.db, { userId: user.id, quoteId: quote.id, walletId: wallet.id, hostname: `retail-${period}` })
    await handleProvision(ctx, { orderId: result.order.id })
    const subscription = await ctx.db.query.subscriptions.findFirst({ where: (t) => eq(t.orderId, result.order.id) })
    return { quote, order: result.order, subscription: subscription!, wallet }
  }

  it('charges from the booked decimal allowance and preserves the provider allowance for legacy purchases', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000
    vi.setSystemTime(hour + 3000)
    await setFxRate(ctx.db, '620000', { source: 'market', note: euroMarketSource })
    const product = (await findOfferByProductAndLocation(ctx.db, 'hetzner', 'VPS02_4', 'FRA-01'))!
    const raw = 20 * 2 ** 40, allowance = 20e12
    const old = await buy('monthly', 'traffic-legacy-tier@test.local')
    await ctx.db.update(providerProducts).set({ raw: { providerIncludedTrafficBytes: raw } }).where(eq(providerProducts.id, product.id))
    const purchased = await buy('monthly', 'traffic-decimal-tier@test.local')
    await ctx.db.update(providerProducts).set({ raw: product.raw }).where(eq(providerProducts.id, product.id))
    await ctx.db.insert(providerProducts).values({ provider: 'hetzner', providerProductId: 'tier-fixture:EUR',
      providerCurrency: 'EUR', name: 'Fixture traffic tier', locationId: product.locationId, vcpu: 1, memoryMb: 1024, diskGb: 10, lastSyncedAt: new Date(),
      raw: { trafficTariff: { source: 'hetzner-server-type-location', location: 'FRA-01', currency: 'EUR', grossPerTb: '1' } } })
    await ctx.db.update(settings).set({ updatedAt: new Date(hour) }).where(eq(settings.key, 'billing.hetzner_traffic_cutover'))
    for (const [i, entry] of [old, purchased].entries()) await ctx.db.update(servers).set({
      providerServerId: `fixture:${i + 70}`, activatedAt: new Date(hour + 1),
    }).where(eq(servers.id, entry.subscription.serverId!))
    const provider = getProvider('hetzner')
    const customer: CustomerProvider = {
      inspect: async id => ({ providerServerId: id, state: 'active', metadata: { serverType: 'tier-fixture', location: 'FRA-01',
        includedTrafficBytes: raw, outgoingTrafficBytes: allowance + 1 } }),
      submit: vi.fn(), observe: vi.fn(), actionHistory: vi.fn(), absent: vi.fn(), metrics: vi.fn(), images: vi.fn(), resizeOptions: vi.fn(), console: vi.fn(),
    }
    registerProvider({ ...provider, customer })
    try {
      const historicalInvoice = await ctx.db.query.invoices.findFirst({ where: t => eq(t.orderId, old.order.id) })
      await Promise.all([handleRenewalSweep(ctx), handleRenewalSweep(ctx)])
      const period = (serverId: string) => ctx.db.query.hetznerTrafficPeriods.findFirst({ where: t => eq(t.serverId, serverId) })
      expect(await period(old.subscription.serverId!)).toMatchObject({ includedBytes: raw, paidBlocks: 0 })
      expect(await period(purchased.subscription.serverId!)).toMatchObject({ includedBytes: allowance, paidBlocks: 1 })
      const entries = await ctx.db.query.walletTransactions.findMany({ where: t => eq(t.walletId, purchased.wallet.id) })
      expect(entries.filter(entry => entry.type === 'traffic_overage')).toHaveLength(1)
      const latestHistorical = await ctx.db.query.invoices.findFirst({ where: t => eq(t.id, historicalInvoice!.id) })
      expect(latestHistorical?.snapshot).toEqual(historicalInvoice?.snapshot)
      expect(purchased.quote.pricingSnapshot).toMatchObject({ trafficAllowance: { includedBytes: allowance, providerIncludedBytes: raw } })
    } finally {
      registerProvider(provider)
      for (const entry of [old, purchased]) await ctx.db.update(servers).set({ terminatedAt: new Date(), status: 'terminated' })
        .where(eq(servers.id, entry.subscription.serverId!))
    }
  })

  it('settles incremental Hetzner traffic for both periods and retries low funds without double charging', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000
    vi.setSystemTime(hour + 10_000)
    await setFxRate(ctx.db, '620000', { source: 'market', note: euroMarketSource })
    const hourly = await buy('hourly', 'traffic-hourly@test.local'), monthly = await buy('monthly', 'traffic-monthly@test.local')
    const product = (await findOfferByProductAndLocation(ctx.db, 'hetzner', 'VPS02_4', 'FRA-01'))!
    await ctx.db.insert(providerProducts).values({ provider: 'hetzner', providerProductId: 'traffic-fixture:EUR', providerCurrency: 'EUR', name: 'Fixture traffic',
      locationId: product.locationId, vcpu: 1, memoryMb: 1024, diskGb: 10, lastSyncedAt: new Date(),
      raw: { trafficTariff: { source: 'hetzner-server-type-location', location: 'FRA-01', currency: 'EUR', grossPerTb: '1.0000' } } })
    await ctx.db.update(settings).set({ updatedAt: new Date(hour) }).where(eq(settings.key, 'billing.hetzner_traffic_cutover'))
    for (const [suffix, product] of [[1, hourly], [2, monthly]] as const) {
      await ctx.db.update(servers).set({ providerServerId: `fixture:${suffix}`, activatedAt: new Date(hour + 1) }).where(eq(servers.id, product.subscription.serverId!))
    }
    const provider = getProvider('hetzner')
    let usage = 999_999_999
    let futureRateId: typeof fxRates.$inferSelect.id | undefined
    const customer: CustomerProvider = {
      inspect: async id => ({ providerServerId: id, state: 'active', metadata: { serverType: 'traffic-fixture',
        location: 'FRA-01', includedTrafficBytes: 1_000_000_000, outgoingTrafficBytes: usage } }),
      submit: vi.fn(), observe: vi.fn(), actionHistory: vi.fn(), absent: vi.fn(), metrics: vi.fn(), images: vi.fn(), resizeOptions: vi.fn(), console: vi.fn(),
    }
    registerProvider({ ...provider, customer })
    const rows = async (walletId: string) => (await ctx.db.query.walletTransactions.findMany({ where: t => eq(t.walletId, walletId) })).filter(t => t.type === 'traffic_overage')
    try {
      const prepaid = (await ctx.db.query.invoices.findFirst({ where: t => eq(t.orderId, monthly.order.id) }))!
      await handleRenewalSweep(ctx)
      expect(await rows(monthly.wallet.id)).toHaveLength(0)
      // Simulate low funds using the real wallet posting helper.
      const available = (await ctx.db.query.wallets.findFirst({ where: t => eq(t.id, monthly.wallet.id) }))!.balanceRial
      await applyWalletTransaction(ctx.db, monthly.order.userId, monthly.wallet.id, { amountRial: available, type: 'manual_debit' })
      usage = 1_000_000_001
      vi.setSystemTime(hour + 3_600_000 + 20_000)
      await Promise.all([handleRenewalSweep(ctx), handleRenewalSweep(ctx)])
      expect(await rows(hourly.wallet.id)).toHaveLength(1)
      const charged = (await rows(hourly.wallet.id))[0]!
      expect(charged.amountRial).toBe(-77)
      const invoice = (await ctx.db.query.invoices.findFirst({ where: t => eq(t.id, charged.referenceId!) }))!
      expect(invoice.totalRial).toBe(hourly.order.totalRial + 77)
      expect(await ctx.db.query.invoiceItems.findMany({ where: t => eq(t.invoiceId, invoice.id) })).toHaveLength(2)
      expect((await ctx.db.query.subscriptions.findFirst({ where: t => eq(t.id, hourly.subscription.id) }))!.priceRial).toBe(hourly.order.totalRial)
      expect(await rows(monthly.wallet.id)).toHaveLength(0)
      expect((await ctx.db.query.hetznerTrafficPeriods.findFirst({ where: t => eq(t.serverId, monthly.subscription.serverId!) }))?.paidBlocks).toBe(0)
      await creditWallet(ctx.db, monthly.order.userId, monthly.wallet.id, 1000, { type: 'manual_credit' })
      await Promise.all([handleRenewalSweep(ctx), handleRenewalSweep(ctx)])
      expect((await rows(monthly.wallet.id)).map(debit => debit.amountRial)).toEqual([-77])
      usage = 1_100_000_001
      vi.setSystemTime(hour + 2 * 3_600_000 + 20_000)
      const futureRate = await setFxRate(ctx.db, '1240000', { source: 'market', note: euroMarketSource })
      futureRateId = futureRate.id
      await handleRenewalSweep(ctx)
      expect((await rows(monthly.wallet.id)).map(debit => debit.amountRial).sort()).toEqual([-155, -77])
      expect((await ctx.db.query.invoices.findFirst({ where: t => eq(t.id, prepaid.id) }))?.snapshot).toEqual(prepaid.snapshot)
      expect((await ctx.db.query.subscriptions.findFirst({ where: t => eq(t.id, monthly.subscription.id) }))?.priceRial).toBe(monthly.order.totalRial)
    } finally {
      registerProvider(provider)
      if (futureRateId !== undefined) await ctx.db.delete(fxRates).where(eq(fxRates.id, futureRateId))
      await ctx.db.update(servers).set({ terminatedAt: new Date(), status: 'terminated' }).where(eq(servers.id, hourly.subscription.serverId!))
      await ctx.db.update(servers).set({ terminatedAt: new Date(), status: 'terminated' }).where(eq(servers.id, monthly.subscription.serverId!))
    }
  })

  it('blocks a new daily quote while preserving grandfathered daily records', async () => {
    await expect(buy('daily', 'daily-blocked@test.local')).rejects.toMatchObject({ code: 'validation_error' })
    const purchase = await buy('hourly', 'legacy-daily@test.local')
    const end = new Date(purchase.subscription.currentPeriodStart.getTime() + 86400000)
    await ctx.db.update(subscriptions).set({ billingInterval: 'DAILY', currentPeriodEnd: end, nextInvoiceAt: end, nextDueAt: end }).where(eq(subscriptions.id, purchase.subscription.id))
    await handleRenewalSweep(ctx)
    const preserved = await ctx.db.query.subscriptions.findFirst({ where: t => eq(t.id, purchase.subscription.id) })
    expect(preserved!.billingInterval).toBe('DAILY')
    expect(preserved!.currentPeriodEnd).toEqual(end)
  })

  it('never debits early and charges only once when concurrent sweeps cross an hourly boundary', async () => {
    const purchase = await buy('hourly', 'hourly-boundary@test.local')
    expect(purchase.subscription.currentPeriodEnd.getTime() - purchase.subscription.currentPeriodStart.getTime()).toBe(3600000)
    const before = (await ctx.db.query.wallets.findFirst({ where: (t) => eq(t.id, purchase.wallet.id) }))!.balanceRial
    await handleRenewalSweep(ctx)
    expect((await ctx.db.query.wallets.findFirst({ where: (t) => eq(t.id, purchase.wallet.id) }))!.balanceRial).toBe(before)
    const due = new Date(Date.now() - 1000)
    await ctx.db.update(subscriptions).set({ currentPeriodEnd: due, nextInvoiceAt: due, nextDueAt: due }).where(eq(subscriptions.id, purchase.subscription.id))
    await Promise.all([handleRenewalSweep(ctx), handleRenewalSweep(ctx)])
    const after = (await ctx.db.query.wallets.findFirst({ where: (t) => eq(t.id, purchase.wallet.id) }))!.balanceRial
    expect(before - after).toBe(purchase.order.totalRial)
    const invoices = await ctx.db.query.invoices.findMany({ where: (t) => eq(t.subscriptionId, purchase.subscription.id) })
    expect(invoices.map((invoice) => invoice.status)).toEqual(['paid'])
    const renewed = await ctx.db.query.subscriptions.findFirst({ where: (t) => eq(t.id, purchase.subscription.id) })
    expect(renewed!.currentPeriodEnd.getTime() - renewed!.currentPeriodStart.getTime()).toBe(3600000)
  })
  it('keeps hourly due times anchored across delayed postings, debits each period once and exposes historical schedule context', async () => {
    const purchase = await buy('hourly', 'hourly-no-drift@test.local')
    const firstDue = purchase.subscription.currentPeriodEnd.getTime()
    const before = (await ctx.db.query.wallets.findFirst({ where: t => eq(t.id, purchase.wallet.id) }))!.balanceRial
    vi.useFakeTimers({ toFake: ['Date'] })
    for (let period = 0; period < 3; period++) {
      vi.setSystemTime(firstDue + period * 3600000 + (period + 1) * 60000)
      await setFxRate(ctx.db, '620000', { source: 'market', note: euroMarketSource })
      await Promise.all([handleRenewalSweep(ctx), handleRenewalSweep(ctx)])
      const sub = (await ctx.db.query.subscriptions.findFirst({ where: t => eq(t.id, purchase.subscription.id) }))!
      expect(sub.currentPeriodStart.getTime()).toBe(firstDue + period * 3600000)
      expect(sub.nextInvoiceAt.getTime()).toBe(firstDue + (period + 1) * 3600000)
    }
    const debits = (await ctx.db.query.walletTransactions.findMany({ where: t => eq(t.walletId, purchase.wallet.id) })).filter(t => t.type === 'renewal')
    expect(debits).toHaveLength(3); expect(new Set(debits.map(t => t.idempotencyKey)).size).toBe(3)
    expect((await ctx.db.query.wallets.findFirst({ where: t => eq(t.id, purchase.wallet.id) }))!.balanceRial).toBe(before - 3 * purchase.order.totalRial)
    await ctx.db.update(users).set({ timezone: 'Asia/Dubai' }).where(eq(users.id, purchase.order.userId))
    const session = await createSession(ctx.db, purchase.order.userId, {}), headers = { authorization: `Bearer ${session.token}` }
    const app = await buildApp({ db: ctx.db, queues: ctx.queues, logger: testLogger })
    try {
      expect((await app.inject({ url: '/api/auth/me', headers })).json().data.timezone).toBe('Asia/Dubai')
      const rows = (await app.inject({ url: '/api/wallets/transactions', headers })).json().data.filter((t: { type: string }) => t.type === 'renewal')
      expect(rows.map((t: { scheduledAt: string }) => t.scheduledAt).sort()).toEqual([0, 1, 2].map(p => new Date(firstDue + p * 3600000).toISOString()))
      const renewalIds = new Set(debits.map(t => t.idempotencyKey!.slice(8)))
      const invoiceRows = (await app.inject({ url: '/api/invoices', headers })).json().data.filter((i: { id: string }) => renewalIds.has(i.id))
      expect(invoiceRows).toHaveLength(3); expect(invoiceRows.every((i: { paidAt: string }) => i.paidAt)).toBe(true)
      const postingTimes = invoiceRows.map((i: { paidAt: string }) => Date.parse(i.paidAt)).sort((a: number, b: number) => a - b)
      expect(postingTimes[1] - postingTimes[0]).toBe(61 * 60000)
      expect(postingTimes[2] - postingTimes[1]).toBe(61 * 60000)
    } finally { await app.close() }
  })
  it('prices each new hour using fresh FX, with an exact immutable invoice and one debit on retries', async () => {
    await setFxRate(ctx.db, '620000', { source: 'market', note: euroMarketSource })
    const purchase = await buy('hourly', 'changing-hour@test.local')
    const before = (await ctx.db.query.wallets.findFirst({ where: t => eq(t.id, purchase.wallet.id) }))!.balanceRial
    const due = new Date(Date.now() - 1000)
    await ctx.db.update(subscriptions).set({ currentPeriodEnd: due, nextInvoiceAt: due, nextDueAt: due }).where(eq(subscriptions.id, purchase.subscription.id))
    await setFxRate(ctx.db, '1240000', { source: 'market', note: euroMarketSource })
    await Promise.all([handleRenewalSweep(ctx), handleRenewalSweep(ctx)])
    const invoice = (await ctx.db.query.invoices.findMany({ where: t => eq(t.subscriptionId, purchase.subscription.id) }))[0]!
    expect(invoice.totalRial).toBe(8525)
    expect(before - (await ctx.db.query.wallets.findFirst({ where: t => eq(t.id, purchase.wallet.id) }))!.balanceRial).toBe(8525)
    expect(invoice.snapshot).toMatchObject({ fxRate: '1240000.000000', totalRial: 8525, ledgerPrecisionRial: 1 })
    await setFxRate(ctx.db, '2480000', { source: 'market', note: euroMarketSource })
    await handleRenewalSweep(ctx)
    expect((await ctx.db.query.invoices.findFirst({ where: t => eq(t.id, invoice.id) }))!.snapshot).toEqual(invoice.snapshot)
    const debits = (await ctx.db.query.walletTransactions.findMany({ where: t => eq(t.walletId, purchase.wallet.id) })).filter(t => t.type === 'renewal')
    expect(debits).toHaveLength(1); expect(debits[0]!.amountRial).toBe(-invoice.totalRial)
  })
  it('keeps a prepaid monthly invoice and dates unchanged after FX rises; only the next paid month reprices', async () => {
    await setFxRate(ctx.db, '620000', { source: 'market', note: euroMarketSource })
    const purchase = await buy('monthly', 'fixed-month@test.local')
    const before = (await ctx.db.query.wallets.findFirst({ where: t => eq(t.id, purchase.wallet.id) }))!.balanceRial
    const original = await ctx.db.query.invoices.findFirst({ where: t => eq(t.orderId, purchase.order.id) })
    await setFxRate(ctx.db, '1860000', { source: 'market', note: euroMarketSource })
    await handleRenewalSweep(ctx)
    expect((await ctx.db.query.subscriptions.findFirst({ where: t => eq(t.id, purchase.subscription.id) }))!.priceRial).toBe(purchase.order.totalRial)
    expect((await ctx.db.query.wallets.findFirst({ where: t => eq(t.id, purchase.wallet.id) }))!.balanceRial).toBe(before)
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(purchase.subscription.currentPeriodEnd.getTime() + 1000)
    await setFxRate(ctx.db, '1860000', { source: 'market', note: euroMarketSource })
    await handleRenewalSweep(ctx)
    const next = (await ctx.db.query.invoices.findMany({ where: t => eq(t.subscriptionId, purchase.subscription.id) }))[0]!
    expect(next.totalRial).toBe(purchase.order.totalRial * 3)
    expect(next.status).toBe('paid')
    expect((await ctx.db.query.invoices.findFirst({ where: t => eq(t.id, original!.id) }))!.snapshot).toEqual(original!.snapshot)
  })
  it('uses the margin in force for a missed hour and the newer margin for the next renewal', async () => {
    const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000 + 3_600_000
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(hour + 60_000)
    await setFxRate(ctx.db, '620000', { source: 'market', note: euroMarketSource })
    const original = await updatePricingRules(ctx.db, 'hetzner', { markupPercent: 0, markupFixedRial: 0 })
    const purchase = await buy('hourly', 'hourly-historical-margin@test.local')
    vi.setSystemTime(hour + 3_600_000 + 60_000)
    const changed = await updatePricingRules(ctx.db, 'hetzner', { markupPercent: 25, markupFixedRial: 0 })
    const missed = await renewalPrice(ctx.db, purchase.order.id, 'HOURLY', new Date(hour + 120_000))
    const next = await renewalPrice(ctx.db, purchase.order.id, 'HOURLY', new Date())
    expect(missed).toMatchObject({ totalRial: purchase.quote.totalRial, ruleVersion: original.updatedAt.toISOString() })
    expect(next.totalRial).toBeGreaterThan(missed.totalRial)
    expect(next.ruleVersion).toBe(changed.updatedAt.toISOString())
  })

  it('records an unpriceable hour once and renews a different subscription on concurrent retries', async () => {
    const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000 + 7_200_000
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(hour + 60_000)
    await setFxRate(ctx.db, '620000', { source: 'market', note: euroMarketSource })
    const blocked = await buy('hourly', 'missing-hour-fx@test.local')
    const healthy = await buy('hourly', 'eligible-hour-fx@test.local')
    const balance = async (id: string) => (await ctx.db.query.wallets.findFirst({ where: t => eq(t.id, id) }))!.balanceRial
    const blockedBalance = await balance(blocked.wallet.id)
    const healthyBalance = await balance(healthy.wallet.id)
    const blockedDue = blocked.subscription.currentPeriodEnd
    // Simulate a pricing gap followed by a valid current observation.
    await ctx.db.delete(fxRates)
    vi.setSystemTime(hour + 7_320_000)
    await setFxRate(ctx.db, '1240000')
    const healthyDue = new Date(Date.now() - 1_000)
    await ctx.db.update(subscriptions).set({ currentPeriodEnd: healthyDue, nextInvoiceAt: healthyDue, nextDueAt: healthyDue }).where(eq(subscriptions.id, healthy.subscription.id))
    await Promise.all([handleRenewalSweep(ctx), handleRenewalSweep(ctx)])

    expect(await balance(blocked.wallet.id)).toBe(blockedBalance)
    expect(await ctx.db.query.invoices.findMany({ where: t => eq(t.subscriptionId, blocked.subscription.id) })).toHaveLength(0)
    const unchanged = await ctx.db.query.subscriptions.findFirst({ where: t => eq(t.id, blocked.subscription.id) })
    expect(unchanged?.currentPeriodEnd).toEqual(blockedDue)
    const events = await ctx.db.query.auditLogs.findMany({ where: (t, { and }) => and(eq(t.targetId, blocked.subscription.id), eq(t.action, 'subscription.renewal_blocked')) })
    expect(events).toHaveLength(1)
    expect(events[0]!.metadata).toMatchObject({ dueAt: blockedDue.toISOString(), code: 'renewal_fx_unavailable' })
    const receipts = await ctx.db.query.invoices.findMany({ where: t => eq(t.subscriptionId, healthy.subscription.id) })
    expect(receipts).toHaveLength(1)
    expect(receipts[0]).toMatchObject({ status: 'paid', totalRial: 8525 })
    expect(healthyBalance - await balance(healthy.wallet.id)).toBe(8525)
    const debits = await ctx.db.query.walletTransactions.findMany({ where: t => eq(t.referenceId, healthy.subscription.id) })
    expect(debits).toHaveLength(1)
    expect(debits[0]).toMatchObject({ type: 'renewal', walletId: healthy.wallet.id, amountRial: -8525 })
  })

  it('automatically settles missing historical hours with the latest approved EUR and records one critical alert', async () => {
    const hour = Math.ceil(Date.now() / 3_600_000) * 3_600_000 + 3_600_000
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(hour + 60_000)
    await setFxRate(ctx.db, '620000', { source: 'market', note: euroMarketSource })
    const purchase = await buy('hourly', 'hourly-approved-fallback@test.local')
    const id = purchase.subscription.id
    const due = purchase.subscription.currentPeriodEnd
    const initial = await ctx.db.query.invoices.findFirst({ where: t => eq(t.orderId, purchase.order.id) })
    await ctx.db.delete(fxRates)
    vi.setSystemTime(due.getTime() - 25 * 3_600_000)
    const old = await setFxRate(ctx.db, '640000', { source: 'market', note: euroMarketSource })
    vi.setSystemTime(due.getTime() + 3 * 3_600_000 + 1000)
    await handleRenewalSweep(ctx)
    await setFxRate(ctx.db, '840000', { source: 'market', note: euroMarketSource })
    const latest = await setFxRate(ctx.db, '1240000', { source: 'market', note: euroMarketSource })
    await setFxRate(ctx.db, '9900000')
    await Promise.all([handleRenewalSweep(ctx), handleRenewalSweep(ctx)])
    const receipts = await ctx.db.query.invoices.findMany({ where: t => eq(t.subscriptionId, id), orderBy: (t, { asc }) => [asc(t.dueAt)] })
    expect(receipts).toHaveLength(3)
    for (const [index, invoice] of receipts.entries()) {
      expect(invoice.status).toBe('paid')
      expect(invoice.dueAt).toEqual(new Date(due.getTime() + index * 3_600_000))
      expect(invoice.snapshot).toMatchObject({ fxRateId: index === 0 ? old.id : latest.id, fxFallback: true,
        fxSelectionPolicy: 'latest_available_approved_observation', periodStart: invoice.dueAt!.toISOString() })
      const debit = await ctx.db.query.walletTransactions.findMany({ where: t => eq(t.idempotencyKey, `renewal:${invoice.id}`) })
      expect(debit).toHaveLength(1)
      expect(debit[0]).toMatchObject({ amountRial: -invoice.totalRial, metadata: { fxRateId: index === 0 ? old.id : latest.id } })
    }
    expect(receipts[0]!.snapshot).toMatchObject({ fxAgeMs: expect.any(Number) })
    expect((receipts[0]!.snapshot as { fxAgeMs: number }).fxAgeMs).toBeGreaterThan(24 * 3_600_000)
    expect((await ctx.db.query.invoices.findFirst({ where: t => eq(t.id, initial!.id) }))!.snapshot).toEqual(initial!.snapshot)
    const alerts = await ctx.db.query.auditLogs.findMany({ where: t => eq(t.targetId, id) })
    expect(alerts.filter(row => (row.metadata as { code?: string } | null)?.code === 'renewal_fx_fallback')).toHaveLength(1)
    expect(await ctx.db.query.systemEvents.findFirst({ where: (t, { and, sql }) => and(eq(t.level, 'critical'), sql`${t.metadata}->>'subscriptionId' = ${id}`) })).toBeTruthy()
    const operator = await registerUser(ctx.db, { email: 'critical-op@test.local', password: 'Retail-boundary-123!' })
    await ctx.db.update(users).set({ role: 'admin' }).where(eq(users.id, operator.id))
    const session = await createSession(ctx.db, operator.id, {})
    const headers = { authorization: `Bearer ${session.token}` }
    const app = await buildApp({ db: ctx.db, queues: ctx.queues, logger: testLogger })
    try {
      expect((await app.inject({ url: '/api/admin/settings/renewal-alerts', headers })).statusCode).toBe(403)
      await ctx.db.update(users).set({ role: 'super_admin' }).where(eq(users.id, operator.id))
      const result = await app.inject({ url: '/api/admin/settings/logs?level=critical', headers })
      expect(result.statusCode, result.body).toBe(200)
      expect(result.json().data.items.filter((item: { metadata: { subscriptionId?: string } }) => item.metadata.subscriptionId === id))
        .toEqual(expect.arrayContaining([expect.objectContaining({ service: 'audit' }), expect.objectContaining({ service: 'billing' })]))
    } finally {
      await app.close()
    }
  })
})
