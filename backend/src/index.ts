import type { FastifyInstance } from 'fastify'
import { loadConfig, getConfig } from './config.js'
import { createLogger } from './logger.js'
import { createDb } from './db/index.js'
import { migrate } from './db/migrate.js'
import { createCloudQueues, JOB_NAMES, type CloudQueues } from './jobs/queue.js'
import { registerConfiguredProviders } from './modules/providers/registry.js'
import { buildApp } from './app.js'
import { assertUnifiedCutoverReady } from './modules/integration/platform.js'
import { assertSiteAuthorityReady, isPlatformAuthority } from './modules/integration/authority.js'
import { assertAuthenticationReady } from './modules/auth/readiness.js'
import { retryStartup, startupFailure, waitForStartupDependencies } from './lib/startup.js'
import { installOutboundClient, OutboundHttp } from './modules/outbound/client.js'
import { readOutbound } from './modules/outbound/settings.js'
import { listAdminRoles } from './modules/system/super-admin.js'
import { installSmsCreditAlerts } from './modules/notifications/sms-credit.js'

async function main() {
  loadConfig()
  const config = getConfig()
  const logger = createLogger('cloud-api')
  if (config.NODE_ENV === 'production') assertAuthenticationReady()
  await waitForStartupDependencies(logger)
  await migrate()
  if (!isPlatformAuthority()) registerConfiguredProviders()

  const dbHandle = createDb()
  const closeOutbound = installOutboundClient(new OutboundHttp(() => readOutbound(dbHandle.db)))
  let queues: CloudQueues | undefined
  let app: FastifyInstance | undefined
  const closeHandles = async () => {
    await queues?.close().catch(() => undefined)
    await closeOutbound().catch(() => undefined)
    await dbHandle.pool.end().catch(() => undefined)
  }
  try {
    await retryStartup('cutover', async () => {
      await assertUnifiedCutoverReady(dbHandle.db)
      await assertSiteAuthorityReady(dbHandle.db)
      if (!isPlatformAuthority()) {
        const admins = await listAdminRoles(dbHandle.db)
        if (!admins.some(account => account.role === 'super_admin')) {
          logger.warn({ event: 'super_admin_missing', activeAdmins: admins.length }, 'Protected settings need an active Super Admin. See the recovery runbook.')
        }
      }
    }, logger)
    await retryStartup('api-queues', async () => {
      queues = createCloudQueues()
      try {
        await queues.queue(JOB_NAMES.RENEWAL_SWEEP).waitUntilReady()
      } catch (error) {
        await queues.close().catch(() => undefined)
        queues = undefined
        throw error
      }
    }, logger)
    app = await buildApp({ db: dbHandle.db, queues: queues!, logger, exposeDocs: config.NODE_ENV !== 'production' })
    if (!isPlatformAuthority()) installSmsCreditAlerts(dbHandle.db, queues!)
    app.addHook('onClose', closeHandles)
    await app.ready()
    // Repeat dependency checks after app registration: never listen on stale readiness.
    await waitForStartupDependencies(logger)
    await app.listen({ host: config.HOST, port: config.PORT })
  } catch (error) {
    if (app) await app.close().catch(() => undefined)
    else await closeHandles()
    throw error
  }

  const runningApp = app
  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'shutting down api')
    await runningApp.close()
    process.exit(0)
  }
  process.once('SIGTERM', () => void shutdown('SIGTERM'))
  process.once('SIGINT', () => void shutdown('SIGINT'))
  logger.info('cloud api listening on %s:%d', config.HOST, config.PORT)
}

main().catch((error) => {
  // eslint-disable-next-line no-console
  console.error(JSON.stringify({ event: 'startup_failed', service: 'api', ...startupFailure(error) }))
  process.exit(1)
})
