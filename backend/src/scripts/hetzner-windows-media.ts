import { loadConfig } from '../config.js'
import { createDb } from '../db/index.js'
import { installOutboundClient, OutboundHttp } from '../modules/outbound/client.js'
import { readOutbound } from '../modules/outbound/settings.js'
import { inspectWindowsMedia } from '../modules/providers/hetzner/windows-media.js'

async function main() {
  const [projectId, windows, virtio, ...extra] = process.argv.slice(2)
  if (!projectId || extra.length || (windows || virtio) && (![windows, virtio].every(id => id && /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id))))) {
    console.error('Usage: npm run hetzner:windows-media -- <configured-project-id> [<windows-iso-id> <virtio-iso-id>]')
    return 2
  }
  const config = loadConfig()
  const { db, pool } = createDb(config.DATABASE_URL)
  const closeOutbound = installOutboundClient(new OutboundHttp(() => readOutbound(db)))
  try {
    const result = await inspectWindowsMedia(config.PROVIDERS.hetzner, projectId, windows && virtio
      ? { windows: Number(windows), virtio: Number(virtio) } : undefined)
    console.log(JSON.stringify(result, null, 2))
    return result.catalogStatus === 'catalog_match' ? 0 : 2
  } finally {
    await closeOutbound()
    await pool.end()
  }
}

main().then(code => { process.exitCode = code }).catch(() => {
  console.error('Unable to inspect the selected project. Verify the project identifier, credential, outbound route and API availability.')
  process.exitCode = 1
})
