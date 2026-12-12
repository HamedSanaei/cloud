import { getConfig } from '../config.js'
import { createDb } from '../db/index.js'
import { hourlyReview } from '../modules/billing/hourly-review.js'
import { reconcileDeletedHourly } from '../modules/billing/reconcile-deleted-hourly.js'
import { installOutboundClient, OutboundHttp } from '../modules/outbound/client.js'
import { readOutbound } from '../modules/outbound/settings.js'
import { getProvider, registerConfiguredProviders } from '../modules/providers/registry.js'

async function main() {
  const [mode, time, key, ...extra] = process.argv.slice(2)
  if (!time || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(time) ||
    !Number.isFinite(Date.parse(time)) || extra.length || (key !== undefined && !/^[0-9a-f]{10}$/.test(key)) ||
    !(mode === '--since' || (mode === '--confirm-deleted' && key))) {
    console.error('Use --since <UTC timestamp> [case key] or --confirm-deleted <exact deletion UTC timestamp> <case key>')
    process.exitCode = 2
    return
  }
  const { db, pool } = createDb(getConfig().DATABASE_URL)
  const close = installOutboundClient(new OutboundHttp(() => readOutbound(db)))
  try {
    if (!key) return console.log(JSON.stringify(await hourlyReview(db, new Date(time))))
    registerConfiguredProviders()
    const reader = getProvider('hetzner').customer
    if (!reader) throw new Error()
    if (mode === '--confirm-deleted') {
      console.log(await reconcileDeletedHourly(db, key, new Date(time)))
    } else console.log(JSON.stringify(await hourlyReview(db, new Date(time), { key, reader })))
  } finally {
    await close()
    await pool.end()
  }
}

main().catch(() => {
  console.error('Could not verify the incident. Check the read-only report, project access and local records before retrying.')
  process.exitCode = 1
})
