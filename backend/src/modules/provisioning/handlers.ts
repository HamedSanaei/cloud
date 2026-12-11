import { enqueueSms, dispatchSms } from '../notifications/sms.js'
import { dispatchSmsCreditEmails, monitorSmsCredit } from '../notifications/sms-credit.js'
import { dispatchBillingEmails } from '../notifications/billing-email.js'
import { dispatchTicketCreatedEmails } from '../tickets/admin-email.js'
import { dispatchTicketReplyEmails } from '../tickets/email.js'
import { dispatchServerActivationEmails, enqueueServerActivationEmail } from '../servers/activation-email.js'
import { quotedHetznerTraffic } from '../pricing/hetzner-traffic.js'
import { isTrafficByteCount } from '../../contracts/home-tariffs.js'
import { sweepSmsEvents, smsToman, smsDate } from '../notifications/sms-events.js'
import { isRenewalPriceBlocked, latestApprovedEuro, renewalPrice } from '../pricing/renewal.js'
import { fxMaxAgeMs, getActiveFxRate } from '../pricing/service.js'
import { monitorEuroRenewals, observeRenewalAlert, resolveRenewalAlerts } from '../billing/renewal-alerts.js'
import { observeHetznerTraffic, settleTrafficCharges, sweepStandaloneHetznerTraffic, trafficCharges, warnTrafficFunds } from '../billing/hetzner-traffic.js'
import { getConfig } from '../../config.js'
import { createLogger } from '../../logger.js'
/**
 * Job handlers. These are plain functions (no BullMQ dependency) so they can
 * be unit-tested directly. The worker wraps them with retry/backoff.
 *
 * Safety invariants (tested):
 *  - A provider order is placed at most once per order: the provider operation
 *    row with a unique business key is created BEFORE the provider is called,
 *    so concurrent workers/retries can never double-order.
 *  - A network failure after dispatch marks the operation UNKNOWN and
 *    schedules reconciliation — never a blind re-order and never an
 *    automatic refund.
 */
import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import type { DbClient } from '../../db/index.js'
import { invoices, invoiceItems, orderEvents, orders, providerOperations, renewalAttempts, servers, subscriptions, users, wallets } from '../../db/schema.js'
import {
  AppError,
  ProviderPermanentError,
  ProviderRetryableError,
  ProviderUnknownError,
} from '../../lib/errors.js'
import { writeAudit } from '../audit/service.js'
import { syncProviderCatalog, findOfferByProductAndLocation } from '../catalog/service.js'
import { generateNumber, transitionOrder } from '../orders/service.js'
import { createServerRecord, activateServer, updateServerFromView, createServerActionOperation } from '../servers/service.js'
import { addInterval, createSubscription, enterGracePeriod, extendSubscriptionPeriod, findGraceExpiredSubscriptions, findSubscriptionsDueForRenewal, suspendSubscription } from '../subscriptions/service.js'
import { getProvider } from '../providers/registry.js'
import { applyWalletTransaction, getWallet } from '../wallets/service.js'
import type { CloudQueues } from '../../jobs/queue.js'
import type { ProviderBillingOption, ProviderServerView, RecoveryResult } from '../providers/provider.interface.js'
import { assertPowerOnFunding, loadFundingFleet, warnLowBalance } from '../billing/funding.js'
import { reconcileBlockingPasswordReset, shutdownReviewDelayMs } from '../servers/power-reconciliation.js'
import { findBlockingManagementOperation, handleCustomerOperation, isOrphanedPowerOperation, notifyDelayedOperations, reconcileCustomerOperations, recordOperationFailure } from '../servers/management.js'
import { advancePrimaryIpv4 } from '../servers/primary-ip-operation.js'
import { replacePrimaryIpv4 } from '../servers/primary-ip-request.js'
import { notifyServerOperation, publishNotification } from '../notifications/service.js'
import type { ManagementAction } from '../providers/customer.interface.js'
import { purgeExpiredServerSecrets, sealServerSecret, startInitialPasswordWindow } from '../servers/secrets.js'
import { settleRejectedProvision } from './rejection.js'
import { recordEvent } from '../system/events.js'

export interface HandlerContext {
  db: DbClient
  queues: CloudQueues
}
const deliveryLogger = createLogger('notification-delivery')

const MAX_PROVISION_ATTEMPTS = 5

// ---------------------------------------------------------------------------
// Catalog sync
// ---------------------------------------------------------------------------
export async function handleCatalogSync(ctx: HandlerContext, data: { provider: string; actorId?: string | null }) {
  const provider = getProvider(data.provider)
  return syncProviderCatalog(ctx.db, provider, { actorId: data.actorId ?? null })
}

// ---------------------------------------------------------------------------
// Provision — the critical path
// ---------------------------------------------------------------------------
export async function handleProvision(ctx: HandlerContext, data: { orderId: string }): Promise<{ status: string; skipped?: boolean }> {
  const { db, queues } = ctx
  const order = await db.query.orders.findFirst({ where: (t) => eq(t.id, data.orderId) })
  if (!order) return { status: 'order_not_found', skipped: true }

  const businessKey = `${order.provider}:provision:order:${order.id}`
  let op = await db.query.providerOperations.findFirst({ where: (t) => eq(t.businessKey, businessKey) })

  // Terminal op states are decided by the operation record, not the order row:
  // - succeeded => no-op (idempotent replay), whatever the order status is.
  if (op && op.status === 'succeeded') return { status: 'already_provisioned', skipped: true }
  // - unknown => ambiguous provider result; reconcile, never re-order.
  if (op && (op.status === 'unknown' || op.status === 'needs_reconciliation')) {
    await queues.addReconcile(op.id)
    return { status: 'unknown_needs_reconciliation', skipped: true }
  }
  // - failed with exhausted attempts or an explicit permanent rejection =>
  //   never retried automatically.
  if (op && op.status === 'failed') {
    const meta = (op.responseMetadata ?? {}) as Record<string, unknown>
    if (op.attemptCount >= MAX_PROVISION_ATTEMPTS || meta.permanent === true) {
      if (meta.permanent === true && ['paid', 'queued', 'provisioning'].includes(order.status)) await failServerOrder(ctx, order.id, op.lastError ?? 'Provider rejected the request')
      if (meta.definitiveRejection === true) await settleRejectedProvision(db, op.id)
      return { status: 'permanently_failed', skipped: true }
    }
  }

  if (order.status !== 'paid' && order.status !== 'queued' && order.status !== 'provisioning') {
    return { status: 'not_ready', skipped: true }
  }

  if (!op) {
    // Create the operation BEFORE contacting the provider. The unique
    // business key makes double-creation impossible across concurrent
    // workers/retries.
    const [created] = await db
      .insert(providerOperations)
      .values({
        provider: order.provider,
        kind: 'provision',
        referenceType: 'order',
        referenceId: order.id,
        businessKey,
        status: 'pending',
        requestMetadata: {
          productId: order.providerProductId,
          location: order.providerLocation,
          operatingSystem: order.operatingSystem,
          hostname: order.hostname,
          clientReference: order.id,
        },
      })
      .onConflictDoNothing()
      .returning()
    op = created ?? (await db.query.providerOperations.findFirst({ where: (t) => eq(t.businessKey, businessKey) }))
  }
  if (!op) throw new Error('failed to create provider operation')

  // Atomic compare-and-set claim: only ONE worker per attempt may transition
  // pending/failed -> running. Losers skip. This is what prevents two worker
  // retries from ever placing two provider orders.
  const claimed = await db
    .update(providerOperations)
    .set({ status: 'running', attemptCount: op.attemptCount + 1, updatedAt: new Date() })
    .where(and(eq(providerOperations.id, op.id), eq(providerOperations.attemptCount, op.attemptCount),
      isNull(providerOperations.completedAt), inArray(providerOperations.status, ['pending', 'failed'])))
    .returning({ id: providerOperations.id })
  if (!claimed[0]) {
    return { status: 'in_progress_or_done', skipped: true }
  }

  if (order.status === 'paid') {
    await transitionOrder(db, order.id, 'queued', { actorId: null, reason: 'provisioning started' })
  }
  await transitionOrder(db, order.id, 'provisioning', { actorId: null, reason: 'provider operation started' })

  const provider = getProvider(order.provider)
  const billingOption = order.billingOption as ProviderBillingOption | null

  try {
    await writeAudit(db, {
        action: 'provider.order.started',
        targetType: 'order',
        targetId: order.id,
        metadata: { provider: provider.id, businessKey },
      })

    // CONTACT THE PROVIDER. One attempt — retries happen at the job level and
    // are guarded by the operation status above.
    const result = await provider.createServer({
      productId: order.providerProductId,
      location: order.providerLocation,
      operatingSystem: order.operatingSystem,
      billingOption: billingOption ?? { billingCycle: 'monthly', label: 'Monthly', contractTerm: 0, periodMonths: 1, amountCents: 0 },
      hostname: order.hostname,
      clientReference: order.id,
    })

    // --- provider accepted the order ---------------------------------------
    const meta = (result.metadata ?? {}) as Record<string, unknown>
    const correlationId = asString(meta.providerCorrelationId)
    const requestId = asString(meta.requestId)
    if (!result.providerServerId) {
      throw new ProviderUnknownError('Provider accepted the order but has not returned a server id', {
        providerOrderId: result.providerOrderId, providerCorrelationId: correlationId, requestId,
      })
    }
    const offer = await findOfferByProductAndLocation(db, order.provider, order.providerProductId, order.providerLocation)

    const server = await createServerRecord(db, {
      userId: order.userId,
      orderId: order.id,
      provider: order.provider,
      providerOrderId: result.providerOrderId,
      providerServerId: result.providerServerId,
      providerProductId: order.providerProductId,
      providerLocation: order.providerLocation,
      hostname: order.hostname,
      operatingSystem: order.operatingSystem,
      vcpu: offer?.vcpu ?? 0,
      memoryMb: offer?.memoryMb ?? 0,
      diskGb: offer?.diskGb ?? 0,
      trafficLimitGb: offer?.trafficGb ?? null,
    })
    if (order.provider === 'hetzner' && result.initialPassword) {
      const item = await db.query.orderItems.findFirst({ where: t => and(eq(t.orderId, order.id), eq(t.kind, 'vps')), columns: { metadata: true } })
      const sessionId = (item?.metadata as { provisioningSessionId?: string } | null)?.provisioningSessionId
      if (sessionId) await sealServerSecret(db, server, op, result.initialPassword, sessionId)
    }

    // Best-effort: fetch the resulting server to fill IPs.
    let view
    if (result.providerServerId) {
      try {
        view = await provider.getServer(result.providerServerId)
      } catch {
        view = undefined
      }
    }
    const ready = view?.state === 'active'
    if (view && ready) await finishServerActivation(db, server.id, view)
    else await queues.addServerSync(server.id, 15_000)
    await db
      .update(providerOperations)
      .set({
        status: 'succeeded',
        responseMetadata: { providerOrderId: result.providerOrderId, providerServerId: result.providerServerId, providerCorrelationId: correlationId, requestId },
        providerCorrelationId: correlationId,
        providerRequestId: requestId,
        completedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(providerOperations.id, op.id))

    await writeAudit(db, {
      actorId: order.userId,
      action: 'provider.order.completed',
      targetType: 'order',
      targetId: order.id,
      metadata: { providerServerId: result.providerServerId, providerOrderId: result.providerOrderId },
    })
    return { status: ready ? 'provisioned' : 'provisioning' }
  } catch (err) {
    if (err instanceof ProviderUnknownError) {
      // A dispatched request may have been accepted. Never re-order or auto-refund.
      const details = (err as AppError).details as Record<string, unknown> | undefined
      const correlationId = asString(details?.providerCorrelationId) ?? asString(details?.simulatedProviderCorrelationId)
      const requestId = asString(details?.requestId)
      await db
        .update(providerOperations)
        .set({
          status: 'unknown',
          lastError: err.message,
          providerCorrelationId: correlationId,
          providerRequestId: requestId,
          responseMetadata: { ...((op.responseMetadata ?? {}) as object), providerOrderId: asString(details?.providerOrderId), providerCorrelationId: correlationId, requestId, outcome: 'unknown' },
          updatedAt: new Date(),
        })
        .where(eq(providerOperations.id, op.id))
      await transitionOrder(db, order.id, 'requires_review', {
        actorId: null,
        reason: 'provider result unknown — reconciliation scheduled',
        metadata: { providerError: err.message, providerCorrelationId: correlationId },
      })
      await queues.addReconcile(op.id)
      return { status: 'unknown_scheduled_reconciliation' }
    }

    if (err instanceof ProviderRetryableError) {
      const attempts = op.attemptCount + 1
      await db
        .update(providerOperations)
        .set({ status: 'failed', lastError: err.message, updatedAt: new Date() })
        .where(eq(providerOperations.id, op.id))
      if (attempts >= MAX_PROVISION_ATTEMPTS) {
        await failServerOrder(ctx, order.id, err.message)
      }
      // Re-throw so BullMQ retries with backoff (unless attempts exhausted —
      // in that case the handler returns the permanent failure on the next
      // run because the op has no attempts left).
      if (attempts < MAX_PROVISION_ATTEMPTS) throw err
      return { status: 'retries_exhausted' }
    }

    if (err instanceof ProviderPermanentError) {
      const details = (err as AppError).details as Record<string, unknown> | undefined
      const providerCode = ['resource_unavailable', 'resource_limit_exceeded', 'invalid_input', 'unauthorized', 'forbidden'].includes(String(details?.providerCode)) ? String(details!.providerCode) : undefined
      recordEvent('provision.rejected', 'warn', 'provisioning', { orderId: order.id, operationId: op.id, integration: order.provider,
        code: providerCode ?? 'provider_rejected',
        httpStatus: typeof details?.httpStatus === 'number' ? details.httpStatus : undefined })
      const correlationId = asString(details?.providerCorrelationId)
      const requestId = asString(details?.requestId)
      await db
        .update(providerOperations)
        .set({
          status: 'failed',
          lastError: err.message,
          completedAt: new Date(),
          updatedAt: new Date(),
          providerCorrelationId: correlationId,
          providerRequestId: requestId,
          // Terminal: a permanent rejection must never be retried, even though
          // attemptCount is below the retry cap.
          responseMetadata: { ...((op.responseMetadata ?? {}) as object), permanent: true, providerCorrelationId: correlationId, requestId, outcome: 'definitive_rejection',
            definitiveRejection: details?.definitiveRejection === true,
            ...(typeof details?.httpStatus === 'number' ? { httpStatus: details.httpStatus } : {}),
            ...(providerCode ? { providerCode } : {}) },
        })
        .where(eq(providerOperations.id, op.id))
      await failServerOrder(ctx, order.id, err.message)
      if (details?.definitiveRejection === true) await settleRejectedProvision(db, op.id)
      return { status: 'permanent_failure' }
    }

    // Unexpected error — the op may have been dispatched. Conservative:
    // mark UNKNOWN + reconcile, never blind-retry a possibly-dispached POST.
    await db
      .update(providerOperations)
      .set({ status: 'unknown', lastError: (err as Error).message, updatedAt: new Date() })
      .where(eq(providerOperations.id, op.id))
    await queues.addReconcile(op.id)
    throw err
  }
}

function asString(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined
}

async function failServerOrder(ctx: HandlerContext, orderId: string, error: string) {
  const { db } = ctx
  await transitionOrder(db, orderId, 'failed', { actorId: null, reason: error })
  await db.update(orders).set({ error, updatedAt: new Date() }).where(eq(orders.id, orderId))
  await writeAudit(db, { action: 'provider.order.failed', targetType: 'order', targetId: orderId, metadata: { error } })
}

// ---------------------------------------------------------------------------
// Reconciliation — resolve UNKNOWN operations by asking the provider
// ---------------------------------------------------------------------------
//
// SAFETY CONTRACT (see provider.interface.ts): an UNKNOWN order outcome is
// only auto-resolved when the provider returns RecoveryResult.MATCHED, i.e.
// conclusive proof (a provider-issued id captured BEFORE the ambiguity and
// verified to exist at the provider). Hostname/product/location similarity,
// "there is only one candidate", timestamps, prices, billing cycles — none
// of these are proof. They are recorded as operator-facing candidate evidence
// while the operation stays under review. An UNKNOWN operation is NEVER
// re-POSTed automatically and NEVER auto-refunded.
// ---------------------------------------------------------------------------
export async function handleReconcile(ctx: HandlerContext, data: { operationId?: string }): Promise<{ resolved: number; underReview: number }> {
  const { db, queues } = ctx
  const ops = data.operationId
    ? [await db.query.providerOperations.findFirst({ where: (t) => eq(t.id, data.operationId ?? '') })]
    : await db.query.providerOperations.findMany({
        where: (t) => and(inArray(t.status, ['unknown', 'needs_reconciliation']), eq(t.kind, 'provision'), eq(t.referenceType, 'order')),
        orderBy: (t, { asc }) => [asc(t.createdAt)],
        limit: 20,
      })

  let resolved = 0
  let underReview = 0
  for (const op of ops) {
    if (!op || !['unknown', 'needs_reconciliation'].includes(op.status) || op.kind !== 'provision' || op.referenceType !== 'order') continue
    const provider = getProvider(op.provider)
    if (!provider.supports('reconcile') || !provider.reconcileOrder) {
      await markUnderReview(db, op.id, 'provider does not support order reconciliation')
      underReview++
      continue
    }

    const responseMeta = (op.responseMetadata ?? {}) as Record<string, unknown>
    const requestMeta = (op.requestMetadata ?? {}) as Record<string, unknown>

    let result: RecoveryResult
    try {
      result = await provider.reconcileOrder({
        knownProviderOrderId: asString(responseMeta.providerOrderId),
        knownProviderServerId: asString(responseMeta.providerServerId),
        requested: {
          productId: asString(requestMeta.productId),
          location: asString(requestMeta.location),
          operatingSystem: asString(requestMeta.operatingSystem),
          hostname: asString(requestMeta.hostname),
          billingOption: requestMeta.billingOption as never,
          clientReference: asString(requestMeta.clientReference),
        },
      })
    } catch (err) {
      await markUnderReview(db, op.id, `provider reconciliation failed: ${(err as Error).message}`)
      underReview++
      continue
    }

    if (result.resolution === 'MATCHED' && result.providerServerId) {
      // Conclusive proof — safe to attach.
      if (await completeOrderFromRecovery(db, op, result)) resolved++
      continue
    }

    if (result.resolution === 'NO_MATCH') {
      // The provider can prove (via an exact id lookup) the resource does not
      // exist. Stay under review: an operator decides between rejection and
      // refund — never an automatic refund.
      await markUnderReview(db, op.id, result.reason ?? 'provider reports no match')
      underReview++
      continue
    }

    // AMBIGUOUS / UNSUPPORTED: record candidate evidence, keep under review.
    await markUnderReview(db, op.id, result.reason ?? 'provider could not prove ownership', result.candidates)
    underReview++
  }
  void queues
  return { resolved, underReview }
}

/**
 * Manual operator resolution of an UNKNOWN operation (admin routes).
 * - mark-match: the operator explicitly confirms the external provider
 *   server id; the order completes deterministically (same path as a
 *   conclusive MATCHED recovery).
 * - mark-rejected: the operator confirms no server was created; the order
 *   fails. Wallet funds are NOT touched automatically — refund is a
 *   separate explicit financial action.
 */
export async function resolveOperationByAdmin(
  db: DbClient,
  operationId: string,
  input: { actorId: string; action: 'mark-match' | 'mark-rejected'; providerServerId?: string; note?: string },
): Promise<void> {
  const op = await db.query.providerOperations.findFirst({ where: (t) => eq(t.id, operationId) })
  if (!op) throw new AppError(404, 'not_found', 'عملیات سرویس‌دهنده یافت نشد')
  if (op.kind !== 'provision' || op.referenceType !== 'order') throw new AppError(409, 'conflict', 'این مسیر فقط برای بررسی عملیات ساخت سرور است')
  if (op.status !== 'unknown' && op.status !== 'needs_reconciliation') {
    throw new AppError(409, 'conflict', `فقط عملیات‌های UNKNOWN قابل تعیین تکلیف دستی هستند (وضعیت فعلی: ${op.status})`)
  }

  if (input.action === 'mark-match') {
    if (!input.providerServerId) {
      throw new AppError(422, 'validation_error', 'برای تأیید تطابق، شناسه سرور سرویس‌دهنده (providerServerId) الزامی است')
    }
    // Operator-confirmed id — treat as conclusive proof.
    const attached = await completeOrderFromRecovery(db, op, {
      resolution: 'MATCHED',
      providerServerId: input.providerServerId,
      reason: `confirmed manually by operator (${input.actorId})`,
    })
    if (!attached) throw new AppError(409, 'conflict', 'وضعیت عملیات یا سفارش تغییر کرده است')
    await writeAudit(db, {
      actorId: input.actorId,
      action: 'admin.provider_operation.mark_match',
      targetType: 'provider_operation',
      targetId: op.id,
      metadata: { providerServerId: input.providerServerId, note: input.note ?? null, businessKey: op.businessKey },
    })
    return
  }

  await db.transaction(async tx => {
    const [order] = await tx.select().from(orders).where(eq(orders.id, op.referenceId)).for('update')
    const [current] = await tx.select().from(providerOperations).where(eq(providerOperations.id, op.id)).for('update')
    if (order?.status !== 'requires_review' || !current || !['unknown', 'needs_reconciliation'].includes(current.status)
      || await tx.query.servers.findFirst({ where: t => eq(t.orderId, order.id) })) {
      throw new AppError(409, 'conflict', 'وضعیت عملیات یا سفارش تغییر کرده است')
    }
    const now = new Date()
    await tx.update(providerOperations).set({
      status: 'failed', lastError: input.note ?? 'rejected manually by operator', completedAt: now, updatedAt: now,
      responseMetadata: { ...((current.responseMetadata ?? {}) as object), permanent: true, rejectedByOperator: true, note: input.note ?? null },
    }).where(eq(providerOperations.id, op.id))
    await transitionOrder(tx, order.id, 'failed', {
      actorId: input.actorId,
      reason: 'operator confirmed no provider server was created',
    })
    await tx.update(orders).set({ error: input.note ?? 'operator rejected the operation' }).where(eq(orders.id, order.id))
    await writeAudit(tx, {
      actorId: input.actorId, action: 'admin.provider_operation.mark_rejected', targetType: 'provider_operation', targetId: op.id,
      metadata: { note: input.note ?? null, businessKey: op.businessKey },
    })
  })
}

/** Keep the operation under review with evidence + audit; order stays requires_review. */
async function markUnderReview(db: DbClient, opId: string, reason: string, candidates?: RecoveryResult['candidates']) {
  const op = await db.query.providerOperations.findFirst({ where: (t) => eq(t.id, opId) })
  if (!op) return
  const responseMeta = (op.responseMetadata ?? {}) as Record<string, unknown>
  const next: Record<string, unknown> = {
    status: 'unknown',
    lastError: reason,
    responseMetadata: {
      ...responseMeta,
      recovery: {
        lastAttemptAt: new Date().toISOString(),
        reason,
        // Operator-facing evidence ONLY — never used for automatic attachment.
        candidateProviderServerIds: candidates?.map((c) => c.providerServerId).filter(Boolean) ?? [],
        candidateHostnames: candidates?.map((c) => c.hostname).filter(Boolean) ?? [],
        candidateCreatedAt: candidates?.map((c) => c.createdAt).filter(Boolean) ?? [],
        automaticAttachmentRefused: true,
      },
    },
    updatedAt: new Date(),
  }
  const [updated] = await db.update(providerOperations).set(next)
    .where(and(eq(providerOperations.id, opId), inArray(providerOperations.status, ['unknown', 'needs_reconciliation']))).returning({ id: providerOperations.id })
  if (!updated) return
  await writeAudit(db, {
    action: 'provider.order.needs_manual_review',
    targetType: 'provider_operation',
    targetId: opId,
    metadata: { businessKey: op.businessKey, provider: op.provider, reason, candidateCount: candidates?.length ?? 0 },
  })
}

/** Complete the order from a conclusively MATCHED recovery result. */
export async function completeOrderFromRecovery(db: DbClient, op: typeof providerOperations.$inferSelect, result: RecoveryResult) {
  const serverId = result.providerServerId
  if (op.kind !== 'provision' || op.referenceType !== 'order' || result.resolution !== 'MATCHED' || !serverId) return false
  const recoveredServer = await db.transaction(async tx => {
    const [order] = await tx.select().from(orders).where(eq(orders.id, op.referenceId)).for('update')
    const [current] = await tx.select().from(providerOperations).where(eq(providerOperations.id, op.id)).for('update')
    if (order?.status !== 'requires_review' || !current || !['unknown', 'needs_reconciliation'].includes(current.status)) return null
    const existing = await tx.query.servers.findFirst({ where: t => eq(t.orderId, order.id) })
    if (existing && existing.providerServerId !== serverId) return null
    const offer = await findOfferByProductAndLocation(tx, order.provider, order.providerProductId, order.providerLocation)
    const metadata = (current.responseMetadata ?? {}) as Record<string, unknown>
    const server = existing ?? await createServerRecord(tx, {
      userId: order.userId,
      orderId: order.id,
      provider: op.provider,
      providerOrderId: result.providerOrderId ?? asString(metadata.providerOrderId),
      providerServerId: serverId,
      providerProductId: order.providerProductId,
      providerLocation: order.providerLocation,
      hostname: order.hostname,
      operatingSystem: order.operatingSystem,
      vcpu: offer?.vcpu ?? 0,
      memoryMb: offer?.memoryMb ?? 0,
      diskGb: offer?.diskGb ?? 0,
      trafficLimitGb: offer?.trafficGb ?? null,
    })
    await transitionOrder(tx, order.id, 'provisioning', { reason: 'provider server was conclusively matched' })
    const now = new Date()
    await tx
      .update(providerOperations)
      .set({ status: 'succeeded', lastError: null, responseMetadata: { ...metadata, reconciled: true, outcome: 'matched', providerServerId: serverId, providerOrderId: result.providerOrderId ?? asString(metadata.providerOrderId) }, completedAt: now, updatedAt: now })
      .where(eq(providerOperations.id, op.id))
    await writeAudit(tx, {
      action: 'provider.order.completed', targetType: 'order', targetId: order.id,
      metadata: { providerServerId: serverId, via: 'reconciliation' },
    })
    return server
  })
  if (!recoveredServer) return false
  const view = await getProvider(op.provider).getServer(serverId).catch(() => undefined)
  if (view?.state === 'active') await finishServerActivation(db, recoveredServer.id, view)
  return true
}

// ---------------------------------------------------------------------------
// Server sync + actions
// ---------------------------------------------------------------------------
export async function handleServerSync(ctx: HandlerContext, data: { serverId?: string; smsCreditDelivery?: boolean }) {
  const { db, queues } = ctx
  if (data.smsCreditDelivery) {
    await dispatchSmsCreditEmails(db)
    return { status: 'sms-credit-delivery' }
  }
  if (!data.serverId) {
    const delivery = await Promise.allSettled([
      sweepSmsEvents(db).then(() => dispatchSms(db)),
      dispatchTicketReplyEmails(db),
      dispatchTicketCreatedEmails(db),
      dispatchServerActivationEmails(db),
      monitorSmsCredit(db).then(() => dispatchSmsCreditEmails(db)),
      dispatchBillingEmails(db),
    ])
    for (const [index, result] of delivery.entries()) {
      if (result.status === 'rejected') deliveryLogger.error({ channel: ['sms', 'ticket-email', 'admin-ticket-email', 'activation-email', 'sms-credit-email', 'billing-email'][index] }, 'notification dispatch failed')
    }
    await purgeExpiredServerSecrets(db)
    const pending = await db.query.servers.findMany({ where: (t) => inArray(t.status, ['provisioning', 'active', 'suspended']) })
    for (const server of pending) await queues.addServerSync(server.id)
    return { status: 'queued' }
  }
  const server = await db.query.servers.findFirst({ where: (t) => eq(t.id, data.serverId!) })
  if (!server?.providerServerId) return { status: 'skipped' }
  try {
    if (server.provider === 'hetzner') {
      const blocking = await findBlockingManagementOperation(db, server.id)
      if (blocking?.action === replacePrimaryIpv4) {
        await advancePrimaryIpv4(db, server, blocking)
        return { status: 'tracking_primary_ipv4' }
      }
      await reconcileCustomerOperations(db, server)
      const current = await db.query.servers.findFirst({ where: t => eq(t.id, server.id) })
      if (current?.terminatedAt) return { status: 'terminated' }
    }
    const view = await getProvider(server.provider).getServer(server.providerServerId)
    if (view.state === 'active' && !server.subscriptionId) await finishServerActivation(db, server.id, view)
    if (server.provider === 'hetzner') {
      await updateServerFromView(db, server.id, view, server)
      if (server.billingPowerBlocked && view.state === 'active') {
        const blocking = await findBlockingManagementOperation(db, server.id)
        if (blocking?.action === 'reset_password') await reconcileBlockingPasswordReset(db, server, blocking)
      }
    } else await syncLegacyPowerState(db, server, view)
    return { status: 'synced' }
  } finally {
    await notifyDelayedOperations(db, server)
  }
}

/** Start the purchased period only after the provider proves the server is running. */
async function finishServerActivation(db: DbClient, serverId: string, view: ProviderServerView) {
  await db.transaction(async (tx) => {
    const [server] = await tx.select().from(servers).where(eq(servers.id, serverId)).for('update').limit(1)
    if (!server || server.subscriptionId || server.providerServerId !== view.providerServerId || view.state !== 'active') return
    const order = await tx.query.orders.findFirst({ where: (t) => eq(t.id, server.orderId) })
    if (!order || (order.status !== 'provisioning' && order.status !== 'requires_review')) return
    const activatedAt = await activateServer(tx, server.id, view)
    const sub = await createSubscription(tx, {
      userId: order.userId, serverId: server.id, orderId: order.id,
      priceRial: order.totalRial, billingInterval: order.billingInterval,
    })
    await tx.update(servers).set({ subscriptionId: sub.id }).where(eq(servers.id, server.id))
    await enqueueSms(tx, 'serverActivated', order.userId, `server:${server.id}:activated`, { serviceName: order.hostname, serverIp: view.ipv4 || view.ipv6 || 'در پنل' })
    const initialInvoice = await tx.query.invoices.findFirst({ where: t => eq(t.orderId, order.id) })
    if (initialInvoice) await tx.update(invoices).set({ snapshot: { ...(initialInvoice.snapshot as Record<string, unknown>), periodStart: sub.currentPeriodStart.toISOString(), periodEnd: sub.currentPeriodEnd.toISOString() } }).where(eq(invoices.id, initialInvoice.id))
    await tx.update(orders).set({ status: 'active', updatedAt: new Date() }).where(eq(orders.id, order.id))
    if (server.provider === 'hetzner') {
      const quote = order.quoteId ? await tx.query.quotes.findFirst({ where: t => and(eq(t.id, order.quoteId!), eq(t.userId, server.userId)),
        columns: { pricingSnapshot: true } }) : undefined
      const rawAllowance = view.metadata?.includedTrafficBytes
      const allowance = quotedHetznerTraffic(quote?.pricingSnapshot) ?? (isTrafficByteCount(rawAllowance) ? rawAllowance : null)
      await enqueueServerActivationEmail(tx, server, order, view, activatedAt, allowance, await startInitialPasswordWindow(tx, server, activatedAt))
    }
    await tx.insert(orderEvents).values({ orderId: order.id, fromStatus: order.status, toStatus: 'active', reason: 'provider server is running' })
    await publishNotification(tx, { userId: order.userId, eventKey: `order:${order.id}:active`,
      title: 'سرور شما آماده است', body: `سرور «${order.hostname}» با موفقیت ساخته شد.`, type: 'success',
      href: server.provider === 'hetzner' ? `/servers/${server.id}?tab=access` : '/servers' })
  })
}

export async function handleServerAction(
  ctx: HandlerContext,
  data: { operationId: string; serverId: string; action: ManagementAction },
  finalAttempt = false,
) {
  const { db, queues } = ctx
  const op = await db.query.providerOperations.findFirst({ where: (t) => eq(t.id, data.operationId) })
  if (!op || !['server_action', 'server_management'].includes(op.kind) || op.referenceId !== data.serverId || op.action !== data.action) return { status: 'operation_not_found' }
  if (op.status === 'succeeded' || op.completedAt) return { status: 'already_done' }
  const server = await db.query.servers.findFirst({ where: (t) => eq(t.id, data.serverId) })
  if (!server?.providerServerId) return { status: 'server_not_ready' }
  if (server.provider === 'hetzner') {
    if (isOrphanedPowerOperation(op)) return { status: 'awaiting_provider_evidence' }
    await handleCustomerOperation(db, op.id)
    await queues.addServerSync(server.id, 5000)
    return { status: 'tracking_provider_action' }
  }
  if (op.status === 'running' || op.status === 'unknown') return { status: 'in_progress' }
  const latest = await db.query.providerOperations.findFirst({
    where: (t) => and(eq(t.kind, 'server_action'), eq(t.referenceId, server.id)),
    orderBy: (t, { desc }) => [desc(t.createdAt)],
  })
  if (latest?.id !== op.id) {
    await recordOperationFailure(db, server, op, 'superseded by a newer power request', 'failed', ['pending', 'failed'])
    return { status: 'superseded' }
  }
  const [claimed] = await db.update(providerOperations).set({ status: 'running', attemptCount: op.attemptCount + 1, updatedAt: new Date() })
    .where(and(eq(providerOperations.id, op.id), inArray(providerOperations.status, ['pending', 'failed']))).returning({ id: providerOperations.id })
  if (!claimed) return { status: 'in_progress' }
  let providerCompleted = false
  try {
    if (data.action === 'power_on' || data.action === 'reboot') await assertPowerOnFunding(db, server)
    const provider = getProvider(server.provider)
    const result = data.action === 'power_on' ? await provider.powerOn(server.providerServerId)
      : data.action === 'power_off' ? await provider.powerOff(server.providerServerId) : await provider.reboot(server.providerServerId)
    if (!result.ok) throw new ProviderPermanentError('Provider rejected the power operation')
    providerCompleted = result.completed === true
  } catch (err) {
    const blocked = err instanceof AppError && err.code === 'insufficient_funds'
    const unknown = err instanceof ProviderUnknownError
    if (unknown || blocked || err instanceof ProviderPermanentError || finalAttempt) {
      await recordOperationFailure(db, server, op, (err as Error).message, unknown ? 'unknown' : 'failed', ['running'])
    } else {
      await db.update(providerOperations).set({ status: 'pending', lastError: (err as Error).message,
        updatedAt: new Date() }).where(eq(providerOperations.id, op.id))
    }
    if (unknown) { await queues.addServerSync(server.id); return { status: 'unknown' } }
    if (blocked) return { status: 'insufficient_funds' }
    throw err
  }
  // A successful command is not proof that an asynchronous provider has stopped/started the VM.
  await db.update(providerOperations).set({ responseMetadata: { accepted: true, providerCompleted }, updatedAt: new Date() }).where(eq(providerOperations.id, op.id))
  if (data.action === 'power_on') {
    await db.update(servers).set({ billingPowerBlocked: false, billingPowerBlockedAt: null }).where(eq(servers.id, server.id))
  }
  await queues.addServerSync(server.id, 5000)
  const view = await getProvider(server.provider).getServer(server.providerServerId)
  const completed = await syncLegacyPowerState(db, server, view)
  return { status: completed.includes(op.id) ? 'done' : 'awaiting_provider' }
}

async function syncLegacyPowerState(db: DbClient, server: typeof servers.$inferSelect, view: ProviderServerView) {
  return db.transaction(async tx => {
    await updateServerFromView(tx, server.id, view)
    const accepted = and(eq(providerOperations.kind, 'server_action'), eq(providerOperations.referenceId, server.id),
      inArray(providerOperations.status, ['running', 'unknown']), sql`${providerOperations.responseMetadata}->>'accepted' = 'true'`)
    if (view.state === 'provisioning' && view.metadata?.rebooting === true) {
      await tx.update(providerOperations).set({ responseMetadata: sql`${providerOperations.responseMetadata} || '{"observedReboot":true}'::jsonb` })
        .where(and(accepted, eq(providerOperations.action, 'reboot')))
    }
    if (view.state !== 'active' && view.state !== 'suspended') return []
    const now = new Date()
    const target = view.state === 'suspended' ? eq(providerOperations.action, 'power_off') : sql`(${providerOperations.action} = 'power_on' or
      (${providerOperations.action} = 'reboot' and (${providerOperations.responseMetadata}->>'providerCompleted' = 'true'
        or ${providerOperations.responseMetadata}->>'observedReboot' = 'true')))`
    const completed = await tx.update(providerOperations).set({ status: 'succeeded', lastError: null, completedAt: now, updatedAt: now }).where(and(
      accepted, target,
    )).returning({ id: providerOperations.id, action: providerOperations.action, requestMetadata: providerOperations.requestMetadata })
    for (const op of completed) await notifyServerOperation(tx, server, op, 'succeeded')
    return completed.map(op => op.id)
  })
}

// ---------------------------------------------------------------------------
// Billing: renew only at the purchased hourly/daily/monthly boundary.
// ---------------------------------------------------------------------------
export async function handleRenewalSweep(ctx: HandlerContext): Promise<{ renewed: number; failed: number; pricingBlocked: number; suspended: number; shutdownRequested: number }> {
  const { db, queues } = ctx
  // Freeze the fallback once per sweep. Open invoices keep their saved rate.
  const asOf = new Date()
  const latest = await latestApprovedEuro(db, asOf)
  const fxAgeMs = latest ? asOf.getTime() - latest.createdAt.getTime() : undefined
  if (getConfig().PROVIDERS.hetzner.enabled) await monitorEuroRenewals(db, fxAgeMs)
  const needsUsdt = await db.query.quotes.findFirst({ where: t => inArray(t.providerCurrency, ['USD', 'USDT']), columns: { id: true } })
  if (needsUsdt) {
    try { await getActiveFxRate(db, 'USDT') } catch (error) {
      if (!(error instanceof AppError) || error.code !== 'usdt_rate_unavailable') throw error
      recordEvent('billing.fx_refresh_failed', 'warn', 'billing', { code: error.code })
    }
  }
  const shutdowns = await protectHourlyServers(ctx)
  const subs = await findSubscriptionsDueForRenewal(db, 0)
  let renewed = 0
  let failed = 0
  let pricingBlocked = 0

  for (const sub of subs) {
    const trafficServer = sub.billingInterval === 'HOURLY' && sub.autoRenew && sub.serverId
      ? await db.query.servers.findFirst({ where: t => eq(t.id, sub.serverId!) }) : undefined
    const trafficObserved = await observeHetznerTraffic(db, trafficServer, asOf)
    const outcome = await db.transaction(async (tx) => {
      await tx.select({ id: users.id }).from(users).where(eq(users.id, sub.userId)).for('no key update')
      const [current] = await tx.select().from(subscriptions).where(eq(subscriptions.id, sub.id)).for('update').limit(1)
      if (!current || current.nextInvoiceAt > asOf || current.currentPeriodEnd > asOf) return 'skipped'
      if (current.status !== 'active' && current.status !== 'grace') return 'skipped'
      if (current.serverId) {
        const server = await tx.query.servers.findFirst({ where: t => eq(t.id, current.serverId!) })
        if (!server || server.terminatedAt || server.status === 'terminated' || (server.terminationState && server.terminationState !== 'delete_failed')) return 'skipped'
      }
      if (current.billingInterval === 'HOURLY' && current.serverId) {
        const server = await tx.query.servers.findFirst({ where: (t) => eq(t.id, current.serverId!) })
        if (!server || server.status !== 'active' || server.billingPowerBlocked) return 'skipped'
      }
      const order = current.orderId ? await tx.query.orders.findFirst({ where: (t) => eq(t.id, current.orderId!) }) : null
      const hourly = current.billingInterval === 'HOURLY'
      const recoverable = hourly && !!current.serverId && order?.provider === 'hetzner'
      const alert = (code: string, age?: number) => observeRenewalAlert(tx, { code, fxAgeMs: age,
        subscriptionId: current.id, serverId: current.serverId, dueAt: current.currentPeriodEnd.toISOString() })
      // An unpaid period reuses its existing invoice on every sweep.
      let invoice = await tx.query.invoices.findFirst({
        where: (t) => and(eq(t.subscriptionId, current.id), eq(t.status, 'open')),
        orderBy: (t, { asc }) => [asc(t.createdAt)],
      })
      if (hourly) {
        const paid = await tx.query.invoices.findFirst({
          where: (t, { or }) => and(eq(t.subscriptionId, current.id), eq(t.status, 'paid'),
            or(eq(t.dueAt, current.currentPeriodEnd), sql`${t.snapshot}->>'periodStart' = ${current.currentPeriodEnd.toISOString()}`)),
          columns: { id: true },
        })
        if (paid || invoice && invoice.dueAt?.getTime() !== current.currentPeriodEnd.getTime()) {
          await alert('renewal_period_mismatch')
          return 'pricing_blocked'
        }
      }
      if (!invoice) {
        let pricingSnapshot: Awaited<ReturnType<typeof renewalPrice>> | { totalRial: number; grandfathered: true }
        try {
          pricingSnapshot = current.billingInterval === 'HOURLY' || current.billingInterval === 'MONTHLY'
            ? await renewalPrice(tx, current.orderId!, current.billingInterval, current.currentPeriodEnd, recoverable ? { asOf, latest } : undefined)
            : { totalRial: current.priceRial, grandfathered: true }
        } catch (error) {
          if (!isRenewalPriceBlocked(error)) throw error
          if (hourly) {
            await alert(error.code, error.code === 'renewal_fx_unavailable' ? fxAgeMs : undefined)
            return 'pricing_blocked'
          }
          // Keep this period at its original boundary for reconciliation. The
          // subscription lock deduplicates the audit across retries/workers.
          const dueAt = current.currentPeriodEnd.toISOString()
          const existing = await tx.query.auditLogs.findFirst({
            where: t => and(eq(t.action, 'subscription.renewal_blocked'), eq(t.targetId, current.id),
              sql`${t.metadata}->>'dueAt' = ${dueAt}`, sql`${t.metadata}->>'code' = ${error.code}`),
            columns: { id: true },
          })
          if (!existing) await writeAudit(tx, { action: 'subscription.renewal_blocked', targetType: 'subscription', targetId: current.id,
            metadata: { subscriptionId: current.id, dueAt, code: error.code } })
          return 'pricing_blocked'
        }
        if ('fxFallback' in pricingSnapshot && pricingSnapshot.fxFallback) await alert('renewal_fx_fallback', pricingSnapshot.fxAgeMs)
        const renewalAmount = pricingSnapshot.totalRial
        const invoiceNumber = await generateNumber(tx, 'INV', invoices, invoices.invoiceNumber)
        const [created] = await tx.insert(invoices).values({
          invoiceNumber,
          userId: current.userId,
          orderId: current.orderId,
          subscriptionId: current.id,
          status: 'open',
          subtotalRial: 'subtotalRial' in pricingSnapshot ? pricingSnapshot.subtotalRial : renewalAmount,
          taxRial: 'taxRial' in pricingSnapshot ? pricingSnapshot.taxRial : 0,
          discountRial: 0,
          totalRial: renewalAmount,
          description: `تمدید اشتراک ${order?.hostname ?? 'سرور'} — ${current.billingInterval}`,
          snapshot: { ...pricingSnapshot, billingInterval: current.billingInterval, periodStart: current.currentPeriodEnd.toISOString(), periodEnd: addInterval(current.currentPeriodEnd, current.billingInterval).toISOString() },
          issuedAt: new Date(),
          dueAt: current.currentPeriodEnd,
        }).returning()
        if (!created) throw new Error('failed to create renewal invoice')
        invoice = created
        await enqueueSms(tx, 'invoiceIssued', current.userId, `invoice:${invoice.id}:issued`, { invoiceNumber, amount: smsToman(invoice.totalRial) })
        await tx.insert(invoiceItems).values({
          invoiceId: invoice.id,
          description: `تمدید ${current.billingInterval} — ${order?.hostname ?? 'سرور'}`,
          quantity: 1,
          unitAmountRial: renewalAmount,
          totalRial: renewalAmount,
          referenceType: 'subscription',
          referenceId: current.id,
        })
        if (!current.autoRenew) {
          await publishNotification(tx, {
            userId: current.userId,
            eventKey: `invoice:${invoice.id}:issued`, href: '/invoices',
            title: 'فاکتور تمدید صادر شد',
            body: `فاکتور ${invoice.invoiceNumber} به مبلغ ${Math.ceil(current.priceRial / 10).toLocaleString('fa-IR')} تومان صادر شد.`,
            type: 'info',
          })
        }
      }
      if (!current.autoRenew) return 'skipped'
      const hourlyServer = trafficObserved && hourly && current.serverId === trafficServer?.id
        ? (await tx.select().from(servers).where(eq(servers.id, current.serverId!)).for('update'))[0] : undefined
      const traffic = hourlyServer && hourlyServer.providerServerId === trafficServer?.providerServerId
        && !hourlyServer.terminatedAt && hourlyServer.status === 'active' && !hourlyServer.billingPowerBlocked
        && [null, 'delete_failed'].includes(hourlyServer.terminationState)
        ? await tx.transaction(async child => {
          const charges = await trafficCharges(child, hourlyServer, { asOf, latest })
          if (!Number.isSafeInteger(charges.reduce((total, charge) => total + charge.price.totalRial, invoice.totalRial))) {
            recordEvent('billing.hetzner_traffic_pricing_failed', 'warn', 'billing', { serverId: hourlyServer.id, code: 'traffic_price_overflow' })
            return []
          }
          return charges
        }).catch(() => {
          recordEvent('billing.hetzner_traffic_pricing_failed', 'warn', 'billing', { serverId: hourlyServer.id, code: 'traffic_pricing_failed' })
          return []
        }) : []
      const fxReceipt = invoice.snapshot as Record<string, unknown> | null
      const fallbackMetadata = fxReceipt?.fxFallback === true ? Object.fromEntries(
        ['fxFallback', 'fxRateId', 'fxRate', 'fxAt', 'fxSource', 'fxSelectedAt', 'fxAgeMs', 'fxSelectionPolicy', 'fxFallbackReason', 'periodStart']
          .map(key => [key, fxReceipt[key]]),
      ) : undefined
      const [attempt] = await tx.insert(renewalAttempts).values({
        subscriptionId: current.id,
        invoiceId: invoice.id,
        status: 'pending',
        amountRial: traffic.reduce((total, charge) => total + charge.price.totalRial, invoice.totalRial),
      }).returning()
      if (!attempt) throw new Error('failed to create renewal attempt')
      try {
        const wallet = await getWallet(tx, current.userId, order?.walletId ?? undefined)
        await tx.transaction(async settlement => {
          await applyWalletTransaction(settlement, current.userId, wallet.id, {
            amountRial: invoice.totalRial,
            type: 'renewal',
            referenceType: 'subscription',
            referenceId: current.id,
            idempotencyKey: `renewal:${invoice.id}`,
            metadata: fallbackMetadata,
            description: `پرداخت خودکار تمدید ${invoice.invoiceNumber}`,
          })
          if (traffic.length) {
            const extra = await settleTrafficCharges(settlement, current.userId, wallet.id, invoice.id, traffic)
            await settlement.update(invoices).set({ totalRial: invoice.totalRial + extra.totalRial, subtotalRial: invoice.subtotalRial + extra.subtotalRial,
              taxRial: invoice.taxRial + extra.taxRial }).where(eq(invoices.id, invoice.id))
          }
        })
      } catch (err) {
        if (!(err instanceof AppError) || err.code !== 'insufficient_funds') throw err
        if (hourlyServer) await warnTrafficFunds(tx, hourlyServer, traffic)
        if (hourly) await alert('renewal_insufficient_funds')
        await tx.update(renewalAttempts).set({ status: 'insufficient_funds', error: (err as Error).message }).where(eq(renewalAttempts.id, attempt.id))
        if (current.status !== 'grace') {
          await enterGracePeriod(tx, current.id)
          await publishNotification(tx, {
            userId: current.userId,
            eventKey: `invoice:${invoice.id}:insufficient-funds`, href: '/wallet',
            title: 'تمدید ناموفق بود',
            body: `موجودی برای پرداخت فاکتور ${invoice.invoiceNumber} کافی نیست.`,
            type: 'warning',
          })
        }
        return 'failed'
      }
      await tx.update(invoices).set({ status: 'paid', paidAt: new Date() }).where(eq(invoices.id, invoice.id))
      await tx.update(renewalAttempts).set({ status: 'succeeded' }).where(eq(renewalAttempts.id, attempt.id))
      await tx.update(subscriptions).set({ priceRial: invoice.totalRial }).where(eq(subscriptions.id, current.id))
      await extendSubscriptionPeriod(tx, current.id, { scheduledHourly: true })
      const renewedSub = await tx.query.subscriptions.findFirst({ where: t => eq(t.id, current.id) })
      await tx.update(invoices).set({ snapshot: { ...(invoice.snapshot as Record<string, unknown>), periodStart: renewedSub!.currentPeriodStart.toISOString(), periodEnd: renewedSub!.currentPeriodEnd.toISOString(),
        ...(traffic.length ? { traffic: traffic.map(charge => charge.evidence) } : {}) } }).where(eq(invoices.id, invoice.id))
      await enqueueSms(tx, 'serviceRenewed', current.userId, `invoice:${invoice.id}:renewed`, { serviceName: order?.hostname ?? 'سرور', endDate: smsDate(renewedSub!.currentPeriodEnd) })
      if (hourly && fxReceipt?.providerCurrency === 'EUR' && !fallbackMetadata && fxAgeMs !== undefined && fxAgeMs < fxMaxAgeMs('EUR') &&
          renewedSub!.nextInvoiceAt > new Date()) await resolveRenewalAlerts(tx, current.id + '.')
      return 'renewed'
    }).catch(async error => {
      if (sub.billingInterval !== 'HOURLY') throw error
      await db.transaction(tx => observeRenewalAlert(tx, { code: 'renewal_transaction_failed', subscriptionId: sub.id,
        serverId: sub.serverId, dueAt: sub.currentPeriodEnd.toISOString() }))
      return 'pricing_blocked'
    })
    if (outcome === 'renewed') renewed++
    if (outcome === 'failed') failed++
    if (outcome === 'pricing_blocked') pricingBlocked++
  }
  for (const id of await protectHourlyServers(ctx)) shutdowns.add(id)
  await sweepStandaloneHetznerTraffic(db, { asOf, latest })

  // Grace expiry: suspend services past their grace period.
  const expired = await findGraceExpiredSubscriptions(db)
  let suspended = 0
  for (const sub of expired) {
    await suspendSubscription(db, sub.id)
    if (sub.serverId) {
      const operation = await createServerActionOperation(db, sub.serverId, 'power_off', { businessKey: `grace-expiry:${sub.id}:${sub.graceUntil?.toISOString()}` })
      await queues.addServerAction({ operationId: operation.id, serverId: sub.serverId, action: 'power_off' })
    }
    await publishNotification(db, {
      userId: sub.userId,
      eventKey: `subscription:${sub.id}:suspended:${sub.graceUntil?.toISOString()}`, href: '/invoices',
      title: 'سرویس به حالت تعلیق درآمد',
      body: 'مهلت پرداخت به پایان رسیده است. برای فعال‌سازی مجدد، فاکتور را پرداخت کنید.',
      type: 'warning',
    })
    suspended++
  }

  return { renewed, failed, pricingBlocked, suspended, shutdownRequested: shutdowns.size }
}

/** Lock order: user -> wallets -> server. Provider calls and queue writes stay outside transactions. */
async function protectHourlyServers(ctx: HandlerContext): Promise<Set<string>> {
  const { db, queues } = ctx
  const owners = await db.selectDistinct({ userId: servers.userId }).from(servers)
    .innerJoin(subscriptions, eq(servers.subscriptionId, subscriptions.id))
    .where(inArray(servers.status, ['active', 'suspended']))
    .union(db.select({ userId: wallets.userId }).from(wallets)
      .where(and(isNull(wallets.mergedInto), isNotNull(wallets.lowBalanceEmailEpisodeId))))
  const shutdowns = new Set<string>()
  for (const owner of owners) {
    const requests = await db.transaction(async (tx) => {
      await tx.select({ id: users.id }).from(users).where(eq(users.id, owner.userId)).for('no key update')
      const fleet = await loadFundingFleet(tx, owner.userId, true)
      const pending: Array<{ operationId: string; serverId: string; action: 'power_off' }> = []
      const now = new Date()
      for (const group of fleet.groups) {
        if (group.balanceRial >= group.runningCostRial) continue
        for (const member of group.members) {
          if (member.server.terminationState && member.server.terminationState !== 'delete_failed') continue
          if (member.server.status !== 'active' || !['active', 'grace', 'suspended'].includes(member.subscription.status)) continue
          const inFlight = fleet.operations.find((operation) => operation.referenceId === member.server.id)
          let blockedAt = member.server.billingPowerBlockedAt ?? now
          await tx.update(servers).set({ billingPowerBlocked: true, billingPowerBlockedAt: blockedAt }).where(eq(servers.id, member.server.id))
          if (now.getTime() - blockedAt.getTime() >= shutdownReviewDelayMs) {
            const blocker = inFlight ?? await tx.query.providerOperations.findFirst({
              where: t => eq(t.businessKey, `low-balance:${member.server.id}:${blockedAt.toISOString()}`),
            })
            await observeRenewalAlert(tx, {
              code: 'hourly_shutdown_unconfirmed', serverId: member.server.id,
              subscriptionId: member.subscription.id, dueAt: member.subscription.currentPeriodEnd.toISOString(),
              shutdown: {
                blockedAt: blockedAt.toISOString(), operationId: blocker?.id, action: blocker?.action,
                status: blocker?.status, startedAt: blocker?.createdAt.toISOString(),
                providerState: member.server.lastSyncedAt ? member.server.status : 'unknown',
                syncedAt: member.server.lastSyncedAt?.toISOString(),
              },
            })
          }
          if (inFlight && (inFlight.action !== 'power_off' || inFlight.status === 'unknown')) {
            if (inFlight.status !== 'pending') continue
            const [cancelled] = await tx.update(providerOperations).set({
              status: 'failed', lastError: 'insufficient funds; superseded by automatic shutdown', completedAt: now, updatedAt: now,
            }).where(and(eq(providerOperations.id, inFlight.id), eq(providerOperations.status, 'pending'))).returning({ id: providerOperations.id })
            if (!cancelled) continue
            await notifyServerOperation(tx, member.server, inFlight, 'failed')
          }
          let operation = await createServerActionOperation(tx, member.server.id, 'power_off', {
            businessKey: `low-balance:${member.server.id}:${blockedAt.toISOString()}`, reason: 'low_balance',
          })
          if (operation.status === 'succeeded') {
            blockedAt = now
            await tx.update(servers).set({ billingPowerBlockedAt: blockedAt }).where(eq(servers.id, member.server.id))
            operation = await createServerActionOperation(tx, member.server.id, 'power_off', {
              businessKey: `low-balance:${member.server.id}:${blockedAt.toISOString()}`, reason: 'low_balance',
            })
          }
          if (operation.status === 'pending' || (operation.status === 'failed' && !operation.completedAt)) {
            pending.push({ operationId: operation.id, serverId: member.server.id, action: 'power_off' })
          }
        }
      }
      await warnLowBalance(tx, owner.userId, fleet, now)
      return pending
    }).catch(error => {
      if (!isRenewalPriceBlocked(error)) throw error
      // A partial wallet forecast cannot safely drive shutdown decisions.
      recordEvent('billing.funding_check_blocked', 'warn', 'billing', { userId: owner.userId, code: error.code })
      return []
    })
    for (const request of requests) {
      await queues.addServerAction(request)
      shutdowns.add(request.operationId)
    }
  }
  return shutdowns
}
