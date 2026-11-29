import { isSuperAdmin } from '../../contracts/account-role.js'
import { changeSuperAdmin, findRoleAccount, listAdminRoles, roleChangeInput } from './super-admin.js'
import { registerSmsAdmin } from '../notifications/admin.js'
import { createReadStream } from 'node:fs'
import type { FastifyPluginAsync } from 'fastify'
import { and, desc, eq, sql } from 'drizzle-orm'
import { z } from 'zod'
import type { AppContext } from '../../app.js'
import { adminAdjustments, settings, users, wallets } from '../../db/schema.js'
import { getConfig } from '../../config.js'
import { requireAdmin, extractToken } from '../../http/auth.js'
import { parse } from '../../http/validate.js'
import { ForbiddenError, NotFoundError, UnauthorizedError } from '../../lib/errors.js'
import { iranTariffsKey, iranTariffSettings, iranTariffsSchema } from '../catalog/home-tariffs.js'
import { isSiteAuthority } from '../integration/authority.js'
import { writeAudit } from '../audit/service.js'
import { issueAuthorization, consumeAuthorization, systemAdmin } from './security.js'
import { confirmedMargin, getHetznerMargin, marginAction, marginInput, previewHetznerMargin, requireHetznerPricingAdmin, updateHetznerMargin } from '../pricing/hetzner-margin.js'
import { authenticateToken } from '../auth/service.js'
import { safeMetadata } from './events.js'
import { acknowledgeRenewalAlert, listRenewalAlerts } from '../billing/renewal-alerts.js'
import { diagnoseGateway, gatewayStatus, updateGateway } from './gateway.js'
import { adjustmentSchema, approveAdjustment, findFinancialUser, requestAdjustment } from './finance.js'
import { linkRejectedProvisionRefund } from '../provisioning/rejection.js'
import { readMarketFxHealth } from '../pricing/market-fx.js'
import { approveRestore, backupFile, getBackupJob, importBackup, listBackupJobs, removeBackup, requestBackupJob, requestRestore, waitBackupJobs, initializeBackupJobs } from './backups.js'
import { maxPrimaryIpv4FeeRial, primaryIpv4Pricing, setPrimaryIpv4Fee } from '../servers/primary-ip-pricing.js'
import { confirmPrimaryIpv4Rollback } from '../servers/primary-ip-operation.js'
import { requireOutboundAdmin, outboundStatus, profileInput, routeInput, deleteInput, testInput, saveProfile, saveRoute, deleteProfile, testConnection } from '../outbound/settings.js'
import { creationCoverageDays, setCreationCoverageDays } from '../billing/creation-funding.js'
import { maxCreationCoverageDays } from '../../contracts/creation-funding.js'

const idParam = z.object({ id: z.string().uuid() })
const proofSchema = z.string().uuid()
const confirm = z.object({ confirm: z.literal(true), proof: proofSchema }).strict()
const linkRefundAction = 'wallet.link-refund'
const linkRefundInput = z.object({ orderId: z.uuid(), adjustmentId: z.uuid(), confirm: z.literal(true) }).strict()
const actions = z.enum(['gateway.update', 'gateway.diagnose', 'wallet.adjust', 'wallet.approve', linkRefundAction, 'logs.export', 'backup.backup', 'backup.rehearsal', 'backup.upload', 'backup.download', 'backup.delete', 'backup.restore', 'backup.approve', 'outbound.profile', 'outbound.route', 'outbound.delete', 'outbound.test', marginAction])
const gatewaySchema = z.object({ enabled: z.boolean(), sandbox: z.boolean(), merchant: z.string().uuid().optional(), version: z.string().regex(/^[0-9a-f]{64}$/).optional(), confirm: z.literal(true) }).strict()
const paging = z.object({ page: z.coerce.number().int().min(1).max(10000).default(1), limit: z.coerce.number().int().min(1).max(100).default(20) })
const logsQuery = paging.extend({ level: z.enum(['', 'info', 'warn', 'error', 'critical']).default(''), service: z.string().regex(/^[a-zA-Z0-9_-]{0,40}$/).default(''),
  actorId: z.union([z.literal(''), z.string().uuid()]).default(''), event: z.string().max(100).default(''), search: z.string().max(100).default(''), from: z.iso.datetime().optional(), to: z.iso.datetime().optional() })
const publicJob = (job: Awaited<ReturnType<typeof getBackupJob>>) => {
  const summary = (snapshot: typeof job.snapshot) => snapshot ? { pgMajor: snapshot.pgMajor, schemaHead: snapshot.schemaHead, counts: snapshot.counts } : undefined
  return { ...job, snapshot: summary(job.snapshot), restored: summary(job.restored) }
}
async function logs(db: AppContext['db'], input: z.infer<typeof logsQuery>, limit = input.limit) {
  const where = and(input.level ? sql`e.level=${input.level}` : undefined, input.service ? sql`e.service=${input.service}` : undefined,
    input.actorId ? sql`e.actor_id::text=${input.actorId}` : undefined, input.event ? sql`e.event=${input.event}` : undefined,
    input.search ? sql`(e.event ilike ${'%' + input.search + '%'} or e.request_id ilike ${'%' + input.search + '%'})` : undefined,
    input.from ? sql`e.created_at>=${input.from}::timestamptz` : undefined, input.to ? sql`e.created_at<=${input.to}::timestamptz` : undefined) ?? sql`true`
  const source = sql`(select 'audit:'||id as id, created_at, case when metadata->>'alertId' is not null then metadata->>'level' when action like '%failed%' or action like '%denied%' then 'error' else 'info' end as level, 'audit' as service, action as event, actor_id, null::text as request_id, metadata from audit_logs
    union all select 'event:'||id::text, created_at, level, service, event, null::uuid, request_id, metadata from system_events) e`
  const result = await db.execute(sql`select * from ${source} where ${where} order by e.created_at desc, e.id desc limit ${limit} offset ${(input.page - 1) * input.limit}`)
  const count = await db.execute(sql`select count(*)::int as n from ${source} where ${where}`)
  return { items: result.rows.map(r => ({ id: r.id, createdAt: r.created_at, level: r.level, service: r.service, event: r.event,
    actorId: r.actor_id, requestId: r.request_id, metadata: safeMetadata(r.metadata), summary: String(r.event).replaceAll('_', ' ') })), total: Number(count.rows[0]?.n ?? 0), page: input.page, limit, pages: Math.ceil(Number(count.rows[0]?.n ?? 0) / input.limit) }
}
export const registerSystemRoutes: FastifyPluginAsync<{ ctx: AppContext }> = async (app, { ctx: { db } }) => {
  const max = getConfig().SYSTEM_BACKUP_MAX_MB * 1048576 + 65536
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: max }, (_req, body, done) => done(null, body))
  app.addHook('onRequest', async request => {
    if (!request.url.split('?')[0]?.endsWith('/backups/upload')) return
    const user = await authenticateToken(db, extractToken(request))
    if (!user) throw new UnauthorizedError()
    systemAdmin(user) // Reject before buffering a large upload.
  })
  app.addHook('preHandler', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store').header('Referrer-Policy', 'no-referrer')
    const admin = requireAdmin(request)
    if (!isSiteAuthority()) throw new ForbiddenError('مدیریت سیستم تنها در حالت مرجع سایت در دسترس است.')
    if (request.routeOptions.url?.endsWith('/capabilities')) return
    systemAdmin(admin)
  })
  app.addHook('onClose', waitBackupJobs)
  registerSmsAdmin(app, db)
  app.get('/capabilities', async request => {
    const c = getConfig(), user = requireAdmin(request)
    const allowed = isSuperAdmin(user)
    return { data: { allowed, primaryIpv4Pricing: allowed, hetznerMargin: allowed, encryptionReady: allowed && /^[a-f0-9]{64}$/i.test(c.STORE_SECRET_KEY), backupsEnabled: allowed && c.SYSTEM_BACKUP_ENABLED,
      restoreEnabled: c.SYSTEM_RESTORE_ENABLED, maxUploadBytes: max, dualApprovalRial: c.SYSTEM_DUAL_APPROVAL_RIAL,
      requirements: ['STORE_SECRET_KEY', 'SYSTEM_BACKUP_KEY', 'SYSTEM_INSTANCE_ID', 'SYSTEM_BACKUP_ENABLED'] } }
  })
  app.get('/admin-roles', async () => ({ data: await listAdminRoles(db) }))
  app.post('/admin-roles/lookup', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async request => {
    const { query } = parse(z.object({ query: z.string().trim().min(1).max(254) }).strict(), request.body)
    return { data: await findRoleAccount(db, query) }
  })
  app.post('/admin-roles', { config: { rateLimit: { max: 5, timeWindow: '10 minutes' } } }, async request => {
    await changeSuperAdmin(db, requireAdmin(request), parse(roleChangeInput, request.body))
    return { data: { saved: true } }
  })
  app.get('/hetzner-margin', async request => {
    requireHetznerPricingAdmin(requireAdmin(request))
    return { data: await getHetznerMargin(db) }
  })
  app.post('/hetzner-margin/preview', async request => {
    requireHetznerPricingAdmin(requireAdmin(request))
    return { data: await previewHetznerMargin(db, parse(marginInput, request.body)) }
  })
  app.post('/hetzner-margin', async request => {
    const admin = requireAdmin(request)
    requireHetznerPricingAdmin(admin)
    const { proof, ...input } = parse(confirmedMargin.extend({ proof: proofSchema }), request.body)
    await updateHetznerMargin(db, admin, input, proof)
    return { data: { saved: true } }
  })
  const pricingParams = z.object({ provider: z.literal('hetzner') })
  app.get('/primary-ipv4-pricing/:provider', async request => {
    const { provider } = parse(pricingParams, request.params)
    return { data: await primaryIpv4Pricing(db, provider) }
  })
  app.post('/primary-ipv4-pricing/:provider', async request => {
    const admin = requireAdmin(request)
    const { provider } = parse(pricingParams, request.params)
    const { feeRial } = parse(z.object({ feeRial: z.number().int().positive().max(maxPrimaryIpv4FeeRial).multipleOf(10), confirm: z.literal(true) }).strict(), request.body)
    return { data: await setPrimaryIpv4Fee(db, admin.id, provider, feeRial) }
  })
  app.post('/primary-ipv4-operations/:id/confirm-rollback', async request => {
    const admin = requireAdmin(request)
    const { id } = parse(idParam, request.params)
    const { note } = parse(z.object({ note: z.string().trim().min(1).max(500), confirm: z.literal(true) }).strict(), request.body)
    const operation = await db.query.providerOperations.findFirst({ where: t => and(eq(t.id, id), eq(t.action, 'replace_primary_ipv4')) })
    const server = operation && await db.query.servers.findFirst({ where: t => eq(t.id, operation.referenceId) })
    if (!operation || !server) throw new NotFoundError()
    await confirmPrimaryIpv4Rollback(db, server, operation, { id: admin.id, note })
    return { data: { confirmed: true } }
  })
  app.post('/authorize', { config: { rateLimit: { max: 5, timeWindow: '10 minutes' } } }, async request => {
    const input = parse(z.object({ action: actions, payload: z.unknown() }).strict(), request.body)
    if (input.action.startsWith('outbound.')) requireOutboundAdmin(requireAdmin(request))
    if (input.action === marginAction) requireHetznerPricingAdmin(requireAdmin(request))
    const payload = input.action === marginAction ? parse(confirmedMargin, input.payload)
      : input.action === linkRefundAction ? parse(linkRefundInput, input.payload)
      : input.action === 'outbound.profile' ? parse(profileInput, input.payload)
      : input.action === 'outbound.route' ? parse(routeInput, input.payload)
      : input.action === 'outbound.delete' ? parse(deleteInput, input.payload)
      : input.action === 'outbound.test' ? parse(testInput, input.payload) : input.payload
    return { data: await issueAuthorization(db, requireAdmin(request), input.action, payload) }
  })
  app.get('/outbound', async request => {
    requireOutboundAdmin(requireAdmin(request))
    return { data: await outboundStatus(db) }
  })
  app.post('/outbound/profiles', async request => {
    const { proof, ...input } = parse(profileInput.safeExtend({ proof: proofSchema }), request.body)
    return { data: await saveProfile(db, requireAdmin(request), input, proof) }
  })
  app.post('/outbound/routes', async request => {
    const { proof, ...input } = parse(routeInput.safeExtend({ proof: proofSchema }), request.body)
    return { data: await saveRoute(db, requireAdmin(request), input, proof) }
  })
  app.post('/outbound/profiles/delete', async request => {
    const { proof, ...input } = parse(deleteInput.extend({ proof: proofSchema }), request.body)
    return { data: await deleteProfile(db, requireAdmin(request), input, proof) }
  })
  app.post('/outbound/test', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async request => {
    const { proof, ...input } = parse(testInput.extend({ proof: proofSchema }), request.body)
    return { data: await testConnection(db, requireAdmin(request), input, proof) }
  })
  app.get('/gateway', async () => ({ data: await gatewayStatus(db) }))
  app.get('/creation-funding', async () => ({ data: { minimumCoverageDays: await creationCoverageDays(db) } }))
  app.post('/creation-funding', async request => {
    const { minimumCoverageDays } = parse(z.object({
      minimumCoverageDays: z.number().int().min(1).max(maxCreationCoverageDays),
    }).strict(), request.body)
    return { data: await setCreationCoverageDays(db, requireAdmin(request).id, minimumCoverageDays) }
  })
  app.get('/iran-tariffs', async () => ({ data: await iranTariffSettings(db) }))
  app.post('/iran-tariffs', async request => {
    const actor = requireAdmin(request)
    const value = parse(iranTariffsSchema, request.body)
    await db.transaction(async tx => {
      await tx.insert(settings).values({ key: iranTariffsKey, value }).onConflictDoUpdate({
        target: settings.key, set: { value, updatedAt: new Date() },
      })
      await writeAudit(tx, { actorId: actor.id, action: 'catalog.iran_tariffs_updated', metadata: value })
    })
    return { data: value }
  })
  app.post('/gateway', { config: { rateLimit: { max: 10, timeWindow: '10 minutes' } } }, async request => {
    const { proof, ...input } = parse(gatewaySchema.extend({ proof: proofSchema }), request.body)
    return { data: await updateGateway(db, requireAdmin(request), input, proof) }
  })
  app.post('/gateway/diagnose', { config: { rateLimit: { max: 5, timeWindow: '10 minutes' } } }, async request => {
    const input = parse(confirm, request.body), admin = requireAdmin(request)
    await db.transaction(tx => consumeAuthorization(tx, admin, input.proof, 'gateway.diagnose', { confirm: true }))
    const result = await diagnoseGateway(db)
    await writeAudit(db, { actorId: admin.id, action: 'system.gateway_diagnosed', metadata: { result: result.reachable ? 'reachable' : 'unreachable' } })
    return { data: result }
  })
  app.get('/logs', async request => {
    const admin = requireAdmin(request)
    const input = parse(logsQuery, request.query)
    await writeAudit(db, { actorId: admin.id, action: 'system.logs_viewed', metadata: { operation: 'logs.view' } })
    return { data: await logs(db, input) }
  })
  app.get('/renewal-alerts', async request => {
    const admin = requireAdmin(request)
    return { data: await listRenewalAlerts(db, admin.id) }
  })
  app.post('/renewal-alerts/:id/acknowledge', async request => {
    const admin = requireAdmin(request)
    const { id } = parse(z.object({ id: z.string().regex(/^[a-z0-9_-]{1,40}\.[a-z0-9_]{1,80}$/) }), request.params)
    return { data: await acknowledgeRenewalAlert(db, id, admin.id) }
  })
  app.post('/logs/export', async (request, reply) => {
    const { proof, ...input } = parse(logsQuery.extend({ proof: proofSchema }), request.body), admin = requireAdmin(request)
    await db.transaction(tx => consumeAuthorization(tx, admin, proof, 'logs.export', input))
    const data = await logs(db, input, 1000)
    await writeAudit(db, { actorId: admin.id, action: 'system.logs_exported', metadata: { result: 'success' } })
    return reply.header('Content-Disposition', 'attachment; filename="system-events.json"').send(data)
  })
  app.get('/finance/users', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async request => {
    const { search } = parse(z.object({ search: z.string().trim().min(3).max(254) }), request.query)
    const result = await findFinancialUser(db, search)
    await writeAudit(db, { actorId: requireAdmin(request).id, action: 'system.financial_user_searched', metadata: { result: 'success' } })
    return { data: result }
  })
  app.get('/finance/fx-status', async () => ({ data: await readMarketFxHealth(db) }))
  app.get('/finance/adjustments', async request => {
    const q = parse(paging.extend({ walletId: z.string().uuid().optional() }), request.query)
    const where = q.walletId ? sql`${adminAdjustments.walletId} in (select id from wallets where id=${q.walletId} or merged_into=${q.walletId})` : undefined
    const rows = await db.select({ adjustment: adminAdjustments, ownerEmail: users.email, ownerName: users.firstName, walletName: wallets.name }).from(adminAdjustments)
      .innerJoin(users, eq(adminAdjustments.userId, users.id)).innerJoin(wallets, eq(adminAdjustments.walletId, wallets.id)).where(where).orderBy(desc(adminAdjustments.createdAt)).limit(q.limit).offset((q.page - 1) * q.limit)
    const items = rows.map(({ adjustment, ...owner }) => ({ ...adjustment, ...owner }))
    const [count] = await db.select({ n: sql<number>`count(*)::int` }).from(adminAdjustments).where(where)
    await writeAudit(db, { actorId: requireAdmin(request).id, action: 'system.adjustments_viewed' })
    return { data: { items, total: count?.n ?? 0, page: q.page, pages: Math.ceil((count?.n ?? 0) / q.limit) } }
  })
  app.post('/finance/adjustments', { config: { rateLimit: { max: 10, timeWindow: '10 minutes' } } }, async request => {
    const { proof, ...input } = parse(adjustmentSchema.extend({ proof: proofSchema }), request.body)
    const key = parse(z.string().min(8).max(200), request.headers['idempotency-key'])
    return { data: await requestAdjustment(db, requireAdmin(request), input, key, proof) }
  })
  app.post('/finance/adjustments/:id/approve', async request => {
    const { id } = parse(idParam, request.params), { proof } = parse(confirm, request.body)
    return { data: await approveAdjustment(db, requireAdmin(request), id, proof) }
  })
  app.post('/finance/order-refunds/link', { config: { rateLimit: { max: 10, timeWindow: '10 minutes' } } }, async request => {
    const admin = requireAdmin(request)
    const { proof, ...input } = parse(linkRefundInput.extend({ proof: proofSchema }), request.body)
    await db.transaction(async tx => {
      await consumeAuthorization(tx, admin, proof, linkRefundAction, input)
      await linkRejectedProvisionRefund(tx, { ...input, actorId: admin.id })
    })
    return { data: { linked: true } }
  })
  app.get('/backups', async () => { await initializeBackupJobs(); return { data: (await listBackupJobs()).map(publicJob) } })
  app.get('/backups/:id', async request => ({ data: publicJob(await getBackupJob(parse(idParam, request.params).id)) }))
  app.post('/backups', { config: { rateLimit: { max: 5, timeWindow: '1 hour' } } }, async (request, reply) => {
    const { proof } = parse(confirm, request.body)
    return reply.code(202).send({ data: await requestBackupJob(db, requireAdmin(request), 'backup', undefined, proof) })
  })
  app.post('/backups/upload', { bodyLimit: max, config: { rateLimit: { max: 5, timeWindow: '1 hour' } } }, async request => {
    if (!Buffer.isBuffer(request.body)) throw new ForbiddenError('فایل رمزگذاری‌شده را به صورت باینری ارسال کنید.')
    return { data: await importBackup(db, requireAdmin(request), request.body, parse(proofSchema, request.headers['x-system-proof'])) }
  })
  app.post('/backups/:id/rehearse', { config: { rateLimit: { max: 5, timeWindow: '1 hour' } } }, async (request, reply) => {
    const { id } = parse(idParam, request.params), { proof } = parse(confirm, request.body)
    return reply.code(202).send({ data: await requestBackupJob(db, requireAdmin(request), 'rehearsal', id, proof) })
  })
  app.post('/backups/:id/download', async (request, reply) => {
    const { id } = parse(idParam, request.params), { proof } = parse(confirm, request.body), admin = requireAdmin(request)
    await db.transaction(async tx => { await consumeAuthorization(tx, admin, proof, 'backup.download', { id, confirm: true }); await writeAudit(tx, { actorId: admin.id, action: 'system.backup_download_requested', targetType: 'system_operation', targetId: id }) })
    const file = await backupFile(id)
    await writeAudit(db, { actorId: admin.id, action: 'system.backup_downloaded', targetType: 'system_operation', targetId: id })
    return reply.type('application/octet-stream').header('Content-Disposition', `attachment; filename="parserver-${id}.psb"`).send(createReadStream(file))
  })
  app.post('/backups/:id/delete', async request => {
    const { id } = parse(idParam, request.params), { proof } = parse(confirm, request.body)
    await removeBackup(db, requireAdmin(request), id, proof); return { data: { deleted: true } }
  })
  app.post('/restores', async (request, reply) => {
    const { rehearsalId, proof } = parse(z.object({ rehearsalId: z.string().uuid(), confirm: z.literal('RESTORE DATABASE'), proof: proofSchema }).strict(), request.body)
    return reply.code(202).send({ data: await requestRestore(db, requireAdmin(request), rehearsalId, proof) })
  })
  app.post('/restores/:id/approve', async (request, reply) => {
    const { id } = parse(idParam, request.params), { proof } = parse(z.object({ confirm: z.literal('RESTORE DATABASE'), proof: proofSchema }).strict(), request.body)
    return reply.code(202).send({ data: await approveRestore(db, requireAdmin(request), id, proof) })
  })
}
