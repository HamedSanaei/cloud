import { Worker, DelayedError } from 'bullmq'
import { Redis } from 'ioredis'
import type { DbClient } from '../db/index.js'
import { getConfig } from '../config.js'
import type { Logger } from '../logger.js'
import { startupFailure } from '../lib/startup.js'
import type { CloudQueues, JobName } from './queue.js'
import { JOB_NAMES } from './queue.js'
import { coordinationPool, sharedWriter } from '../modules/system/writer-gate.js'
import { installEventSink, recordEvent } from '../modules/system/events.js'
import { refreshMarketRate } from '../modules/pricing/market-fx.js'
import {
  handleCatalogSync,
  handleProvision,
  handleReconcile,
  handleRenewalSweep,
  handleServerAction,
  handleServerSync,
  type HandlerContext,
} from '../modules/provisioning/handlers.js'

export interface WorkerSet {
  workers: Worker[]
  close(): Promise<void>
}

export function createWorkers(opts: { db: DbClient; queues: CloudQueues; logger: Logger; redisUrl?: string }): WorkerSet {
  const redisUrl = opts.redisUrl ?? getConfig().REDIS_URL
  let ready = false
  const connection = new Redis(redisUrl, {
    maxRetriesPerRequest: null, enableReadyCheck: false, connectTimeout: 3_000,
    retryStrategy: (attempt) => ready ? Math.min(attempt * 50, 2_000) : null,
  })
  connection.on('error', (error) => {
    opts.logger.warn({ event: 'worker_connection_error', ...startupFailure(error) }, 'worker connection failed')
  })
  const ctx: HandlerContext = { db: opts.db, queues: opts.queues }
  const workers: Worker[] = []
  const gate = coordinationPool(24)
  installEventSink(opts.db)

  function makeWorker(queueName: JobName, handler: (data: unknown, finalAttempt: boolean) => Promise<unknown>) {
    const w = new Worker(
      queueName,
      async (job, token) => {
        const started = Date.now()
        let release: () => void
        try { release = await sharedWriter(gate) } catch (error) {
          if (error && typeof error === 'object' && 'code' in error && error.code === 'maintenance') {
            await job.moveToDelayed(Date.now() + 30000, token)
            throw new DelayedError() // Do not burn attempts while writers are paused.
          }
          throw error
        }
        try {
          const result = await handler(job.data, job.attemptsMade + 1 >= (job.opts.attempts ?? 1))
          opts.logger.info({ queue: queueName, jobId: job.id, ms: Date.now() - started }, 'job completed')
          recordEvent('job.completed', 'info', 'worker', { queue: queueName, jobId: job.id, elapsedMs: Date.now() - started })
          return result
        } catch (err) {
          opts.logger.warn({ queue: queueName, jobId: job.id, error: (err as Error).message }, 'job failed')
          recordEvent('job.failed', 'error', 'worker', { queue: queueName, jobId: job.id })
          throw err
        } finally { release() }
      },
      { connection, prefix: 'cloud', concurrency: 4, autorun: false },
    )
    w.on('failed', (job, err) => {
      opts.logger.error({ queue: queueName, jobId: job?.id, error: err.message }, 'job permanently failed')
    })
    w.on('error', (error) => {
      opts.logger.error({ event: 'worker_connection_error', queue: queueName, ...startupFailure(error) }, 'worker connection failed')
    })
    workers.push(w)
    return w
  }

  makeWorker(JOB_NAMES.CATALOG_SYNC, (data) => handleCatalogSync(ctx, data as { provider: string; actorId?: string | null }))
  makeWorker(JOB_NAMES.PROVISION, (data) => handleProvision(ctx, data as { orderId: string }))
  makeWorker(JOB_NAMES.RECONCILE, (data) => handleReconcile(ctx, data as { operationId?: string }))
  makeWorker(JOB_NAMES.SERVER_SYNC, (data) => handleServerSync(ctx, data as Parameters<typeof handleServerSync>[1]))
  makeWorker(JOB_NAMES.SERVER_ACTION, (data, finalAttempt) =>
    handleServerAction(ctx, data as Parameters<typeof handleServerAction>[1], finalAttempt),
  )
  makeWorker(JOB_NAMES.RENEWAL_SWEEP, async () => {
    const result = await handleRenewalSweep(ctx)
    if (result.pricingBlocked) opts.logger.warn({ queue: JOB_NAMES.RENEWAL_SWEEP, ...result }, 'renewals blocked on pricing evidence')
    return result
  })
  makeWorker(JOB_NAMES.EUR_FX_REFRESH, data => refreshMarketRate(opts.db, (data as { currency?: string })?.currency === 'USDT' ? 'USDT' : 'EUR'))
  // Initial failures reject readiness instead of reconnecting forever. Runtime
  // reconnects remain enabled once all worker connections are established.
  void Promise.allSettled(workers.map((worker) => worker.waitUntilReady())).then((results) => {
    ready = results.every((result) => result.status === 'fulfilled')
  })

  return {
    workers,
    async close() {
      if (!ready) connection.disconnect()
      await Promise.all(workers.map((w) => w.close(!ready)))
      await gate.end()
      connection.disconnect()
    },
  }
}
