import { confirmedNoCreditStop } from '../notifications/sms-events.js'
import { randomUUID } from 'node:crypto'
import { and, desc, eq, inArray } from 'drizzle-orm'
import type { DbClient, DbOrTx } from '../../db/index.js'
import { providerOperations, servers, subscriptions, users } from '../../db/schema.js'
import { ConflictError, NotFoundError } from '../../lib/errors.js'
import { writeAudit } from '../audit/service.js'
import { getProvider } from '../providers/registry.js'
import type { ProviderServerView } from '../providers/provider.interface.js'
import { assertPowerOnFunding, loadFundingFleet, serverPowerPolicy } from '../billing/funding.js'
import { resolveRenewalAlerts } from '../billing/renewal-alerts.js'

export interface CreateServerRecordInput {
  userId: string
  orderId: string
  provider: string
  providerOrderId?: string
  providerServerId?: string
  providerProductId: string
  providerLocation: string
  hostname: string
  operatingSystem: string
  vcpu: number
  memoryMb: number
  diskGb: number
  trafficLimitGb?: number | null
}

export async function createServerRecord(db: DbOrTx, input: CreateServerRecordInput) {
  const [server] = await db
    .insert(servers)
    .values({
      userId: input.userId,
      orderId: input.orderId,
      provider: input.provider,
      providerOrderId: input.providerOrderId ?? null,
      providerServerId: input.providerServerId ?? null,
      providerProductId: input.providerProductId,
      providerLocation: input.providerLocation,
      hostname: input.hostname,
      status: 'provisioning',
      operatingSystem: input.operatingSystem,
      vcpu: input.vcpu,
      memoryMb: input.memoryMb,
      diskGb: input.diskGb,
      trafficLimitGb: input.trafficLimitGb ?? null,
    })
    .returning()
  if (!server) throw new Error('failed to create server record')
  return server
}

export async function getServerForUser(db: DbClient, userId: string, serverId: string) {
  const server = await db.query.servers.findFirst({ where: (t) => eq(t.id, serverId) })
  if (!server || server.userId !== userId) throw new NotFoundError('سرور یافت نشد')
  return server
}

export async function listServersForUser(db: DbClient, userId: string, opts: { limit?: number; offset?: number } = {}) {
  return db.query.servers.findMany({
    where: (t) => eq(t.userId, userId),
    orderBy: (t, { desc }) => [desc(t.createdAt), desc(t.id)],
    limit: opts.limit ?? 50,
    offset: opts.offset ?? 0,
  })
}

export async function listServerAddresses(db: DbOrTx, userId: string, includeReplacement = false) {
  const rows = await db.query.servers.findMany({
    columns: { id: true, ipv4: true, ipv6: true, hostname: true, providerLocation: true, status: true,
      provider: true, providerServerId: true, terminatedAt: true, terminationState: true },
    where: (t, { and, eq, inArray }) => and(eq(t.userId, userId), inArray(t.status, ['active', 'suspended'])),
    orderBy: (t, { desc }) => [desc(t.createdAt), desc(t.id)],
  })
  const eligibleIds = rows.filter(row => row.provider === 'hetzner' && row.ipv4).map(row => row.id)
  const latest = includeReplacement && eligibleIds.length
    ? await db.selectDistinctOn([providerOperations.referenceId], {
      serverId: providerOperations.referenceId, status: providerOperations.status,
    }).from(providerOperations).where(and(eq(providerOperations.kind, 'server_management'),
      eq(providerOperations.action, 'replace_primary_ipv4'), inArray(providerOperations.referenceId, eligibleIds)))
      .orderBy(providerOperations.referenceId, desc(providerOperations.createdAt), desc(providerOperations.id))
    : []
  const status = new Map(latest.map(operation => [operation.serverId, operation.status]))
  return rows.flatMap(row => ([['IPv4', row.ipv4], ['IPv6', row.ipv6]] as const).flatMap(([version, address]) => address ? [{
    id: `${row.id}:${version}`, address, version, status: row.status === 'active' ? 'active' : 'inactive',
    server: row.hostname, datacenter: row.providerLocation,
    ...(includeReplacement && version === 'IPv4' ? { primaryReplacement: {
      serverId: row.id, status: status.get(row.id) ?? null,
      unavailableReason: row.provider !== 'hetzner' ? 'ارائه‌دهنده از تعویض IPv4 اصلی پشتیبانی نمی‌کند.'
        : !row.providerServerId || row.terminatedAt || row.terminationState && row.terminationState !== 'delete_failed'
          ? 'وضعیت فعلی سرور اجازهٔ تعویض IPv4 را نمی‌دهد.' : null,
    } } : {}),
  }] : []))
}

export async function activateServer(db: DbOrTx, serverId: string, view?: ProviderServerView) {
  const now = new Date()
  await db.update(servers).set({ ...(view ? snapshotFields(view, now) : {}), status: 'active', activatedAt: now }).where(eq(servers.id, serverId))
  return now
}

function snapshotFields(view: ProviderServerView, timestamp: Date): Partial<typeof servers.$inferInsert> {
  const update: Partial<typeof servers.$inferInsert> = { lastSyncedAt: timestamp }
  if (view.ipv4) update.ipv4 = view.ipv4
  if (view.ipv6) update.ipv6 = view.ipv6
  if (view.hostname) update.hostname = view.hostname
  if (view.trafficUsedGb !== undefined) update.trafficUsedGb = Math.floor(view.trafficUsedGb)
  if (view.vcpu !== undefined) update.vcpu = view.vcpu
  if (view.memoryMb !== undefined) update.memoryMb = view.memoryMb
  if (view.diskGb !== undefined) update.diskGb = view.diskGb
  if (view.metadata) update.providerMetadata = view.metadata
  const image = view.metadata?.operatingSystem
  if (typeof image === 'string' && image) update.operatingSystem = image
  return update
}

/** A successful customer GET updates facts only. It must not settle power,
 * billing state or provider operations on behalf of the worker. */
export async function saveRetrievedServerSnapshot(db: DbClient, previous: typeof servers.$inferSelect, view: ProviderServerView, timestamp: Date) {
  if (!['active', 'suspended'].includes(view.state) || !previous.activatedAt) return
  await db.transaction(async tx => {
    const [current] = await tx.select().from(servers).where(eq(servers.id, previous.id)).for('update')
    if (!current || current.terminatedAt || ![null, 'delete_failed'].includes(current.terminationState) ||
      current.providerServerId !== view.providerServerId || current.ipv4 !== previous.ipv4 ||
      current.status !== previous.status || (current.lastSyncedAt && current.lastSyncedAt >= timestamp)) return
    const pending = await tx.query.providerOperations.findFirst({ where: t => and(eq(t.referenceId, current.id), eq(t.referenceType, 'server'),
      inArray(t.status, ['pending', 'running', 'unknown', 'needs_reconciliation'])), columns: { id: true } })
    if (!pending) await tx.update(servers).set(snapshotFields(view, timestamp)).where(eq(servers.id, current.id))
  })
}

export async function failServer(db: DbClient, serverId: string, error: string) {
  await db.update(servers).set({ status: 'failed', providerMetadata: { error } as never, lastSyncedAt: new Date() }).where(eq(servers.id, serverId))
}

export async function updateServerFromView(db: DbOrTx, serverId: string, view: ProviderServerView, observed?: { ipv4: string | null }) {
  const owner = await db.query.servers.findFirst({ where: (t) => eq(t.id, serverId) })
  if (!owner) return
  await db.transaction(async (tx) => {
    await tx.select({ id: users.id }).from(users).where(eq(users.id, owner.userId)).for('no key update')
    const [server] = await tx.select().from(servers).where(eq(servers.id, serverId)).for('update')
    if (!server) return
    if (server.terminatedAt || server.status === 'terminated') return
    if (observed && server.ipv4 !== observed.ipv4) return
    const ipOperation = await tx.query.providerOperations.findFirst({ where: t => and(eq(t.referenceId, server.id),
      eq(t.kind, 'server_management'), eq(t.action, 'replace_primary_ipv4'), inArray(t.status, ['pending', 'running', 'unknown', 'needs_reconciliation'])) })
    if (ipOperation) return
    if (server.providerServerId !== view.providerServerId) return
    const update = snapshotFields(view, new Date())
    if (view.state === 'suspended' || view.state === 'terminated' || view.state === 'active') update.status = view.state
    let billingBlocked = server.billingPowerBlocked
    if (view.state === 'active' && billingBlocked) {
      billingBlocked = serverPowerPolicy(server, await loadFundingFleet(tx, server.userId)).billingBlocked
      if (!billingBlocked) {
        update.billingPowerBlocked = false
        update.billingPowerBlockedAt = null
      }
    }
    await tx.update(servers).set(update).where(eq(servers.id, serverId))
    await confirmedNoCreditStop(tx, server, view.state === 'suspended')
    if (server.subscriptionId && server.billingPowerBlocked && server.status === 'active' &&
      (view.state === 'suspended' || (view.state === 'active' && !billingBlocked))) {
      await resolveRenewalAlerts(tx, server.subscriptionId + '.hourly_shutdown_unconfirmed')
    }
    if (server.subscriptionId && (view.state === 'suspended' || (view.state === 'active' && !billingBlocked))) {
      // Hourly subscriptions do not keep charging while the provider proves the server is off.
      await tx.update(subscriptions).set({ status: view.state === 'active' ? 'active' : 'suspended', updatedAt: new Date() }).where(and(
        eq(subscriptions.id, server.subscriptionId),
        eq(subscriptions.billingInterval, 'HOURLY'),
        inArray(subscriptions.status, ['active', 'grace', 'suspended']),
      ))
    }
  })
}

/**
 * Provider-backed server action (power-on/off/reboot). The caller (route) is
 * responsible for enqueueing the job; this creates the provider operation
 * record BEFORE the provider is contacted (idempotency + audit trail).
 */
export async function createServerActionOperation(
  db: DbOrTx,
  serverId: string,
  action: 'power_on' | 'power_off' | 'reboot',
  opts: { businessKey?: string; reason?: 'low_balance' } = {},
) {
  const owner = await db.query.servers.findFirst({ where: (t) => eq(t.id, serverId) })
  if (!owner) throw new NotFoundError('سرور یافت نشد')
  return db.transaction(async (tx) => {
    await tx.select({ id: users.id }).from(users).where(eq(users.id, owner.userId)).for('no key update')
    const [server] = await tx.select().from(servers).where(eq(servers.id, serverId)).for('update')
    if (!server?.providerServerId) throw new ConflictError('سرور هنوز در سرویس‌دهنده ثبت نشده است')
    if (server.terminatedAt || (server.terminationState && server.terminationState !== 'delete_failed')) throw new ConflictError('سرور در حال حذف است یا حذف شده است')
    if (server.status !== 'active' && server.status !== 'suspended') throw new ConflictError('وضعیت سرور برای عملیات برق مناسب نیست')
    if (action === 'power_on' && server.status !== 'suspended') throw new ConflictError('فقط سرور خاموش را می‌توان روشن کرد')
    if (action === 'reboot' && server.status !== 'active') throw new ConflictError('فقط سرور روشن را می‌توان راه‌اندازی مجدد کرد')
    getProvider(server.provider).require(action)
    if (action === 'power_on' || action === 'reboot') await assertPowerOnFunding(tx, server)
    const pending = await tx.query.providerOperations.findFirst({
      where: (t) => and(inArray(t.kind, ['server_action', 'server_management']), eq(t.referenceId, server.id), inArray(t.status, ['pending', 'running', 'unknown', 'needs_reconciliation'])),
    })
    if (pending) {
      if (pending.action !== action || pending.status === 'unknown') throw new ConflictError('عملیات قبلی سرور هنوز نهایی نشده است')
      return pending
    }
    const businessKey = opts.businessKey ?? `${server.provider}:${action}:server:${server.id}:${randomUUID()}`
    const existing = await tx.query.providerOperations.findFirst({ where: (t) => eq(t.businessKey, businessKey) })
    if (existing) return existing
    const [operation] = await tx.insert(providerOperations).values({
      provider: server.provider,
      kind: 'server_action',
      action,
      referenceType: 'server',
      referenceId: server.id,
      businessKey,
      status: 'pending',
      requestMetadata: { providerServerId: server.providerServerId, reason: opts.reason },
    }).returning()
    if (!operation) throw new Error('failed to create server action operation')
    return operation
  })
}

export async function recordServerActionAudit(db: DbClient, userId: string, serverId: string, action: string, ok: boolean) {
  await writeAudit(db, {
    actorId: userId,
    action: `server.${action}`,
    targetType: 'server',
    targetId: serverId,
    metadata: { ok },
  })
}

export async function countActiveServers(db: DbClient, userId: string): Promise<number> {
  const rows = await db.query.servers.findMany({ where: (t) => eq(t.userId, userId) })
  return rows.filter((s) => s.status === 'active').length
}
