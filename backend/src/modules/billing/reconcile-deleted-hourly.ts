import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import type { DbClient } from '../../db/index.js'
import { providerOperations, servers, serverSecrets, subscriptionEvents, subscriptions, users } from '../../db/schema.js'
import { writeAudit } from '../audit/service.js'
import { customerProvider } from '../servers/management.js'
import { resolveRenewalAlerts } from './renewal-alerts.js'

export async function reconcileDeletedHourly(db: DbClient, key: string, deletedAt: Date) {
  const refuse = () => new Error('Deletion evidence or local state did not match the incident')
  if (!/^[0-9a-f]{10}$/.test(key) || !Number.isFinite(+deletedAt) || +deletedAt > Date.now()) throw refuse()
  const matches = await db.select().from(servers)
    .where(sql`left(md5(${servers.subscriptionId}::text),10)=${key}`).limit(2)
  const before = matches[0]
  if (matches.length !== 1 || !before?.subscriptionId || before.provider !== 'hetzner' ||
    !before.providerServerId || !before.activatedAt || before.activatedAt >= deletedAt) throw refuse()
  const target = before.providerServerId
  if (!before.terminatedAt && (!before.billingPowerBlocked || !before.billingPowerBlockedAt || before.status !== 'active')) throw refuse()
  const provider = customerProvider(before)
  const history = await provider.actionHistory(target)
  const deletions = history.filter(item => item.command === 'delete_server' && item.status === 'success')
  const action = deletions[0]
  if (deletions.length !== 1 || !action?.finishedAt || Date.parse(action.finishedAt) !== +deletedAt ||
    Date.parse(action.startedAt) < +before.activatedAt || Date.parse(action.startedAt) > +deletedAt ||
    history.some(item => item.id !== action.id && Date.parse(item.startedAt) >= Date.parse(action.startedAt)) ||
    !await provider.absent(target)) throw refuse()
  return db.transaction(async tx => {
    await tx.select({ id: users.id }).from(users).where(eq(users.id, before.userId)).for('no key update')
    const [server] = await tx.select().from(servers).where(eq(servers.id, before.id)).for('update')
    if (!server || server.userId !== before.userId || server.provider !== before.provider ||
      server.providerServerId !== target || !server.subscriptionId || server.subscriptionId !== before.subscriptionId) throw refuse()
    const [sub] = await tx.select().from(subscriptions).where(eq(subscriptions.id, server.subscriptionId)).for('update')
    if (!sub || sub.serverId !== server.id || sub.userId !== server.userId || sub.billingInterval !== 'HOURLY') throw refuse()
    const event = 'external_deletion_confirmed'
    if (server.terminatedAt && +server.terminatedAt === +deletedAt && sub.status === 'cancelled' &&
      await tx.query.subscriptionEvents.findFirst({ where: t => and(eq(t.subscriptionId, sub.id), eq(t.event, event),
        sql`${t.metadata}->>'actionId'=${String(action.id)}`) })) return 'already_reconciled'
    if (server.terminatedAt || server.terminationState || server.status !== 'active' || !server.billingPowerBlocked ||
      !server.billingPowerBlockedAt || server.billingPowerBlockedAt >= deletedAt || sub.currentPeriodEnd >= deletedAt ||
      sub.status !== 'active' || !server.lastSyncedAt || server.lastSyncedAt > deletedAt) throw refuse()
    const alertId = sub.id + '.hourly_shutdown_unconfirmed'
    const alert = (await tx.query.settings.findFirst({ where: t => eq(t.key, 'billing.renewal-alert.' + alertId) }))?.value as
      { status?: string; serverId?: string; shutdown?: { operationId?: string } } | undefined
    const pending = await tx.select().from(providerOperations).where(and(eq(providerOperations.referenceType, 'server'),
      eq(providerOperations.referenceId, server.id), isNull(providerOperations.completedAt),
      inArray(providerOperations.status, ['pending', 'running', 'unknown', 'needs_reconciliation']))).for('update')
    const reset = pending[0]
    const receipt = reset?.responseMetadata as { actionId?: unknown; accepted?: unknown; command?: unknown } | null
    if (pending.length !== 1 || !reset || reset.provider !== server.provider || reset.kind !== 'server_management' ||
      reset.action !== 'reset_password' || reset.status !== 'unknown' || reset.createdAt >= deletedAt ||
      reset.attemptCount !== 1 || reset.providerRequestId || reset.providerCorrelationId ||
      receipt?.actionId || receipt?.accepted || receipt?.command ||
      (reset.requestMetadata as { providerServerId?: string } | null)?.providerServerId !== target ||
      alert?.serverId !== server.id || !['active', 'acknowledged'].includes(alert.status ?? '') ||
      alert.shutdown?.operationId !== reset.id) throw refuse()
    if (await tx.query.invoices.findFirst({ where: t => and(eq(t.subscriptionId, sub.id),
      inArray(t.status, ['draft', 'open', 'overdue'])) }) ||
      await tx.query.renewalAttempts.findFirst({ where: t => and(eq(t.subscriptionId, sub.id), eq(t.status, 'pending')) })) throw refuse()

    const now = new Date()
    const metadata = { actionId: action.id, deletedAt: deletedAt.toISOString(), confirmedAt: now.toISOString(),
      providerAbsent: true, resetOperationId: reset.id, lastPeriodEnd: sub.currentPeriodEnd.toISOString(), financialHistoryRetained: true }
    await tx.update(servers).set({ status: 'terminated', terminationState: 'terminated', terminatedAt: deletedAt,
      lastSyncedAt: now, billingPowerBlocked: false, billingPowerBlockedAt: null }).where(eq(servers.id, server.id))
    await tx.update(subscriptions).set({ status: 'cancelled', autoRenew: false, cancelledAt: now, updatedAt: now,
      graceUntil: null }).where(eq(subscriptions.id, sub.id))
    await tx.update(providerOperations).set({ status: 'failed', completedAt: now, updatedAt: now,
      lastError: 'Cancelled after confirmed external server deletion. Original password reset outcome unknown.' })
      .where(eq(providerOperations.id, reset.id))
    await tx.update(serverSecrets).set({ encrypted: null, acknowledgedAt: now }).where(eq(serverSecrets.serverId, server.id))
    await tx.insert(subscriptionEvents).values({ subscriptionId: sub.id, event, metadata })
    await resolveRenewalAlerts(tx, alertId)
    await writeAudit(tx, { action: 'server.external_deletion.confirmed', targetType: 'server', targetId: server.id, metadata })
    return 'reconciled'
  })
}
