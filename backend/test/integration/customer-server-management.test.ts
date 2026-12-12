import { createHash, randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { EventEmitter, once } from 'node:events'
import { Socket } from 'node:net'
import { eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { getConfig, type HetznerConfig } from '../../src/config.js'
import { buildApp } from '../../src/app.js'
import { createHetznerProvider } from '../../src/modules/providers/hetzner/live.js'
import { registerProvider } from '../../src/modules/providers/registry.js'
import { createSession, registerUser } from '../../src/modules/auth/service.js'
import { creditWallet, ensureDefaultWallet } from '../../src/modules/wallets/service.js'
import { syncProviderCatalog, enableAllOffersForSale, findOfferByProductAndLocation } from '../../src/modules/catalog/service.js'
import { euroMarketSource, setFxRate } from '../../src/modules/pricing/service.js'
import { handleProvision, handleReconcile, handleRenewalSweep, handleServerAction, handleServerSync } from '../../src/modules/provisioning/handlers.js'
import { idempotencyKeys, invoices, providerOperations, serverActivationEmails, servers, serverSecrets, settings, subscriptions, users, wallets } from '../../src/db/schema.js'
import { loadFundingFleet, warnLowBalance } from '../../src/modules/billing/funding.js'
import { hourlyReview } from '../../src/modules/billing/hourly-review.js'
import { reconcileDeletedHourly } from '../../src/modules/billing/reconcile-deleted-hourly.js'
import { dispatchBillingEmails } from '../../src/modules/notifications/billing-email.js'
import { createServerActionOperation } from '../../src/modules/servers/service.js'
import { activationEmail, dispatchServerActivationEmails } from '../../src/modules/servers/activation-email.js'
import { dbAvailable, getTestContext, testLogger, truncateAll } from '../helpers.js'
import type { ManagementAction } from '../../src/modules/providers/customer.interface.js'
import { managementDto } from '../../src/modules/servers/management.js'
import { consoleSessionExpiredCode } from '../../src/contracts/server-console.js'
import { createQuote } from '../../src/modules/quotes/service.js'
import { operationEmailHeaders } from '../operation-email-fixture.js'
import { billingMailbox } from '../billing-mailbox.js'

const { openSocket } = vi.hoisted(() => ({ openSocket: vi.fn() }))
vi.mock('../../src/modules/servers/console-transport.js', () => ({ connectConsole: openSocket }))

type Json = Record<string, unknown>
const config: HetznerConfig = { enabled: true, orderingEnabled: true, displayName: 'Fixture', baseUrl: 'https://provider.test/v1', accounts: [
  { id: 'owning-project', label: 'Fixture owner', priority: 1, enabled: true, state: 'active', apiToken: 'fixture-project-secret' },
  { id: 'other-project', label: 'Fixture other', priority: 2, enabled: false, state: 'disabled', apiToken: 'fixture-other-secret' },
] }
describe.skipIf(!dbAvailable)('customer-owned Hetzner lifecycle and billing safety', () => {
  let ctx: Awaited<ReturnType<typeof getTestContext>>, app: FastifyInstance, sequence = 100
  const machines = new Map<number, Json>(), actions = new Map<number, Json>(), calls: Array<{ method: string; path: string; account: string }> = []
  let loseDeleteResponse = false
  let issueInitialPassword = false
  const readFailures = new Map<number, number | 'timeout'>()
  const publicIso = { id: 41, name: 'debian-13.iso', architecture: 'x86', type: 'public', deprecation: null }
  const isoBodies: unknown[] = []
  let loseIsoResponse = false
  const primaryIps = new Map<number, Json>()
  let ipSequence = 10000, rejectNextAssignment: number | null = null, loseNextIpCreate: 'before' | 'after' | null = null
  const type = { id: 1, name: 'cx-fixture', architecture: 'x86', storage_type: 'local', cores: 2, memory: 4, disk: 40,
    locations: [{ name: 'hel1', available: true }], prices: [{ location: 'hel1', price_hourly: { gross: '0.0044' }, price_monthly: { gross: '3.79' } }] }
  const largerType = { ...type, id: 2, name: 'cx-fixture-large', cores: 4, memory: 8, disk: 80, prices: [{ location: 'hel1', price_hourly: { gross: '0.0088' }, price_monthly: { gross: '7.58' } }] }
  const fetcher: typeof fetch = async (url, init) => {
    const request = new URL(String(url)); expect(request.origin).toBe('https://provider.test')
    const path = request.pathname.replace('/v1', ''), method = init?.method ?? 'GET', account = new Headers(init?.headers).get('authorization') ?? ''
    calls.push({ method, path, account })
    const json = (data: unknown) => Response.json(data)
    if (path === '/isos') {
      if (request.searchParams.get('page') === '2') return json({ isos: [publicIso] })
      return json({ isos: [
        { ...publicIso, id: 42, name: 'private.iso', type: 'private' }, { ...publicIso, id: 43, architecture: 'arm' },
        { ...publicIso, id: 44, deprecation: {} }, { ...publicIso, id: 45, architecture: null },
        { ...publicIso, id: 46, deprecated: '2026-01-01' }, { ...publicIso, id: 47, name: 'fixture-project-secret' },
      ], meta: { pagination: { next_page: 2 } } })
    }
    if (path.endsWith('/actions/attach_iso')) {
      isoBodies.push(JSON.parse(String(init?.body)))
      if (loseIsoResponse) throw new Error('fixture lost ISO response')
    }
    const missing = () => Response.json({ error: { code: 'not_found' } }, { status: 404 })
    const receipt = (command: string, type: 'server' | 'primary_ip', id: number) => {
      const action = { id: 1000 + calls.length, command, status: 'success', resources: [{ id, type }] }
      actions.set(action.id, action)
      return action
    }
    if (/^\/(servers|primary_ips)\/actions\/\d+$/.test(path)) return json({ action: actions.get(Number(path.split('/').at(-1))) })
    if (path === '/primary_ips' && method === 'POST') {
      if (loseNextIpCreate === 'before') { loseNextIpCreate = null; throw new Error('fixture lost request before creation') }
      const body = JSON.parse(String(init?.body)), id = ++ipSequence
      expect(body).toMatchObject({ type: 'ipv4', location: 'hel1', auto_delete: true })
      const ip = { id, ip: `198.51.100.${id - 10000}`, type: 'ipv4', location: { name: body.location }, labels: body.labels,
        assignee_id: null, assignee_type: 'unassigned', auto_delete: true, blocked: false, protection: { delete: false } }
      primaryIps.set(id, ip)
      if (loseNextIpCreate === 'after') { loseNextIpCreate = null; throw new Error('fixture lost create receipt') }
      return json({ primary_ip: ip, action: null })
    }
    if (path === '/primary_ips') {
      const label = request.searchParams.get('label_selector')?.split('=')[1]
      return json({ primary_ips: [...primaryIps.values()].filter(ip => (ip.labels as Json)?.['parserver-ip-operation'] === label) })
    }
    const ipPath = path.match(/^\/primary_ips\/(\d+)(?:\/actions\/(assign|unassign))?$/)
    if (ipPath) {
      const id = Number(ipPath[1]), ip = primaryIps.get(id), command = ipPath[2]
      if (!ip) return missing()
      if (method === 'GET') return json({ primary_ip: ip })
      if (method === 'DELETE') {
        expect(ip.assignee_id).toBeNull()
        primaryIps.delete(id)
        return new Response(null, { status: 204 })
      }
      const serverId = command === 'assign' ? JSON.parse(String(init?.body)).assignee_id : Number(ip.assignee_id)
      if (command === 'assign' && rejectNextAssignment === serverId) {
        rejectNextAssignment = null
        return Response.json({ error: { code: 'invalid_input' } }, { status: 422 })
      }
      const machine = machines.get(serverId)!
      expect(machine.status).toBe('off')
      ip.assignee_id = command === 'assign' ? serverId : null
      ip.assignee_type = command === 'assign' ? 'server' : 'unassigned'
      ;(machine.public_net as Json).ipv4 = command === 'assign' ? { id, ip: ip.ip } : null
      return json({ action: receipt(`${command}_primary_ip`, 'primary_ip', id) })
    }
    if (path === '/server_types') return json({ server_types: [type, largerType] })
    if (path === '/locations') return json({ locations: [{ name: 'hel1', country: 'FI', city: 'Helsinki' }] })
    if (path === '/pricing') return json({ pricing: { currency: 'EUR', primary_ips: [{ type: 'ipv4', prices: [{ location: 'hel1', price_hourly: { gross: '0.0008' } }] }] } })
    if (path === '/images' && request.searchParams.get('type') === 'backup') {
      const boundTo = Number(request.searchParams.get('bound_to'))
      return json({ images: [
        { id: 501, type: 'backup', status: 'available', bound_to: boundTo, created: '2026-12-01T00:00:00Z', description: 'internal fixture' },
        { id: 502, type: 'backup', status: 'available', bound_to: boundTo + 1, created: '2026-12-01T00:00:00Z' },
      ], meta: { pagination: { page: 1, next_page: null } } })
    }
    if (path === '/images') return json({ images: [{ id: 11, name: 'ubuntu-24.04', architecture: 'x86', type: 'system', status: 'available' }] })
    if (/^\/servers\/\d+\/metrics$/.test(path)) return json({ metrics: { time_series: { cpu: { values: [[100, '15'], [160, null], [220, 'NaN'], [280, '0']] }, 'network.0.bandwidth.in': { values: [[100, '42']] } } } })
    if (method === 'GET' && /^\/servers\/\d+\/actions$/.test(path)) {
      const id = Number(path.split('/')[2]), actionId = request.searchParams.get('id')
      const found = [...actions.values()].filter(action => (actionId === null || String(action.id) === actionId) &&
        (action.resources as Array<{ id: number }> | undefined)?.some(resource => resource.id === id))
      return json({ actions: found, meta: { pagination: { page: 1, per_page: 50, next_page: null, total_entries: found.length } } })
    }
    if (method === 'POST' && path === '/servers') {
      const body = JSON.parse(String(init?.body)), id = ++sequence
      const machine = { id, name: body.name, status: 'initializing', locked: false, iso: null, created: new Date().toISOString(), server_type: type, primary_disk_size: 40,
        location: { name: 'hel1' }, image: { id: 11, name: 'ubuntu-24.04' }, outgoing_traffic: 250000000, included_traffic: 20000000000000,
        public_net: { ipv4: { ip: '192.0.2.10' }, ipv6: { ip: '2001:db8::/64' } }, protection: { delete: false, rebuild: false }, user_data: 'fixture-private-user-data' }
      machines.set(id, machine); return json({ server: machine, action: { id: 9, status: 'running' },
        ...(issueInitialPassword ? { root_password: 'Fixture-initial-root-password!' } : {}) })
    }
    const match = path.match(/^\/servers\/(\d+)(?:\/actions\/([^/]+))?$/), id = Number(match?.[1]), command = match?.[2]
    if (method === 'GET' && command && /^\d+$/.test(command)) return json({ action: actions.get(Number(command)) })
    if (!machines.has(id)) return Response.json({ error: { code: 'not_found' } }, { status: 404 })
    if (method === 'GET') {
      const failure = readFailures.get(id)
      if (failure === 'timeout') throw Object.assign(new Error('Fixture timeout'), { name: 'TimeoutError' })
      if (failure) return Response.json({ error: { code: 'service_error' } }, { status: failure })
      return json({ server: machines.get(id) })
    }
    if (['shutdown', 'poweron'].includes(command ?? '') && (machines.get(id)!.public_net as Json).ipFixture === true) {
      machines.get(id)!.status = command === 'shutdown' ? 'off' : 'running'
      return json({ action: receipt(command === 'shutdown' ? 'shutdown_server' : 'start_server', 'server', id) })
    }
    if (command === 'request_console') return json({ action: { id: 8, status: 'success' }, wss_url: 'wss://console.hetzner.cloud/fixture?ticket=fixture-ticket', password: 'fixture-console-password' })
    const actionId = 1000 + calls.length
    actions.set(actionId, { id: actionId, status: 'running', command: method === 'DELETE' ? 'delete_server' : command === 'poweroff' ? 'stop_server' : command })
    if (method === 'DELETE' && loseDeleteResponse) { machines.delete(id); throw new Error('fixture lost response') }
    return json({ action: actions.get(actionId), ...(['reset_password', 'rebuild', 'enable_rescue'].includes(command ?? '') ? { root_password: 'Fixture-sensitive-root-password!' } : {}) })
  }
  beforeAll(async () => {
    ctx = await getTestContext(); await truncateAll(ctx.db); await setFxRate(ctx.db, '620000', { source: 'market', note: euroMarketSource })
    const provider = createHetznerProvider(config, { fetch: fetcher }); registerProvider(provider)
    await syncProviderCatalog(ctx.db, provider, { mode: 'live' }); await enableAllOffersForSale(ctx.db, 'hetzner')
    app = await buildApp({ db: ctx.db, queues: ctx.queues, logger: testLogger }); await app.ready()
  })
  afterAll(async () => { await app?.close(); await ctx?.close() })
  async function buy() {
    const user = await registerUser(ctx.db, { email: `customer-${randomUUID()}@fixture.test`, password: 'Fixture-customer-123!' }), session = await createSession(ctx.db, user.id, {})
    const headers = { authorization: `Bearer ${session.token}` }, wallet = await ensureDefaultWallet(ctx.db, user.id)
    await creditWallet(ctx.db, user.id, wallet.id, 100000000, { idempotencyKey: randomUUID() })
    const offer = await findOfferByProductAndLocation(ctx.db, 'hetzner', 'cx-fixture:EUR', 'hel1')
    const quote = await createQuote(ctx.db, { userId: user.id, offerId: offer!.id, locationCode: 'hel1', billingOption: { billingCycle: 'hourly' }, billingPeriod: 'hourly', operatingSystem: '11' })
    const payload = { name: 'fixture-server', offerId: offer!.id, os: '11', walletId: wallet.id, billingPeriod: 'hourly', expectedTotalRial: quote.totalRial }
    const verified = await operationEmailHeaders(app, ctx.db, user.id, headers, { action: 'create', key: randomUUID(), payload })
    const response = await app.inject({ method: 'POST', url: '/api/servers', headers: verified, payload })
    expect(response.statusCode, response.body).toBe(201)
    const initial = response.json().data, orderId = initial.tracking.orderId as string
    await handleProvision(ctx, { orderId })
    const server = (await ctx.db.query.servers.findFirst({ where: t => eq(t.orderId, orderId) }))!, providerId = Number(server.providerServerId!.split(':')[1])
    return { user, session, headers, wallet, initial, orderId, server, providerId, remoteAddress: `192.0.2.${providerId - 100}` }
  }
  type Purchase = Awaited<ReturnType<typeof buy>>
  async function activate(p: Purchase) { machines.get(p.providerId)!.status = 'running'; await handleServerSync(ctx, { serverId: p.server.id }) }

  it('saves one activation email after readiness, uses verified recipients and retries only a known failure', async () => {
    issueInitialPassword = true
    const p = await buy().finally(() => { issueInitialPassword = false })
    const row = () => ctx.db.query.serverActivationEmails.findFirst({ where: t => eq(t.serverId, p.server.id) })
    expect(await row()).toBeUndefined()
    await activate(p)
    await activate(p)
    expect(await row()).toMatchObject({ status: 'pending', attempts: 0, details: { hostname: 'fixture-server', username: 'root', access: 'initial_password' } })
    expect(JSON.stringify(await row())).not.toContain('Fixture-initial-root-password!')
    const ready = (await ctx.db.query.servers.findFirst({ where: t => eq(t.id, p.server.id) }))!
    const initial = (await ctx.db.query.serverSecrets.findFirst({ where: t => eq(t.serverId, p.server.id) }))!
    expect(initial.expiresAt.getTime() - ready.activatedAt!.getTime()).toBe(30 * 60000)
    const send = vi.fn<NonNullable<Parameters<typeof dispatchServerActivationEmails>[1]>>()
      .mockResolvedValueOnce('retry').mockResolvedValue('accepted')
    await dispatchServerActivationEmails(ctx.db, send)
    expect(await row()).toMatchObject({ status: 'pending', attempts: 1 })
    await dispatchServerActivationEmails(ctx.db, send)
    expect(send).toHaveBeenCalledTimes(1)
    const mail = send.mock.calls[0]![0]
    expect(mail.to).toBe(p.user.email)
    expect(mail.text).toContain(`/servers/${p.server.id}?tab=access`)
    expect(mail.html).toContain('dir="rtl"')
    expect(JSON.stringify(mail)).not.toMatch(/Fixture-initial-root-password|user_data|fixture-project-secret/)
    await ctx.db.update(serverActivationEmails).set({ nextAttemptAt: new Date(0) }).where(eq(serverActivationEmails.serverId, p.server.id))
    await Promise.all([dispatchServerActivationEmails(ctx.db, send), dispatchServerActivationEmails(ctx.db, send)])
    expect(send).toHaveBeenCalledTimes(2)
    expect(await row()).toMatchObject({ status: 'accepted', attempts: 2 })
    expect((await app.inject({ method: 'POST', url: `/api/servers/${p.server.id}/activation-email/retry`, headers: p.headers })).statusCode).toBe(409)
    const keyMail = activationEmail({ readyAt: ready.activatedAt!.toISOString(), hostname: '<fixture>', access: 'ssh_key' }, p.server.id, 'https://fixture.test')
    expect(keyMail.text).toContain('با کلید SSH')
    expect(keyMail.text).not.toContain('رمز اولیه')
    expect(keyMail.html).toContain('&lt;fixture&gt;')
  })

  it('uses the saved snapshot on a timeout or 5xx, distinguishes access errors and refreshes it after recovery', async () => {
    const p = await buy()
    const request = () => app.inject({ url: `/api/servers/${p.server.id}/management?refresh=1`, headers: p.headers, remoteAddress: p.remoteAddress })
    readFailures.set(p.providerId, 'timeout')
    expect((await request()).json().data).toMatchObject({ facts: null, providerIssue: 'timeout', providerAvailable: false })
    readFailures.delete(p.providerId)
    await activate(p)
    const saved = (await ctx.db.query.servers.findFirst({ where: t => eq(t.id, p.server.id) }))!
    expect(saved).toMatchObject({ vcpu: 2, memoryMb: 4096, diskGb: 40, operatingSystem: 'ubuntu-24.04', ipv4: '192.0.2.10' })
    for (const [failure, issue, source] of [['timeout', 'timeout', 'snapshot'], [503, 'provider_error', 'snapshot'],
      [429, 'rate_limited', 'snapshot'], [401, 'access_denied', null], [403, 'access_denied', null], [404, 'not_found', null]] as const) {
      readFailures.set(p.providerId, failure)
      const response = (await request()).json().data
      expect(response).toMatchObject({ providerIssue: issue, factsSource: source, providerAvailable: false, providerState: null })
      expect(response.accessEligibility.resetPassword).toBe(source ? 'provider_unavailable' : 'provider_access_denied')
      if (source) expect(response).toMatchObject({ factsObservedAt: saved.lastSyncedAt!.toISOString(),
        facts: { vcpu: 2, memoryMb: 4096, ipv4: '192.0.2.10', image: 'ubuntu-24.04' } })
      else expect(response.facts).toBeNull()
      expect(JSON.stringify(response)).not.toContain('fixture-private-user-data')
    }
    readFailures.delete(p.providerId)
    machines.get(p.providerId)!.primary_disk_size = 50
    expect((await request()).json().data).toMatchObject({ factsSource: 'live', providerAvailable: true, facts: { diskGb: 50 } })
    const updated = (await ctx.db.query.servers.findFirst({ where: t => eq(t.id, p.server.id) }))!
    expect(updated.diskGb).toBe(50)
    expect(updated.lastSyncedAt!.getTime()).toBeGreaterThan(saved.lastSyncedAt!.getTime())
  })
  async function requestAction(p: Purchase, command: ManagementAction, key = randomUUID(), input: Json = {}) {
    const hostname = 'fixture-server'
    const headers = command === 'delete' || command === 'reset_password'
      ? await operationEmailHeaders(app, ctx.db, p.user.id, p.headers, { action: command, key, payload: { serverId: p.server.id, hostname } })
      : { ...p.headers, 'idempotency-key': key }
    return app.inject({ method: 'POST', remoteAddress: p.remoteAddress, url: `/api/servers/${p.server.id}/management/actions`, headers, payload: { action: command, hostname, confirm: true, ...input } })
  }
  async function action(p: Purchase, command: ManagementAction, key = randomUUID()) {
    const response = await requestAction(p, command, key)
    expect(response.statusCode, response.body).toBe(202); return response.json().data.id as string
  }
  async function ipServer() {
    const p = await buy(), id = ++ipSequence
    primaryIps.set(id, { id, ip: '192.0.2.10', type: 'ipv4', location: { name: 'hel1' }, labels: {}, assignee_id: p.providerId,
      assignee_type: 'server', auto_delete: true, blocked: false, protection: { delete: false } })
    const network = machines.get(p.providerId)!.public_net as Json
    network.ipv4 = { id, ip: '192.0.2.10' }
    network.ipFixture = true
    await activate(p)
    return { ...p, oldIpId: id }
  }
  async function ipQuote(p: Purchase) {
    return (await app.inject({ url: `/api/servers/${p.server.id}/management`, remoteAddress: p.remoteAddress, headers: p.headers })).json().data.primaryIpv4
  }
  function requestIp(p: Purchase, quote: { currentIp: string; feeRial: number; version: string }, key = randomUUID()) {
    return app.inject({ method: 'POST', remoteAddress: p.remoteAddress, url: `/api/servers/${p.server.id}/primary-ipv4`,
      headers: { ...p.headers, 'idempotency-key': key }, payload: { currentIp: quote.currentIp, feeRial: quote.feeRial, version: quote.version, hostname: 'fixture-server', confirm: true } })
  }
  async function driveIp(p: Purchase, operationId: string, target: string) {
    for (let step = 0; step < 12; step++) {
      await Promise.all([handleServerSync(ctx, { serverId: p.server.id }), handleServerSync(ctx, { serverId: p.server.id })])
      const operation = (await ctx.db.query.providerOperations.findFirst({ where: t => eq(t.id, operationId) }))!
      if (operation.status === target) return operation
    }
    throw new Error(`Primary IPv4 operation never reached ${target}`)
  }
  const ipLedger = (p: Purchase) => ctx.db.query.walletTransactions.findMany({ where: (t, { and }) => and(eq(t.walletId, p.wallet.id), eq(t.referenceType, 'primary_ipv4_replacement')) })

  it('locks a verified server, accepts concurrent retries once, and settles the accepted fee after provider confirmation', async () => {
    const p = await ipServer(), quote = await ipQuote(p), key = randomUUID()
    expect(quote).toMatchObject({ currentIp: '192.0.2.10', feeRial: 150000, walletName: p.wallet.name, reason: null })
    const ipList = async () => (await app.inject({ url: '/api/ips', headers: p.headers, remoteAddress: p.remoteAddress })).json().data
    expect(await ipList()).toContainEqual(expect.objectContaining({ address: '192.0.2.10',
      primaryReplacement: { serverId: p.server.id, status: null, unavailableReason: null } }))
    const responses = await Promise.all([requestIp(p, quote, key), requestIp(p, quote, key)])
    expect(responses.map(response => response.statusCode)).toEqual([202, 202])
    const id = responses[0].json().data.id
    expect(responses[1].json().data.id).toBe(id)
    expect(await ipList()).toContainEqual(expect.objectContaining({
      primaryReplacement: { serverId: p.server.id, status: 'pending', unavailableReason: null } }))
    expect((await requestIp(p, quote)).statusCode).toBe(409)
    const blocked = await requestAction(p, 'delete')
    expect(blocked.statusCode).toBe(409)
    const admin = await registerUser(ctx.db, { email: 'ip-super-admin@fixture.test', password: 'Fixture-admin-123!' })
    await ctx.db.update(users).set({ role: 'admin' }).where(eq(users.id, admin.id))
    const session = await createSession(ctx.db, admin.id, {}), headers = { authorization: `Bearer ${session.token}` }
    const pricing = '/api/admin/settings/primary-ipv4-pricing/hetzner'
    expect((await app.inject({ method: 'POST', url: pricing, headers, payload: { confirm: true, feeRial: 2000000 } })).statusCode).toBe(403)
    try {
      await ctx.db.update(users).set({ role: 'super_admin' }).where(eq(users.id, admin.id))
      expect((await app.inject({ method: 'POST', url: pricing, headers, payload: { confirm: true, feeRial: 0 } })).statusCode).toBe(422)
      expect((await app.inject({ method: 'POST', url: pricing, headers, payload: { confirm: true, feeRial: 2000000 } })).statusCode).toBe(200)
      const result = (await app.inject({ url: pricing, headers })).json().data
      expect(result).toMatchObject({ feeRial: 2000000, history: [{ actorId: admin.id, metadata: { previousRial: 150000, feeRial: 2000000 } }] })
      const before = calls.length
      const operation = await driveIp(p, id, 'succeeded')
      const updates = calls.slice(before).filter(call => call.method !== 'GET')
      expect(updates.every(call => call.account === 'Bearer fixture-project-secret')).toBe(true)
      expect(updates.map(call => call.path)).toEqual([`/servers/${p.providerId}/actions/shutdown`, '/primary_ips',
        `/primary_ips/${p.oldIpId}/actions/unassign`, expect.stringMatching(/\/primary_ips\/\d+\/actions\/assign/),
        `/servers/${p.providerId}/actions/poweron`, `/primary_ips/${p.oldIpId}`])
      expect(await ipLedger(p)).toEqual([expect.objectContaining({ amountRial: -150000, referenceId: p.server.id, description: 'تعویض IPv4 اصلی — fixture-server' })])
      const listed = (await app.inject({ url: '/api/servers', headers: p.headers })).json().data
      expect(listed.find((s: { id: string }) => s.id === p.server.id).ip).toBe((operation.responseMetadata as Json).newIp)
      expect(await ipList()).toContainEqual(expect.objectContaining({ address: (operation.responseMetadata as Json).newIp,
        primaryReplacement: { serverId: p.server.id, status: 'succeeded', unavailableReason: null } }))
      expect((await requestIp(p, quote, key)).json().data.id).toBe(id)
      expect((await requestIp(p, { ...quote, currentIp: (operation.responseMetadata as Json).newIp as string })).statusCode).toBe(409)
    } finally {
      await ctx.db.delete(settings).where(eq(settings.key, 'primary_ipv4.fee.hetzner'))
    }
  })

  it('rejects other owners and unsupported providers, and never dispatches with insufficient funds', async () => {
    const p = await ipServer(), quote = await ipQuote(p), other = await buy()
    const writes = calls.filter(call => call.method !== 'GET').length
    expect((await requestIp({ ...p, headers: other.headers }, quote)).statusCode).toBe(404)
    await ctx.db.update(wallets).set({ balanceRial: 0 }).where(eq(wallets.id, p.wallet.id))
    expect((await ipQuote(p)).needsTopUp).toBe(true)
    const insufficient = await requestIp(p, quote)
    expect(insufficient.statusCode).toBe(422)
    expect(insufficient.json().error).toBe('insufficient_funds')
    await ctx.db.update(servers).set({ provider: 'asiatech' }).where(eq(servers.id, p.server.id))
    try {
      expect((await ipQuote(p)).reason).toContain('پشتیبانی')
      expect((await requestIp(p, quote)).statusCode).toBe(409)
      expect(await ipLedger(p)).toEqual([])
      expect(calls.filter(call => call.method !== 'GET')).toHaveLength(writes)
    } finally {
      await ctx.db.update(servers).set({ provider: 'hetzner' }).where(eq(servers.id, p.server.id))
    }
  })

  it('reattaches the original IP, restores power, cleans up and refunds once on rejected attachment', async () => {
    const p = await ipServer(), quote = await ipQuote(p)
    rejectNextAssignment = p.providerId
    const accepted = await requestIp(p, quote), id = accepted.json().data.id
    expect(accepted.statusCode).toBe(202)
    const operation = await driveIp(p, id, 'failed')
    expect(operation.responseMetadata).toMatchObject({ step: 'remove_new', refundId: expect.any(String) })
    expect(machines.get(p.providerId)).toMatchObject({ status: 'running', public_net: { ipv4: { id: p.oldIpId, ip: '192.0.2.10' } } })
    expect(primaryIps.has((operation.responseMetadata as Json).ipId as number)).toBe(false)
    expect((await ipLedger(p)).map(row => row.amountRial).sort()).toEqual([-150000, 150000])
  })

  it('recovers a lost create receipt by its exact project label without another purchase or retaining the fee', async () => {
    const p = await ipServer(), quote = await ipQuote(p)
    loseNextIpCreate = 'after'
    const accepted = await requestIp(p, quote), id = accepted.json().data.id
    expect(accepted.statusCode).toBe(202)
    const before = calls.length
    await driveIp(p, id, 'needs_reconciliation')
    expect((await ipLedger(p)).map(row => row.amountRial).sort()).toEqual([-150000, 150000])
    const operation = await driveIp(p, id, 'succeeded')
    expect(operation.responseMetadata).toMatchObject({ refundId: expect.any(String), newIp: expect.any(String) })
    expect(calls.slice(before).filter(call => call.method === 'POST' && call.path === '/primary_ips')).toHaveLength(1)
    expect(await ipLedger(p)).toHaveLength(2)
  })

  it('lets only an authorized operator release an ambiguous operation after verifying original power and IP', async () => {
    const p = await ipServer(), quote = await ipQuote(p)
    loseNextIpCreate = 'before'
    const id = (await requestIp(p, quote)).json().data.id
    await driveIp(p, id, 'needs_reconciliation')
    const admin = await registerUser(ctx.db, { email: 'ip-operator@fixture.test', password: 'Fixture-admin-123!' })
    await ctx.db.update(users).set({ role: 'admin' }).where(eq(users.id, admin.id))
    const session = await createSession(ctx.db, admin.id, {})
    const submit = () => app.inject({ method: 'POST', url: `/api/admin/settings/primary-ipv4-operations/${id}/confirm-rollback`,
      headers: { authorization: `Bearer ${session.token}` }, payload: { note: 'Reviewed project history', confirm: true } })
    expect((await submit()).statusCode).toBe(403)
    try {
      await ctx.db.update(users).set({ role: 'super_admin' }).where(eq(users.id, admin.id))
      await ctx.db.update(providerOperations).set({ updatedAt: new Date(0) }).where(eq(providerOperations.id, id))
      expect((await submit()).statusCode).toBe(409)
      machines.get(p.providerId)!.status = 'running'
      expect((await submit()).statusCode).toBe(200)
      expect((await ctx.db.query.providerOperations.findFirst({ where: t => eq(t.id, id) }))?.status).toBe('failed')
      expect(await ipLedger(p)).toHaveLength(2)
      expect((await ipQuote(p)).reason).toBeNull()
    } finally { await ctx.db.update(users).set({ role: 'admin' }).where(eq(users.id, admin.id)) }
  })
  it('recovers one owned pending row and never labels an accepted create as ready', async () => {
    const p = await buy()
    const notices = async () => (await app.inject({ url: '/api/notifications', headers: p.headers })).json().data as Array<{ id: string; title: string; read: boolean; href: string }>
    expect((await notices()).filter(item => item.title === 'سرور شما آماده است')).toHaveLength(0)
    expect(p.initial).toMatchObject({ id: `order:${p.orderId}`, lifecycle: 'queued', tracking: { orderId: p.orderId, serverId: null, state: 'queued' } })
    expect(p.initial.ip).toBeUndefined(); expect(p.initial.cpu).toBe('')
    const pending = await app.inject({ url: `/api/servers/provisioning/${p.orderId}`, headers: p.headers })
    expect(pending.json().data.tracking).toMatchObject({ state: 'provisioning', serverId: p.server.id })
    await activate(p)
    const ready = await app.inject({ url: `/api/servers/provisioning/${p.orderId}`, headers: p.headers })
    expect(ready.json().data).toMatchObject({ id: p.server.id, tracking: { state: 'ready', orderId: p.orderId }, ip: '192.0.2.10', cpu: '2 vCPU' })
    await handleServerSync(ctx, { serverId: p.server.id })
    const completion = (await notices()).filter(item => item.title === 'سرور شما آماده است')
    expect(completion).toEqual([expect.objectContaining({ read: false, href: `/servers/${p.server.id}?tab=access` })])
    const [notice] = completion
    const other = await registerUser(ctx.db, { email: `notification-${randomUUID()}@fixture.test`, password: 'Fixture-customer-123!' })
    const otherSession = await createSession(ctx.db, other.id, {})
    await app.inject({ method: 'PATCH', url: '/api/notifications/read', headers: { authorization: `Bearer ${otherSession.token}` }, payload: { ids: [notice!.id] } })
    expect((await notices()).find(item => item.id === notice!.id)?.read).toBe(false)
    const marked = await app.inject({ method: 'PATCH', url: '/api/notifications/read', headers: p.headers, payload: { ids: [notice!.id] } })
    expect(marked.statusCode).toBe(200)
    expect((await notices()).find(item => item.id === notice!.id)?.read).toBe(true)
  })
  it('fixes Power Off with fractional traffic, preserves Action ID and waits for the confirmed off state', async () => {
    const p = await buy(); await activate(p)
    const invalid = await app.inject({ method: 'POST', url: `/api/servers/${p.server.id}/actions/power-off`, headers: p.headers, payload: {} })
    expect(invalid.statusCode).toBe(422)
    const id = await action(p, 'power_off')
    await handleServerAction(ctx, { operationId: id, serverId: p.server.id, action: 'power_off' })
    let op = (await ctx.db.query.providerOperations.findFirst({ where: t => eq(t.id, id) }))!
    expect(op.status).toBe('running'); expect(op.responseMetadata).toMatchObject({ accepted: true, actionId: expect.any(Number) })
    const actionId = (op.responseMetadata as { actionId: number }).actionId
    // A receipt written by the previous release only recorded the action ID.
    await ctx.db.update(providerOperations).set({ responseMetadata: { accepted: true, actionId } }).where(eq(providerOperations.id, id))
    machines.get(p.providerId)!.status = 'off'
    await handleServerSync(ctx, { serverId: p.server.id })
    expect((await ctx.db.query.providerOperations.findFirst({ where: t => eq(t.id, id) }))!.status).toBe('running')
    expect(await ctx.db.query.notifications.findFirst({ where: t => eq(t.eventKey, `server-operation:${id}:succeeded`) })).toBeUndefined()
    await ctx.db.update(providerOperations).set({ createdAt: new Date(Date.now() - 180000) }).where(eq(providerOperations.id, id))
    await handleServerSync(ctx, { serverId: p.server.id })
    const delayed = await app.inject({ url: `/api/servers/${p.server.id}/management`, headers: p.headers })
    expect(delayed.json().data.operations[0].status).toBe('outcome_unknown')
    expect(delayed.json().data.accessEligibility).toEqual({ rebuild: 'operation_pending', resetPassword: 'operation_pending' })
    expect(await ctx.db.query.notifications.findFirst({ where: t => eq(t.eventKey, `server-operation:${id}:unknown`) })).toMatchObject({ type: 'warning' })
    actions.get(actionId)!.status = 'success'
    await Promise.all([handleServerSync(ctx, { serverId: p.server.id }), handleServerSync(ctx, { serverId: p.server.id })])
    const server = (await ctx.db.query.servers.findFirst({ where: t => eq(t.id, p.server.id) }))!
    expect(server.status).toBe('suspended'); expect(server.trafficUsedGb).toBe(0)
    expect(server.providerMetadata).toMatchObject({ outgoingTrafficBytes: 250000000 })
    op = (await ctx.db.query.providerOperations.findFirst({ where: t => eq(t.id, id) }))!; expect(op.status).toBe('succeeded')
    expect(await ctx.db.query.billingNotificationEmails.findFirst({ where: t => eq(t.eventKey, `no-credit-stop:${id}`) })).toBeUndefined()
    await handleServerAction(ctx, { operationId: id, serverId: server.id, action: 'power_off' })
    expect(calls.filter(c => c.method === 'POST' && c.path === `/servers/${p.providerId}/actions/poweroff`)).toHaveLength(1)
    const final = await app.inject({ url: `/api/servers/${p.server.id}/management`, headers: p.headers })
    expect(final.json().data).toMatchObject({ providerState: 'suspended', power: { pendingAction: null }, operations: [expect.objectContaining({ status: 'confirmed' })] })
    expect(final.json().data.accessEligibility).toEqual({ rebuild: null, resetPassword: null })
    expect(await ctx.db.query.notifications.findMany({ where: t => eq(t.eventKey, `server-operation:${id}:succeeded`) })).toEqual([
      expect.objectContaining({ userId: p.user.id, title: 'سرور خاموش شد', href: `/servers/${p.server.id}?tab=operations` }),
    ])
  })
  it('rechecks live rebuild protection and reports provider access denial without queuing an action', async () => {
    const p = await buy(); await activate(p)
    const read = async (refresh = false) => {
      const response = await app.inject({ url: `/api/servers/${p.server.id}/management${refresh ? '?refresh=1' : ''}`,
        remoteAddress: p.remoteAddress, headers: p.headers })
      expect(response.statusCode).toBe(200)
      return response.json().data.accessEligibility
    }
    expect(await read()).toEqual({ rebuild: null, resetPassword: null })
    const machine = machines.get(p.providerId)!
    machine.protection = { delete: false, rebuild: true }
    expect(await read(true)).toEqual({ rebuild: 'rebuild_protected', resetPassword: null })
    machines.delete(p.providerId)
    expect(await read(true)).toEqual({ rebuild: 'provider_access_denied', resetPassword: 'provider_access_denied' })
    machines.set(p.providerId, machine)
    machine.protection = { delete: false, rebuild: false }
    expect(await read(true)).toEqual({ rebuild: null, resetPassword: null })
    expect(calls.filter(c => c.method === 'POST' && c.path.startsWith(`/servers/${p.providerId}/actions/`))).toEqual([])
  })
  it('reconciles a lost delete response, fences concurrent renewals and retains the paid ledger', async () => {
    const p = await buy(); await activate(p)
    const sub = (await ctx.db.query.subscriptions.findFirst({ where: t => eq(t.serverId, p.server.id) }))!
    await ctx.db.update(subscriptions).set({ nextInvoiceAt: new Date(0), currentPeriodEnd: new Date(0) }).where(eq(subscriptions.id, sub.id))
    const before = (await ctx.db.query.wallets.findFirst({ where: t => eq(t.id, p.wallet.id) }))!.balanceRial, key = randomUUID()
    const id = await action(p, 'delete', key); expect(await action(p, 'delete', key)).toBe(id)
    const fleet = await app.inject({ url: '/api/servers', headers: p.headers })
    expect(fleet.json().data.find((row: { id: string }) => row.id === p.server.id)).toMatchObject({ lifecycle: 'deletion_requested', power: { canPowerOn: false, canPowerOff: false } })
    await handleRenewalSweep(ctx)
    loseDeleteResponse = true
    await handleServerAction(ctx, { operationId: id, serverId: p.server.id, action: 'delete' })
    loseDeleteResponse = false
    expect((await ctx.db.query.providerOperations.findFirst({ where: t => eq(t.id, id) }))!.status).toBe('unknown')
    await Promise.all([handleServerSync(ctx, { serverId: p.server.id }), handleRenewalSweep(ctx), handleRenewalSweep(ctx)])
    expect((await ctx.db.query.subscriptions.findFirst({ where: t => eq(t.id, sub.id) }))!).toMatchObject({ status: 'cancelled', autoRenew: false })
    expect((await ctx.db.query.servers.findFirst({ where: t => eq(t.id, p.server.id) }))!).toMatchObject({ status: 'terminated', terminationState: 'terminated' })
    await handleRenewalSweep(ctx)
    expect((await ctx.db.query.wallets.findFirst({ where: t => eq(t.id, p.wallet.id) }))!.balanceRial).toBe(before)
    expect(calls.filter(c => c.method === 'DELETE' && c.path === `/servers/${p.providerId}`)).toHaveLength(1)
    expect((await ctx.db.query.invoices.findMany({ where: t => eq(t.orderId, p.orderId) })).filter(invoice => invoice.status === 'paid')).toHaveLength(1)
  })
  it('exposes the initial password once, only after activation and only to the purchase session', async () => {
    issueInitialPassword = true
    const p = await buy().finally(() => { issueInitialPassword = false })
    const detail = (headers = p.headers) => app.inject({ url: `/api/servers/${p.server.id}/management`, headers })
    expect((await detail()).json().data.initialPasswordOperationId).toBeUndefined()
    await activate(p)
    const ready = await detail(), operationId = ready.json().data.initialPasswordOperationId
    expect(operationId).toBeTruthy()
    expect(ready.body).not.toContain('Fixture-initial-root-password!')
    expect((await ctx.db.query.serverSecrets.findFirst({ where: t => eq(t.operationId, operationId) }))?.encrypted).not.toContain('Fixture-initial-root-password!')
    const second = { authorization: `Bearer ${(await createSession(ctx.db, p.user.id, {})).token}` }
    expect((await detail(second)).json().data.initialPasswordOperationId).toBeUndefined()
    const claim = (headers = p.headers) => app.inject({ method: 'POST', url: `/api/servers/${p.server.id}/credentials/claim`, headers, payload: { operationId } })
    expect((await claim(second)).statusCode).toBe(409)
    expect((await claim()).json().data.password).toBe('Fixture-initial-root-password!')
    expect((await claim()).statusCode).toBe(409)
    expect((await detail()).json().data.initialPasswordOperationId).toBeUndefined()
  })
  it('encrypts root output, binds it to the initiating session, and permits only one claim', async () => {
    const p = await buy(); await activate(p)
    const id = await action(p, 'reset_password'); await handleServerAction(ctx, { operationId: id, serverId: p.server.id, action: 'reset_password' })
    const secret = (await ctx.db.query.serverSecrets.findFirst({ where: t => eq(t.operationId, id) }))!
    expect(secret.encrypted).not.toContain('Fixture-sensitive-root-password!')
    const op = (await ctx.db.query.providerOperations.findFirst({ where: t => eq(t.id, id) }))!, actionId = (op.responseMetadata as { actionId: number }).actionId
    actions.get(actionId)!.status = 'success'; await handleServerSync(ctx, { serverId: p.server.id })
    const secondSession = await createSession(ctx.db, p.user.id, {})
    const claim = (token: string) => app.inject({ method: 'POST', url: `/api/servers/${p.server.id}/credentials/claim`, headers: { authorization: `Bearer ${token}` }, payload: { operationId: id } })
    expect((await claim(secondSession.token)).statusCode).toBe(409)
    const result = await claim(p.session.token); expect(result.statusCode).toBe(200); expect(result.json().data.password).toBe('Fixture-sensitive-root-password!')
    expect(result.headers['cache-control']).toBe('no-store'); expect((await claim(p.session.token)).statusCode).toBe(409)
    expect((await ctx.db.query.serverSecrets.findFirst({ where: t => eq(t.id, secret.id) }))!.encrypted).toBeNull()
    const history = await app.inject({ url: `/api/servers/${p.server.id}/management`, headers: p.headers })
    expect(history.body).not.toMatch(/Fixture-sensitive|fixture-project-secret|fixture-private-user-data|encrypted/)
  })
  it('limits ISO selection to public compatible media on the exact owned server and rechecks before dispatch', async () => {
    const p = await buy(), other = await buy()
    await activate(p)
    const url = `/api/servers/${p.server.id}/isos`
    const before = calls.length
    expect((await app.inject({ url, headers: other.headers })).statusCode).toBe(404)
    expect((await requestAction({ ...p, headers: other.headers }, 'attach_iso', randomUUID(), { iso: '41' })).statusCode).toBe(404)
    expect(calls).toHaveLength(before)
    const list = await app.inject({ url, headers: p.headers })
    expect(list.headers['cache-control']).toBe('no-store')
    expect(list.json()).toEqual({ data: [{ id: '41', name: 'debian-13.iso' }] })
    for (const iso of ['42', '43', '44', '45', '46', '99']) {
      expect((await requestAction(p, 'attach_iso', randomUUID(), { iso })).statusCode).toBe(422)
    }
    const machine = machines.get(p.providerId)!
    delete machine.iso
    expect((await app.inject({ url, headers: p.headers })).statusCode).toBe(409)
    machine.iso = null
    machine.locked = true
    expect((await app.inject({ url, headers: p.headers })).statusCode).toBe(409)
    machine.locked = false
    const accepted = await requestAction(p, 'attach_iso', randomUUID(), { iso: '41' })
    expect(accepted.statusCode, accepted.body).toBe(202)
    const operationId = accepted.json().data.id
    publicIso.type = 'private'
    try { await handleServerAction(ctx, { operationId, serverId: p.server.id, action: 'attach_iso' }) }
    finally { publicIso.type = 'public' }
    expect((await ctx.db.query.providerOperations.findFirst({ where: t => eq(t.id, operationId) }))?.status).toBe('failed')
    expect(calls.slice(before).every(call => call.method === 'GET' && call.account === 'Bearer fixture-project-secret')).toBe(true)
  })
  it('keeps a lost ISO receipt unresolved even if the media later matches, without redispatch', async () => {
    const p = await buy(); await activate(p)
    const offset = isoBodies.length, key = randomUUID()
    const submit = () => requestAction(p, 'attach_iso', key, { iso: '41' })
    const operationId = (await submit()).json().data.id
    const job = { operationId, serverId: p.server.id, action: 'attach_iso' as const }
    loseIsoResponse = true
    try { await handleServerAction(ctx, job) } finally { loseIsoResponse = false }
    machines.get(p.providerId)!.iso = { id: 41 }
    await handleServerAction(ctx, job)
    expect((await submit()).json().data).toMatchObject({ id: operationId, status: 'outcome_unknown' })
    expect((await requestAction(p, 'detach_iso')).statusCode).toBe(409)
    expect(isoBodies.slice(offset)).toEqual([{ iso: 41 }])
  })
  it('requires both ISO receipts and matching live media, with no duplicate writes, restart or wallet debit', async () => {
    const p = await buy(); await activate(p)
    const detail = async () => (await app.inject({ url: `/api/servers/${p.server.id}/management?refresh=1`, headers: p.headers })).json().data
    const balance = async () => (await ctx.db.query.wallets.findFirst({ where: t => eq(t.id, p.wallet.id) }))!.balanceRial
    const original = await balance(), before = calls.length, offset = isoBodies.length
    expect((await detail()).capabilities.iso).toBe(true)
    const key = randomUUID(), submit = () => requestAction(p, 'attach_iso', key, { iso: '41' })
    const operationId = (await submit()).json().data.id
    const machine = machines.get(p.providerId)!
    const operation = async (id: string) => (await ctx.db.query.providerOperations.findFirst({ where: t => eq(t.id, id) }))!
    const job = { operationId, serverId: p.server.id, action: 'attach_iso' as const }
    await handleServerAction(ctx, job)
    await handleServerAction(ctx, job)
    expect(isoBodies.slice(offset)).toEqual([{ iso: 41 }])
    const receipt = actions.get(((await operation(operationId)).responseMetadata as { actionId: number }).actionId)!
    receipt.status = 'success'
    machine.iso = { id: 42 }
    await handleServerSync(ctx, { serverId: p.server.id })
    expect((await operation(operationId)).completedAt).toBeNull()
    machine.iso = { id: 41 }
    await handleServerSync(ctx, { serverId: p.server.id })
    expect((await operation(operationId)).status).toBe('succeeded')
    expect((await submit()).json().data.id).toBe(operationId)
    expect((await detail()).capabilities.iso).toBe(false)
    expect((await requestAction(p, 'attach_iso', randomUUID(), { iso: '41' })).statusCode).toBe(409)
    const detach = await action(p, 'detach_iso')
    await handleServerAction(ctx, { operationId: detach, serverId: p.server.id, action: 'detach_iso' })
    actions.get(((await operation(detach)).responseMetadata as { actionId: number }).actionId)!.status = 'success'
    delete machine.iso
    await handleServerSync(ctx, { serverId: p.server.id })
    expect((await operation(detach)).completedAt).toBeNull()
    machine.iso = null
    await handleServerSync(ctx, { serverId: p.server.id })
    expect((await operation(detach)).status).toBe('succeeded')
    expect(await balance()).toBe(original)
    expect(calls.slice(before).filter(call => call.method !== 'GET').map(call => call.path)).toEqual([
      `/servers/${p.providerId}/actions/attach_iso`, `/servers/${p.providerId}/actions/detach_iso`,
    ])
  })
  it('separates enabling and cancelling Rescue from reboot and exposes a session-bound password deadline', async () => {
    const p = await buy(); await activate(p)
    const finish = async (command: 'enable_rescue' | 'disable_rescue') => {
      const id = await action(p, command)
      await handleServerAction(ctx, { operationId: id, serverId: p.server.id, action: command })
      const operation = (await ctx.db.query.providerOperations.findFirst({ where: t => eq(t.id, id) }))!
      actions.get((operation.responseMetadata as { actionId: number }).actionId)!.status = 'success'
      machines.get(p.providerId)!.rescue_enabled = command === 'enable_rescue'
      await handleServerSync(ctx, { serverId: p.server.id })
      return id
    }
    const inspect = async () => (await app.inject({ url: `/api/servers/${p.server.id}/management?refresh=1`, headers: p.headers })).json().data
    const before = calls.length
    const id = await finish('enable_rescue')
    const armed = await inspect()
    expect(armed.facts.rescueEnabled).toBe(true)
    expect(armed.operations).toContainEqual(expect.objectContaining({ id, status: 'confirmed' }))
    expect(armed.credentials).toContainEqual(expect.objectContaining({ operationId: id, claimedAt: null, expiresAt: expect.any(String) }))
    const claim = () => app.inject({ method: 'POST', url: `/api/servers/${p.server.id}/credentials/claim`, headers: p.headers, payload: { operationId: id } })
    expect((await claim()).statusCode).toBe(200)
    expect((await claim()).statusCode).toBe(409)
    await finish('disable_rescue')
    expect((await inspect()).facts.rescueEnabled).toBe(false)
    expect(calls.slice(before).filter(call => call.method === 'POST').map(call => call.path)).toEqual([
      `/servers/${p.providerId}/actions/enable_rescue`, `/servers/${p.providerId}/actions/disable_rescue`,
    ])
  })
  it('rechecks an unresolved password reset until a definitive rejection without sending another reset', async () => {
    const p = await buy(); await activate(p)
    const id = await action(p, 'reset_password')
    await handleServerAction(ctx, { operationId: id, serverId: p.server.id, action: 'reset_password' })
    const op = (await ctx.db.query.providerOperations.findFirst({ where: t => eq(t.id, id) }))!
    const { actionId } = op.responseMetadata as { actionId: number }
    await ctx.db.update(providerOperations).set({ status: 'unknown' }).where(eq(providerOperations.id, id))
    const recheck = () => app.inject({ method: 'POST', headers: p.headers, remoteAddress: p.remoteAddress,
      url: `/api/servers/${p.server.id}/management/operations/${id}/recheck` })
    expect((await recheck()).json().data).toMatchObject({ checkFailed: false,
      operation: { id, status: 'outcome_unknown', lastCheckedAt: expect.any(String) } })
    actions.get(actionId)!.status = 'error'
    expect((await recheck()).json().data).toMatchObject({ checkFailed: false,
      operation: { id, status: 'failed', lastCheckedAt: expect.any(String) } })
    expect(calls.filter(call => call.method === 'POST' && call.path === `/servers/${p.providerId}/actions/reset_password`)).toHaveLength(1)
    expect((await app.inject({ method: 'POST', headers: p.headers, url: `/api/servers/${p.server.id}/credentials/claim`, payload: { operationId: id } })).statusCode).toBe(409)
  })
  it('validates resize previews, rejects client pricing and changes only future billing after provider confirmation', async () => {
    const p = await buy(); await activate(p)
    const offer = await findOfferByProductAndLocation(ctx.db, 'hetzner', 'cx-fixture-large:EUR', 'hel1')
    const url = `/api/servers/${p.server.id}/resize-preview`, payload = { offerId: offer!.id, upgradeDisk: true }
    expect((await app.inject({ method: 'POST', url, headers: p.headers, payload })).statusCode).toBe(422)
    machines.get(p.providerId)!.status = 'off'; await handleServerSync(ctx, { serverId: p.server.id })
    const keep = await app.inject({ method: 'POST', url, headers: p.headers, payload: { ...payload, upgradeDisk: false } })
    expect(keep.statusCode, keep.body).toBe(200)
    expect(keep.json().data).toMatchObject({ currentDiskGb: 40, resultingDiskGb: 40, upgradeDisk: false, powerAfterResize: 'may_start' })
    const response = await app.inject({ method: 'POST', url, headers: p.headers, payload })
    expect(response.statusCode, response.body).toBe(200)
    const preview = response.json().data, sub = (await ctx.db.query.subscriptions.findFirst({ where: t => eq(t.serverId, p.server.id) }))!
    expect(preview).toMatchObject({ currentPriceRial: sub.priceRial, immediateChargeRial: 0, serverType: largerType.name,
      currentDiskGb: 40, resultingDiskGb: 80, upgradeDisk: true, powerAfterResize: 'may_start' })
    expect(preview.priceRial).toBeGreaterThan(sub.priceRial)
    const resizeKey = randomUUID()
    const submit = (extra = {}) => app.inject({ method: 'POST', remoteAddress: p.remoteAddress, url: `/api/servers/${p.server.id}/management/actions`, headers: { ...p.headers, 'idempotency-key': resizeKey }, payload: { action: 'resize', quoteId: preview.quoteId, upgradeDisk: true, hostname: 'fixture-server', confirm: true, ...extra } })
    expect((await submit({ priceRial: 1 })).statusCode).toBe(422)
    machines.get(p.providerId)!.status = 'running'
    expect((await submit()).statusCode).toBe(422)
    machines.get(p.providerId)!.status = 'off'
    const accepted = await submit(); expect(accepted.statusCode, accepted.body).toBe(202)
    const id = accepted.json().data.id, balance = (await ctx.db.query.wallets.findFirst({ where: t => eq(t.id, p.wallet.id) }))!.balanceRial
    await ctx.db.update(idempotencyKeys).set({ expiresAt: new Date(0) }).where(eq(idempotencyKeys.key, preview.quoteId))
    expect((await submit()).json().data.id).toBe(id)
    expect((await submit({ upgradeDisk: false })).statusCode).toBe(409)
    await handleServerAction(ctx, { operationId: id, serverId: p.server.id, action: 'resize' })
    const op = (await ctx.db.query.providerOperations.findFirst({ where: t => eq(t.id, id) }))!, actionId = (op.responseMetadata as { actionId: number }).actionId
    expect((await ctx.db.query.subscriptions.findFirst({ where: t => eq(t.id, sub.id) }))!.priceRial).toBe(sub.priceRial)
    machines.get(p.providerId)!.server_type = largerType; machines.get(p.providerId)!.primary_disk_size = 80; machines.get(p.providerId)!.status = 'running'
    actions.get(actionId)!.status = 'success'; await handleServerSync(ctx, { serverId: p.server.id })
    const confirmed = (await ctx.db.query.providerOperations.findFirst({ where: t => eq(t.id, id) }))!
    expect(managementDto(confirmed)).toMatchObject({ resize: { powerBefore: 'suspended', powerAfter: 'active', startedAfterResize: true } })
    expect((await ctx.db.query.subscriptions.findFirst({ where: t => eq(t.id, sub.id) }))!.priceRial).toBe(sub.priceRial)
    expect((await ctx.db.query.wallets.findFirst({ where: t => eq(t.id, p.wallet.id) }))!.balanceRial).toBe(balance)
    expect((await ctx.db.query.invoices.findFirst({ where: t => eq(t.orderId, p.orderId) }))!.totalRial).toBe(sub.priceRial)
    expect(await ctx.db.query.subscriptionEvents.findFirst({ where: t => eq(t.subscriptionId, sub.id) })).toBeTruthy()
  })
  it('rechecks a shutdown without dispatching it again and unlocks resize only after confirmed shutdown', async () => {
    const p = await buy(); await activate(p)
    const operationId = await action(p, 'power_off')
    await handleServerAction(ctx, { operationId, serverId: p.server.id, action: 'power_off' })
    const op = (await ctx.db.query.providerOperations.findFirst({ where: t => eq(t.id, operationId) }))!
    const actionId = (op.responseMetadata as { actionId: number }).actionId
    await ctx.db.update(providerOperations).set({ status: 'unknown' }).where(eq(providerOperations.id, operationId))
    const serverUrl = `/api/servers/${p.server.id}`
    const check = (id = operationId) => app.inject({ method: 'POST', url: `${serverUrl}/management/operations/${id}/recheck`, headers: p.headers, remoteAddress: p.remoteAddress })
    const offer = await findOfferByProductAndLocation(ctx.db, 'hetzner', 'cx-fixture-large:EUR', 'hel1')
    const preview = () => app.inject({ method: 'POST', url: `${serverUrl}/resize-preview`, headers: p.headers, payload: { offerId: offer!.id, upgradeDisk: false } })
    expect((await check(randomUUID())).statusCode).toBe(404)
    const another = await buy()
    expect((await app.inject({ method: 'POST', url: `${serverUrl}/management/operations/${operationId}/recheck`, headers: another.headers })).statusCode).toBe(404)
    const receipt = actions.get(actionId)!
    actions.delete(actionId)
    expect((await check()).json().data).toMatchObject({ checkFailed: true, operation: { status: 'outcome_unknown' } })
    actions.set(actionId, receipt)
    expect((await check()).json().data).toMatchObject({ checkFailed: false, operation: { status: 'outcome_unknown' } })
    receipt.status = 'success'
    expect((await check()).json().data.operation.status).toBe('outcome_unknown')
    expect((await preview()).statusCode).toBe(409)
    machines.get(p.providerId)!.status = 'off'
    expect((await check()).json().data.operation.status).toBe('confirmed')
    expect((await check()).json().data.operation.status).toBe('confirmed')
    expect((await app.inject({ url: `${serverUrl}/management?refresh=1`, headers: p.headers })).json().data)
      .toMatchObject({ providerState: 'suspended', resizeBlock: null })
    const quote = await preview()
    expect(quote.statusCode, quote.body).toBe(200)
    expect(calls.filter(c => c.method === 'POST' && c.path === `/servers/${p.providerId}/actions/poweroff`)).toHaveLength(1)
  })
  it('caches real metric samples without converting unavailable data to zero', async () => {
    const p = await buy(); await activate(p)
    const url = `/api/servers/${p.server.id}/metrics?window=6h`, before = calls.filter(c => c.path.endsWith('/metrics')).length
    const first = await app.inject({ url, headers: p.headers }), second = await app.inject({ url, headers: p.headers })
    expect(first.statusCode, first.body).toBe(200); expect(second.json()).toEqual(first.json())
    expect(first.json().data.series.cpu).toEqual([[100, 15], [160, null], [220, null], [280, 0]])
    expect(calls.filter(c => c.path.endsWith('/metrics')).length - before).toBe(1)
    expect((await app.inject({ url: `/api/servers/${p.server.id}/metrics?window=100h`, headers: p.headers })).statusCode).toBe(422)
  })
  it('fails a queued start safely if funds disappear before dispatch and blocks stale jobs after confirmed deletion', async () => {
    const p = await buy(); await activate(p)
    machines.get(p.providerId)!.status = 'off'; await handleServerSync(ctx, { serverId: p.server.id })
    const id = await action(p, 'power_on')
    await ctx.db.update(wallets).set({ balanceRial: 0 }).where(eq(wallets.id, p.wallet.id))
    const before = calls.filter(c => c.method !== 'GET').length
    await handleServerAction(ctx, { operationId: id, serverId: p.server.id, action: 'power_on' })
    expect((await ctx.db.query.providerOperations.findFirst({ where: t => eq(t.id, id) }))!).toMatchObject({ status: 'failed', lastError: 'insufficient funding before provider dispatch' })
    expect(calls.filter(c => c.method !== 'GET')).toHaveLength(before)
    const deleteId = await action(p, 'delete'); machines.delete(p.providerId)
    await handleServerAction(ctx, { operationId: deleteId, serverId: p.server.id, action: 'delete' })
    await ctx.db.insert(providerOperations).values({ provider: 'hetzner', kind: 'server_management', action: 'power_on', referenceType: 'server', referenceId: p.server.id, businessKey: `fixture-stale:${randomUUID()}`, status: 'pending', requestMetadata: { providerServerId: p.server.providerServerId } })
    const stale = (await ctx.db.query.providerOperations.findMany({ where: t => eq(t.referenceId, p.server.id) })).find(op => op.status === 'pending')!
    await handleServerAction(ctx, { operationId: stale.id, serverId: p.server.id, action: 'power_on' })
    expect((await ctx.db.query.providerOperations.findFirst({ where: t => eq(t.id, stale.id) }))!.status).toBe('failed')
    expect(calls.filter(c => c.method !== 'GET')).toHaveLength(before)
  })
  it('does not grant another customer management, order tracking or console access', async () => {
    const p = await buy(), other = await buy(); await activate(p)
    for (const path of [`/servers/${p.server.id}/management`, `/servers/provisioning/${p.orderId}`, `/servers/${p.server.id}/metrics`]) expect((await app.inject({ url: `/api${path}`, headers: other.headers })).statusCode).toBe(404)
    const denied = await app.inject({ method: 'POST', url: `/api/servers/${p.server.id}/console`, headers: { cookie: `cloud_session=${other.session.token}` }, payload: {} })
    expect(denied.statusCode).toBe(404)
    expect(calls.filter(c => c.method !== 'GET').every(c => c.account === 'Bearer fixture-project-secret')).toBe(true)
  })
  it('gives only the owner verified backup metadata from the owning project without dispatching mutations', async () => {
    const p = await buy(), other = await buy(); await activate(p)
    machines.get(p.providerId)!.backup_window = '22-02'
    const url = `/api/servers/${p.server.id}/backups`
    const start = calls.length
    expect((await app.inject({ url })).statusCode).toBe(401)
    expect((await app.inject({ url, headers: other.headers })).statusCode).toBe(404)
    expect(calls).toHaveLength(start)
    const response = await app.inject({ url, headers: p.headers })
    expect(response.statusCode, response.body).toBe(200)
    expect(response.headers['cache-control']).toBe('no-store')
    expect(response.json()).toEqual({ data: { state: 'enabled', windowUtc: '22-02', images: [{ id: '501', createdAt: '2026-12-01T00:00:00.000Z' }] } })
    expect(calls.slice(start)).toEqual([
      { method: 'GET', path: `/servers/${p.providerId}`, account: 'Bearer fixture-project-secret' },
      { method: 'GET', path: '/images', account: 'Bearer fixture-project-secret' },
    ])
    await ctx.db.update(servers).set({ status: 'terminated', terminatedAt: new Date() }).where(eq(servers.id, p.server.id))
    expect((await app.inject({ url, headers: p.headers })).statusCode).toBe(409)
    expect(calls).toHaveLength(start + 2)
  })
  it('enforces live delete protection, image eligibility and confirmed rebuild output', async () => {
    const p = await buy(); await activate(p)
    machines.get(p.providerId)!.protection = { delete: true, rebuild: false }
    const deletion = await action(p, 'delete'), before = calls.filter(c => c.method === 'DELETE').length
    await handleServerAction(ctx, { operationId: deletion, serverId: p.server.id, action: 'delete' })
    expect(calls.filter(c => c.method === 'DELETE')).toHaveLength(before)
    expect((await ctx.db.query.servers.findFirst({ where: t => eq(t.id, p.server.id) }))!.terminationState).toBe('delete_failed')
    const rebuild = (image: string) => app.inject({ method: 'POST', remoteAddress: p.remoteAddress, url: `/api/servers/${p.server.id}/management/actions`, headers: { ...p.headers, 'idempotency-key': randomUUID() }, payload: { action: 'rebuild', image, hostname: 'fixture-server', confirm: true } })
    const invalid = await rebuild('999'), invalidId = invalid.json().data.id
    await handleServerAction(ctx, { operationId: invalidId, serverId: p.server.id, action: 'rebuild' })
    expect((await ctx.db.query.providerOperations.findFirst({ where: t => eq(t.id, invalidId) }))!.status).toBe('failed')
    const accepted = await rebuild('11'); expect(accepted.statusCode, accepted.body).toBe(202)
    const id = accepted.json().data.id
    await handleServerAction(ctx, { operationId: id, serverId: p.server.id, action: 'rebuild' })
    const claim = () => app.inject({ method: 'POST', url: `/api/servers/${p.server.id}/credentials/claim`, headers: p.headers, payload: { operationId: id } })
    expect((await claim()).statusCode).toBe(409)
    const op = (await ctx.db.query.providerOperations.findFirst({ where: t => eq(t.id, id) }))!
    actions.get((op.responseMetadata as { actionId: number }).actionId)!.status = 'success'
    await handleServerSync(ctx, { serverId: p.server.id })
    expect((await claim()).json().data.password).toBe('Fixture-sensitive-root-password!')
  })
  it('does not request provider metrics for a confirmed-deleted server', async () => {
    const p = await buy(); await activate(p)
    await ctx.db.update(servers).set({ status: 'terminated', terminationState: 'terminated', terminatedAt: new Date() }).where(eq(servers.id, p.server.id))
    const before = calls.length
    const response = await app.inject({ url: `/api/servers/${p.server.id}/metrics?window=1h`, headers: p.headers })
    expect(response.statusCode, response.body).toBe(409)
    expect(response.body).toContain('مانیتورینگ زنده برای سرور حذف‌شده در دسترس نیست')
    expect(calls).toHaveLength(before)
  })

  it('closes the console with an explicit expiry code at its deadline', async () => {
    const p = await buy(); await activate(p)
    openSocket.mockImplementation(() => {
      const events = new EventEmitter()
      const socket = Object.assign(events, { readyState: 1, bufferedAmount: 0, send() {}, close() { socket.readyState = 3; events.emit('close', 1000) }, terminate() { socket.close() } })
      setImmediate(() => socket.emit('open'))
      return { socket, isCurrent: async () => true }
    })
    const headers = { cookie: `cloud_session=${p.session.token}`, host: 'app.test', origin: 'https://app.test' }
    const grant = await app.inject({ method: 'POST', url: `/api/servers/${p.server.id}/console`, remoteAddress: p.remoteAddress, headers, payload: {} })
    expect(grant.statusCode, grant.body).toBe(200)
    const realSetTimeout = globalThis.setTimeout
    const timeout = vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) => realSetTimeout(callback, delay === 300000 ? 250 : delay, ...args))
    try {
      const socket = await app.injectWS(`/api/servers/${p.server.id}/console/${grant.json().data.grantId}`, {
        headers, socket: Object.defineProperty(new Socket(), 'remoteAddress', { value: p.remoteAddress }),
      })
      expect((await once(socket, 'close'))[0]).toBe(consoleSessionExpiredCode)
    } finally { timeout.mockRestore() }
  })

  it('authorizes a one-use console by account, session and Origin and relays binary frames without exposing the provider URL', async () => {
    const p = await buy(); await activate(p)
    const issue = () => app.inject({ method: 'POST', url: `/api/servers/${p.server.id}/console`, remoteAddress: p.remoteAddress,
      headers: { cookie: `cloud_session=${p.session.token}` }, payload: {} })
    const response = await issue()
    expect(response.statusCode, response.body).toBe(200)
    expect(response.body).not.toContain('wss://')
    const grant = response.json().data, path = `/api/servers/${p.server.id}/console/${grant.grantId}`
    const headers = { cookie: `cloud_session=${p.session.token}`, host: 'app.test', origin: 'https://app.test' }
    const upgrade = (headers: Record<string, string>) => ({ headers, socket: Object.defineProperty(new Socket(), 'remoteAddress', { value: '192.0.2.111' }) })
    await expect(app.injectWS(path, upgrade({ ...headers, origin: 'https://foreign.test' }))).rejects.toThrow(/403/)
    const second = await createSession(ctx.db, p.user.id, {})
    await expect(app.injectWS(path, upgrade({ ...headers, cookie: `cloud_session=${second.token}` }))).rejects.toThrow(/403/)
    let currentRoute = true
    openSocket.mockImplementation(() => {
      const events = new EventEmitter()
      const socket = Object.assign(events, { readyState: 1, bufferedAmount: 0, send(data: Buffer) { events.emit('message', data, true) }, close() { socket.readyState = 3; events.emit('close', 1000) }, terminate() { socket.close() } })
      setImmediate(() => socket.emit('open'))
      return { socket, isCurrent: async () => currentRoute }
    })
    const realSetInterval = globalThis.setInterval
    const interval = vi.spyOn(globalThis, 'setInterval').mockImplementation((callback, delay, ...args) =>
      realSetInterval(callback, delay === 30000 ? 25 : delay, ...args))
    const socket = await app.injectWS(path, upgrade(headers)).finally(() => interval.mockRestore())
    const received = once(socket, 'message'); socket.send(Buffer.from('fixture-rfb-frame'))
    expect((await received)[0].toString()).toBe('fixture-rfb-frame')
    const closed = once(socket, 'close'); currentRoute = false
    expect((await closed)[0]).toBe(1011)
    expect(openSocket).toHaveBeenCalledTimes(1)
    const stored = (await ctx.db.query.serverSecrets.findFirst({ where: t => eq(t.id, grant.grantId) }))!
    expect(stored.encrypted).toBeNull(); expect(stored.claimedAt).toBeTruthy()
    await expect(app.injectWS(path, upgrade(headers))).rejects.toThrow(/403/)
    const issueGrant = async () => {
      const result = await issue()
      expect(result.statusCode, result.body).toBe(200)
      return result.json().data.grantId
    }
    const revoked = await issueGrant(), revokedPath = `/api/servers/${p.server.id}/console/${revoked}`
    expect((await app.inject({ method: 'DELETE', url: revokedPath, headers })).statusCode).toBe(204)
    await expect(app.injectWS(revokedPath, upgrade(headers))).rejects.toThrow(/403/)
    const expired = await issueGrant()
    await ctx.db.update(serverSecrets).set({ expiresAt: new Date(0) }).where(eq(serverSecrets.id, expired))
    await expect(app.injectWS(`/api/servers/${p.server.id}/console/${expired}`, upgrade(headers))).rejects.toThrow(/403/)
    expect(openSocket).toHaveBeenCalledTimes(1)
    expect((await issue()).statusCode).toBe(429)
  })
  it('keeps receipt-less legacy shutdown locked until an admin verifies terminal evidence, then allows safe owner deletion', async () => {
    const p = await buy(); await activate(p)
    const admin = await registerUser(ctx.db, { email: `operator-${randomUUID()}@fixture.test`, password: 'Fixture-customer-123!' })
    await ctx.db.update(users).set({ role: 'super_admin' }).where(eq(users.id, admin.id))
    const adminSession = await createSession(ctx.db, admin.id, {})
    const adminHeaders = { authorization: `Bearer ${adminSession.token}` }
    const started = new Date(Date.now() - 3_600_000)
    const [op] = await ctx.db.insert(providerOperations).values({ provider: 'hetzner', kind: 'server_action', action: 'power_off',
      referenceType: 'server', referenceId: p.server.id, businessKey: randomUUID(), status: 'unknown', attemptCount: 1,
      createdAt: started, updatedAt: new Date(started.getTime() + 30_000), lastError: 'Hetzner mutation outcome is unknown' }).returning()
    const opId = op!.id, actionId = 424242
    const owner = { headers: p.headers, remoteAddress: p.remoteAddress }
    const serverUrl = `/api/servers/${p.server.id}`, adminUrl = `/api/admin/console/servers/${p.server.id}/legacy-power/${opId}`
    const review = () => app.inject({ url: adminUrl, headers: adminHeaders })
    const resolve = () => app.inject({ method: 'POST', url: adminUrl, headers: adminHeaders, payload: { actionId, note: 'Verified owning project receipt and original dispatch time' } })
    const recheck = () => app.inject({ method: 'POST', url: `${serverUrl}/management/operations/${opId}/recheck`, ...owner })
    const worker = () => handleServerAction(ctx, { operationId: opId, serverId: p.server.id, action: 'power_off' })
    const requestDelete = () => requestAction(p, 'delete')
    expect((await requestDelete()).statusCode).toBe(409)
    expect((await app.inject({ url: adminUrl, ...owner })).statusCode).toBe(403)
    expect((await review()).json().data).toEqual({ state: 'active', candidates: [] })
    expect((await resolve()).statusCode).toBe(409)
    expect((await app.inject({ method: 'POST', url: `/api/admin/provider-operations/${opId}/mark-rejected`, headers: adminHeaders, payload: {} })).statusCode).toBe(409)
    expect(await handleReconcile(ctx, { operationId: opId })).toEqual({ resolved: 0, underReview: 0 })
    const [checkA, checkB] = await Promise.all([recheck(), recheck(), worker()])
    for (const result of [checkA, checkB]) expect(result.json().data.operation).toMatchObject({ status: 'outcome_unknown', needsOperator: true })
    actions.set(actionId, { id: actionId, command: 'stop_server', status: 'running', started: started.toISOString(), resources: [{ type: 'server', id: p.providerId }] })
    expect((await resolve()).statusCode).toBe(409)
    Object.assign(actions.get(actionId)!, { status: 'error', finished: new Date(started.getTime() + 5_000).toISOString() })
    const [first, second] = await Promise.all([resolve(), resolve(), recheck(), worker()])
    expect([first, second].map(result => result.statusCode)).toEqual([200, 200])
    expect((await recheck()).json().data.operation.status).toBe('failed')
    expect(await ctx.db.query.providerOperations.findFirst({ where: t => eq(t.id, opId) })).toMatchObject({
      status: 'failed', attemptCount: 1, responseMetadata: { operatorResolution: { actionId, actorId: admin.id, providerStatus: 'error', observedState: 'active' } },
    })
    expect((await ctx.db.query.auditLogs.findMany({ where: t => eq(t.targetId, opId) })).filter(row => row.action === 'admin.legacy_power_operation.resolved')).toHaveLength(1)
    expect((await app.inject({ method: 'POST', url: `/api/admin/provider-operations/${opId}/retry`, headers: adminHeaders })).statusCode).toBe(409)
    expect(calls.filter(c => c.path === `/servers/${p.providerId}/actions`).every(c => c.method === 'GET' && c.account === 'Bearer fixture-project-secret')).toBe(true)
    expect(calls.filter(c => c.path === `/servers/${p.providerId}/actions/poweroff`)).toHaveLength(0)
    const deleted = await requestDelete()
    expect(deleted.statusCode, deleted.body).toBe(202)
    const deletionId = deleted.json().data.id
    const balance = (await ctx.db.query.wallets.findFirst({ where: t => eq(t.id, p.wallet.id) }))!.balanceRial
    try {
      loseDeleteResponse = true
      await handleServerAction(ctx, { operationId: deletionId, serverId: p.server.id, action: 'delete' })
    } finally { loseDeleteResponse = false }
    await handleServerSync(ctx, { serverId: p.server.id })
    expect((await ctx.db.query.servers.findFirst({ where: t => eq(t.id, p.server.id) }))?.status).toBe('terminated')
    expect(await ctx.db.query.subscriptions.findFirst({ where: t => eq(t.serverId, p.server.id) })).toMatchObject({ status: 'cancelled', autoRenew: false })
    expect((await ctx.db.query.wallets.findFirst({ where: t => eq(t.id, p.wallet.id) }))?.balanceRial).toBe(balance)
    expect((await ctx.db.query.invoices.findFirst({ where: t => eq(t.orderId, p.orderId) }))?.status).toBe('paid')
    expect(calls.filter(c => c.method === 'DELETE' && c.path === `/servers/${p.providerId}`)).toHaveLength(1)
  })

  it('recovers an old power-off with no Hetzner action so the owner can request deletion without a ticket', async () => {
    const p = await buy(); await activate(p)
    const started = new Date(Date.now() - 60 * 60_000)
    const [orphan] = await ctx.db.insert(providerOperations).values({
      provider: 'hetzner', kind: 'server_action', action: 'power_off', referenceType: 'server',
      referenceId: p.server.id, businessKey: randomUUID(), status: 'unknown', attemptCount: 1,
      createdAt: started, updatedAt: new Date(started.getTime() + 60_000),
      lastError: 'Hetzner mutation outcome is unknown',
    }).returning()
    const oldCreation = new Date(started.getTime() - 2 * 60_000), creationId = 800000 + p.providerId
    actions.set(creationId, { id: creationId, command: 'create_server', status: 'success',
      started: oldCreation.toISOString(), finished: new Date(oldCreation.getTime() + 8_000).toISOString(),
      resources: [{ type: 'server', id: p.providerId }] })

    const url = '/api/servers/' + p.server.id
    const recheck = () => app.inject({ method: 'POST', url: url + '/management/operations/' + orphan!.id + '/recheck',
      headers: p.headers, remoteAddress: p.remoteAddress })
    const deleteServer = () => requestAction(p, 'delete')
    expect((await deleteServer()).statusCode).toBe(409)
    const [a, b] = await Promise.all([recheck(), recheck()])
    expect(a.statusCode, a.body).toBe(200)
    expect(b.statusCode, b.body).toBe(200)
    expect((await ctx.db.query.providerOperations.findFirst({ where: t => eq(t.id, orphan!.id) })))
      .toMatchObject({ status: 'failed', responseMetadata: { recoveryEvidence: {
        type: 'exhaustive_no_dispatch', historyCount: 1, creationActionId: creationId,
        observedState: 'active', matchingActionsSinceRequest: 0,
      } } })
    const audit = await ctx.db.query.auditLogs.findMany({ where: t => eq(t.targetId, orphan!.id) })
    expect(audit.filter(row => row.action === 'server.legacy_power_off.no_dispatch_verified')).toHaveLength(1)
    const result = await deleteServer()
    expect(result.statusCode, result.body).toBe(202)
    expect(calls.filter(c => c.method === 'POST' && c.path === '/servers/' + p.providerId + '/actions/poweroff')).toHaveLength(0)
  })

  it('retains the legacy lock when the provider history includes a later server action', async () => {
    const p = await buy(); await activate(p)
    const started = new Date(Date.now() - 60 * 60_000)
    const [orphan] = await ctx.db.insert(providerOperations).values({
      provider: 'hetzner', kind: 'server_action', action: 'power_off', referenceType: 'server',
      referenceId: p.server.id, businessKey: randomUUID(), status: 'unknown', attemptCount: 1,
      createdAt: started, updatedAt: new Date(started.getTime() + 60_000),
    }).returning()
    const before = new Date(started.getTime() - 120_000), after = new Date(started.getTime() + 30_000)
    const creationId = 810000 + p.providerId, laterId = creationId + 1
    actions.set(creationId, { id: creationId, command: 'create_server', status: 'success',
      started: before.toISOString(), finished: new Date(before.getTime() + 5_000).toISOString(),
      resources: [{ type: 'server', id: p.providerId }] })
    actions.set(laterId, { id: laterId, command: 'start_server', status: 'success',
      started: after.toISOString(), finished: new Date(after.getTime() + 5_000).toISOString(),
      resources: [{ type: 'server', id: p.providerId }] })
    const recheck = await app.inject({ method: 'POST', url: '/api/servers/' + p.server.id +
      '/management/operations/' + orphan!.id + '/recheck', headers: p.headers, remoteAddress: p.remoteAddress })
    expect(recheck.statusCode).toBe(200)
    expect(recheck.json().data.operation.status).toBe('outcome_unknown')
    expect((await ctx.db.query.providerOperations.findFirst({ where: t => eq(t.id, orphan!.id) }))!.completedAt).toBeNull()
  })

  it('reports console eligibility and revokes an unused grant only for its browser session', async () => {
    const p = await buy(); await activate(p)
    const url = `/api/servers/${p.server.id}`
    const cookie = { cookie: `cloud_session=${p.session.token}` }
    const browser = { headers: cookie, remoteAddress: p.remoteAddress }
    const detail = (headers: Record<string, string>) => app.inject({ url: `${url}/management`, headers, remoteAddress: p.remoteAddress })
    expect((await detail(p.headers)).json().data.consoleBlock).toBe('browser_session_required')
    expect((await detail(cookie)).json().data.consoleBlock).toBeNull()
    const second = await createSession(ctx.db, p.user.id, {})
    const secondCookie = { cookie: `cloud_session=${second.token}` }
    const mismatch = await app.inject({ method: 'POST', url: `${url}/console`, payload: {}, ...browser, headers: { ...secondCookie, ...p.headers } })
    expect(mismatch.statusCode).toBe(403)
    const created = await app.inject({ method: 'POST', url: `${url}/console`, payload: {}, ...browser })
    expect(created.statusCode).toBe(200)
    const { grantId } = created.json().data
    const grantUrl = `${url}/console/${grantId}`
    const loadGrant = () => ctx.db.query.serverSecrets.findFirst({ where: t => eq(t.id, grantId) })
    await app.inject({ method: 'DELETE', url: grantUrl, ...browser, headers: secondCookie })
    expect((await loadGrant())?.encrypted).toBeTruthy()
    expect((await app.inject({ method: 'DELETE', url: grantUrl, ...browser })).statusCode).toBe(204)
    expect((await loadGrant())?.encrypted).toBeNull()
    await expect(app.injectWS(grantUrl, { headers: { ...cookie, origin: 'https://app.test', host: 'app.test' },
      socket: Object.defineProperty(new Socket(), 'remoteAddress', { value: '192.0.2.113' }) })).rejects.toThrow(/403/)
    await action(p, 'power_off')
    expect((await detail(cookie)).json().data.consoleBlock).toBe('operation_pending')
    expect((await app.inject({ method: 'POST', url: `${url}/console`, payload: {}, ...browser })).statusCode).toBe(409)
  })

  it('delivers one low-balance email per stage, skips crossed stages and resets after recovery', async ({ onTestFinished }) => {
    const p = await buy()
    await activate(p)
    const now = new Date()
    await ctx.db.update(subscriptions).set({ nextInvoiceAt: new Date(now.getTime() + 3_600_000) })
      .where(eq(subscriptions.serverId, p.server.id))
    const group = (await loadFundingFleet(ctx.db, p.user.id)).groups[0]!
    const inbox = await billingMailbox()
    onTestFinished(inbox.close)
    const deliver = vi.fn(inbox.send)
    const messages = () => deliver.mock.calls.map(([mail]) => mail).filter(mail => mail.to === p.user.email)
    const received = () => inbox.messages.filter(message => message.includes(p.user.email))
    const cover = async (hours: number, dispatch = true) => {
      await ctx.db.update(wallets).set({ balanceRial: group.activeCostRial * hours }).where(eq(wallets.id, p.wallet.id))
      await ctx.db.transaction(async tx => {
        await tx.select({ id: users.id }).from(users).where(eq(users.id, p.user.id)).for('no key update')
        await warnLowBalance(tx, p.user.id, await loadFundingFleet(tx, p.user.id, true), now)
      })
      if (dispatch) await dispatchBillingEmails(ctx.db, deliver)
    }
    await cover(73)
    expect(messages()).toHaveLength(0)
    expect(received()).toHaveLength(0)
    for (const hours of [71, 47, 23, 47, 23]) await cover(hours)
    expect(messages().map(mail => mail.subject)).toEqual([
      expect.stringContaining('۳ روز'), expect.stringContaining('۲ روز'), expect.stringContaining('۱ روز'),
    ])
    expect(messages().every(mail => mail.text.includes('/wallet') && mail.text.includes('fixture-server'))).toBe(true)
    expect(received()).toHaveLength(3)
    expect(new Set(messages().map(mail => mail.messageId)).size).toBe(3)
    for (const mail of messages()) expect(received().some(message => message.includes(mail.messageId))).toBe(true)
    await cover(72)
    await cover(20)
    expect(messages()).toHaveLength(4)
    expect(messages().at(-1)?.subject).toContain('۱ روز')
    await cover(73)
    await cover(71, false)
    await cover(47, false)
    await cover(20)
    expect(received()).toHaveLength(5)
    expect(messages().at(-1)?.subject).toContain('۱ روز')
    await cover(73)
    await cover(71, false)
    await cover(72)
    expect(received()).toHaveLength(5)
  })

  it('requires an observed stop before an operator can confirm a successful automatic shutdown receipt', async () => {
    const purchase = await buy()
    await activate(purchase)
    const admin = await registerUser(ctx.db, { email: `billing-${randomUUID()}@fixture.test`, password: 'Fixture-customer-123!' })
    await ctx.db.update(users).set({ role: 'super_admin' }).where(eq(users.id, admin.id))
    const session = await createSession(ctx.db, admin.id, {})
    const started = new Date(Date.now() - 60_000)
    const [operation] = await ctx.db.insert(providerOperations).values({
      provider: 'hetzner', kind: 'server_action', action: 'power_off', referenceType: 'server',
      referenceId: purchase.server.id, businessKey: randomUUID(), status: 'unknown', attemptCount: 1,
      createdAt: started, requestMetadata: { reason: 'low_balance', providerServerId: purchase.server.providerServerId },
    }).returning()
    const actionId = 700000 + purchase.providerId
    actions.set(actionId, { id: actionId, command: 'stop_server', status: 'success',
      started: started.toISOString(), finished: new Date().toISOString(), resources: [{ type: 'server', id: purchase.providerId }] })
    const resolve = () => app.inject({ method: 'POST', headers: { authorization: `Bearer ${session.token}` },
      url: `/api/admin/console/servers/${purchase.server.id}/legacy-power/${operation!.id}`,
      payload: { actionId, note: 'Checked the owning project and power state' } })
    const queued = () => ctx.db.query.billingNotificationEmails.findMany({ where: t => eq(t.userId, purchase.user.id) })
    expect((await resolve()).statusCode).toBe(409)
    expect(await queued()).toHaveLength(0)
    machines.get(purchase.providerId)!.status = 'off'
    expect((await resolve()).statusCode).toBe(200)
    expect(await queued()).toHaveLength(1)
    await dispatchBillingEmails(ctx.db, async () => 'accepted')
  })

  it('queues the low-credit shutdown email only after delayed provider confirmation and delivers it once', async ({ onTestFinished }) => {
    const inbox = await billingMailbox()
    onTestFinished(inbox.close)
    const deliver = vi.fn(inbox.send)
    const p = await buy()
    await activate(p)
    await ctx.db.update(wallets).set({ balanceRial: 1 }).where(eq(wallets.id, p.wallet.id))
    const op = await createServerActionOperation(ctx.db, p.server.id, 'power_off', { reason: 'low_balance', businessKey: randomUUID() })
    const queued = () => ctx.db.query.billingNotificationEmails.findMany({ where: t => eq(t.eventKey, `no-credit-stop:${op.id}`) })
    expect(await queued()).toHaveLength(0)
    await handleServerAction(ctx, { operationId: op.id, serverId: p.server.id, action: 'power_off' })
    const dispatched = (await ctx.db.query.providerOperations.findFirst({ where: t => eq(t.id, op.id) }))!
    const actionId = (dispatched.responseMetadata as { actionId: number }).actionId
    expect(await queued()).toHaveLength(0)
    machines.get(p.providerId)!.status = 'off'
    await handleServerSync(ctx, { serverId: p.server.id })
    expect(await queued()).toHaveLength(0)
    await dispatchBillingEmails(ctx.db, deliver)
    expect(inbox.messages).toHaveLength(0)
    actions.get(actionId)!.status = 'success'
    await Promise.all([handleServerSync(ctx, { serverId: p.server.id }), handleServerSync(ctx, { serverId: p.server.id })])
    expect(await queued()).toHaveLength(1)
    await Promise.all([dispatchBillingEmails(ctx.db, deliver), dispatchBillingEmails(ctx.db, deliver)])
    expect(deliver).toHaveBeenCalledOnce()
    expect(inbox.messages).toHaveLength(1)
    expect(inbox.messages[0]).toContain(p.user.email)
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ to: p.user.email,
      subject: expect.stringContaining('به‌دلیل کمبود اعتبار خاموش شد'), text: expect.stringContaining('/wallet') }))
  })

  async function blockedReset() {
    const purchase = await buy()
    await activate(purchase)
    const serverId = purchase.server.id
    const started = new Date(Date.now() - 60 * 60_000)
    const [operation] = await ctx.db.insert(providerOperations).values({
      provider: 'hetzner', kind: 'server_management', action: 'reset_password', referenceType: 'server',
      referenceId: serverId, businessKey: randomUUID(), status: 'unknown', attemptCount: 1,
      requestMetadata: { providerServerId: purchase.server.providerServerId },
      createdAt: started, updatedAt: new Date(started.getTime() + 30_000),
    }).returning()
    await ctx.db.update(wallets).set({ balanceRial: 1 }).where(eq(wallets.id, purchase.wallet.id))
    const [subscription] = await ctx.db.update(subscriptions).set({ currentPeriodEnd: started, nextInvoiceAt: started })
      .where(eq(subscriptions.serverId, serverId)).returning()
    const sync = () => handleServerSync(ctx, { serverId })
    const stops = async () => (await ctx.db.query.providerOperations.findMany({ where: t => eq(t.referenceId, serverId) }))
      .filter(item => item.action === 'power_off')
    const alert = () => ctx.db.query.settings.findFirst({
      where: t => eq(t.key, `billing.renewal-alert.${subscription!.id}.hourly_shutdown_unconfirmed`),
    })
    await handleRenewalSweep(ctx)
    expect(await stops()).toHaveLength(0)
    expect(await alert()).toBeUndefined()
    await ctx.db.update(servers).set({ billingPowerBlockedAt: new Date(Date.now() - 20 * 60_000) }).where(eq(servers.id, serverId))
    return { purchase, serverId, started, operation: operation!, sync, stops, alert }
  }

  it('requires both a verified external deletion and exact absence before retiring a blocked hourly server', async () => {
    const { purchase, serverId, started, operation, stops, alert } = await blockedReset()
    await handleRenewalSweep(ctx)
    const sub = (await ctx.db.query.subscriptions.findFirst({ where: t => eq(t.serverId, serverId) }))!
    const key = createHash('md5').update(sub.id).digest('hex').slice(0, 10)
    const reader = createHetznerProvider(config, { fetch: fetcher }).customer!
    const since = new Date(+started - 60_000)
    const review = () => hourlyReview(ctx.db, since, { key, reader })
    const cash = () => ctx.db.query.walletTransactions.findMany({ where: t => eq(t.walletId, purchase.wallet.id), orderBy: t => [t.id] })
    const bills = () => ctx.db.query.invoices.findMany({ where: t => eq(t.orderId, purchase.orderId) })
    const initial = [await cash(), await bills()]
    const index = calls.length
    const deletedAt = new Date()
    const reconcile = () => reconcileDeletedHourly(ctx.db, key, deletedAt)
    const receipt = { id: 970000 + purchase.providerId, command: 'delete_server', status: 'success',
      started: deletedAt.toISOString(), finished: deletedAt.toISOString(), resources: [{ type: 'server', id: purchase.providerId }] }
    actions.set(receipt.id, receipt)
    await expect(reconcile()).rejects.toThrow()
    readFailures.set(purchase.providerId, 403)
    try { await expect(reconcile()).rejects.toThrow() } finally { readFailures.delete(purchase.providerId) }
    machines.delete(purchase.providerId)
    actions.delete(receipt.id)
    await expect(reconcile()).rejects.toThrow()
    actions.set(receipt.id, { ...receipt, status: 'error' })
    await expect(reconcile()).rejects.toThrow()
    actions.set(receipt.id, receipt)
    await expect(reconcileDeletedHourly(ctx.db, key, new Date(+deletedAt - 1))).rejects.toThrow()
    const before = await review()
    expect(before.reports.find(r => r.key === key)).toMatchObject({ server_state: 'active', reset_state: 'unknown', alert: 'active',
      due: sub.currentPeriodEnd, reset_at: operation.createdAt })
    expect(before).toMatchObject({ evidence: { view: { unavailable: true, httpStatus: 404 },
      actions: [{ command: 'delete_server', status: 'success' }] } })
    expect(JSON.stringify(before)).not.toContain(purchase.server.providerServerId!)
    const [unsettled] = await ctx.db.insert(invoices).values({ userId: sub.userId, subscriptionId: sub.id,
      invoiceNumber: randomUUID(), dueAt: deletedAt, status: 'open', subtotalRial: 100, taxRial: 0, totalRial: 100 }).returning()
    expect((await review()).reports.find(r => r.key === key)).toMatchObject({ outstanding: 1 })
    await expect(reconcile()).rejects.toThrow()
    await ctx.db.update(invoices).set({ status: 'paid', paidAt: deletedAt }).where(eq(invoices.id, unsettled!.id))
    expect((await review()).reports.find(r => r.key === key)).toMatchObject({ outstanding: 0, mismatches: 1 })
    await ctx.db.update(invoices).set({ status: 'void', paidAt: null }).where(eq(invoices.id, unsettled!.id))
    expect((await review()).reports.find(r => r.key === key)).toMatchObject({ outstanding: 0, mismatches: 0 })
    expect((await Promise.all([reconcile(), reconcile()])).sort()).toEqual(['already_reconciled', 'reconciled'])
    expect((await ctx.db.query.subscriptions.findFirst({ where: t => eq(t.id, sub.id) }))).toMatchObject({ status: 'cancelled', autoRenew: false })
    expect((await ctx.db.query.servers.findFirst({ where: t => eq(t.id, serverId) }))).toMatchObject({ status: 'terminated', terminatedAt: deletedAt })
    expect((await ctx.db.query.providerOperations.findFirst({ where: t => eq(t.id, operation.id) }))?.status).toBe('failed')
    expect((await ctx.db.query.subscriptionEvents.findMany({ where: t => eq(t.subscriptionId, sub.id) }))
      .filter(item => item.event === 'external_deletion_confirmed')).toHaveLength(1)
    expect((await alert())?.value).toMatchObject({ status: 'resolved' })
    expect((await review()).reports.find(r => r.key === key)).toMatchObject({
      server_state: 'terminated', subscription_state: 'cancelled', reset_state: 'failed', alert: 'resolved', providerBound: true,
    })
    expect([await cash(), await bills()]).toEqual(initial)
    expect(await stops()).toHaveLength(0)
    expect(calls.slice(index).every(call => call.method === 'GET' && call.account === 'Bearer fixture-project-secret')).toBe(true)
  })

  it('alerts on an uncertain reset and stops once only after matching terminal evidence and a fresh funding check', async () => {
    const { purchase, serverId, started, operation, sync, stops, alert } = await blockedReset()
    const evidence = { id: 900000 + purchase.providerId, command: 'reset_password', status: 'running',
      started: started.toISOString(), resources: [{ type: 'server', id: purchase.providerId }] }
    actions.set(evidence.id, evidence)
    await sync()
    await handleRenewalSweep(ctx)
    expect(await stops()).toHaveLength(0)
    expect((await alert())?.value).toMatchObject({ status: 'active', serverId, shutdown: {
      operationId: operation.id, startedAt: started.toISOString(), status: 'unknown', providerState: 'active',
    } })
    actions.set(evidence.id, { ...evidence, status: 'success', finished: new Date(started.getTime() + 5_000).toISOString() })
    await Promise.all([sync(), sync()])
    expect(await ctx.db.query.providerOperations.findFirst({ where: t => eq(t.id, operation.id) }))
      .toMatchObject({ status: 'succeeded', responseMetadata: { actionId: evidence.id } })
    await Promise.all([handleRenewalSweep(ctx), handleRenewalSweep(ctx)])
    const operations = await stops()
    expect(operations).toHaveLength(1)
    const dispatch = () => handleServerAction(ctx, { serverId, operationId: operations[0]!.id, action: 'power_off' })
    await Promise.all([dispatch(), dispatch()])
    expect(calls.filter(call => call.method === 'POST' && call.path.startsWith(`/servers/${purchase.providerId}/actions/`))
      .map(call => call.path)).toEqual([`/servers/${purchase.providerId}/actions/poweroff`])
    const server = () => ctx.db.query.servers.findFirst({ where: t => eq(t.id, serverId) })
    expect((await server())?.status).toBe('active')
    const receipt = (await stops())[0]!.responseMetadata as { actionId: number }
    actions.get(receipt.actionId)!.status = 'success'
    machines.get(purchase.providerId)!.status = 'off'
    await sync()
    expect((await server())?.status).toBe('suspended')
    expect((await alert())?.value).toMatchObject({ status: 'resolved' })
    expect((await ctx.db.query.wallets.findFirst({ where: t => eq(t.id, purchase.wallet.id) }))?.balanceRial).toBe(1)
  })

  it('keeps an empty history unresolved and cancels the recovered shutdown if the wallet is topped up before dispatch', async () => {
    const { purchase, serverId, started, operation, sync, stops, alert } = await blockedReset()
    await sync()
    await handleRenewalSweep(ctx)
    expect(await stops()).toHaveLength(0)
    const creationId = 800000 + purchase.providerId
    actions.set(creationId, { id: creationId, command: 'create_server', status: 'success',
      started: new Date(started.getTime() - 60_000).toISOString(), finished: new Date(started.getTime() - 30_000).toISOString(),
      resources: [{ type: 'server', id: purchase.providerId }] })
    await sync()
    expect(await ctx.db.query.providerOperations.findFirst({ where: t => eq(t.id, operation.id) }))
      .toMatchObject({ status: 'failed', responseMetadata: { recoveryEvidence: { type: 'exhaustive_no_dispatch' } } })
    await handleRenewalSweep(ctx)
    const [stop] = await stops()
    await ctx.db.update(wallets).set({ balanceRial: 100000000 }).where(eq(wallets.id, purchase.wallet.id))
    await handleServerAction(ctx, { serverId, operationId: stop!.id, action: 'power_off' })
    expect((await stops())[0]?.status).toBe('failed')
    expect((await alert())?.value).toMatchObject({ status: 'resolved' })
    expect(calls.some(call => call.method === 'POST' && call.path === `/servers/${purchase.providerId}/actions/poweroff`)).toBe(false)
  })
})
