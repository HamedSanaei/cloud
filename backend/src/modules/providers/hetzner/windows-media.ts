import type { HetznerConfig } from '../../../config.js'
import { ProviderPermanentError, ProviderRetryableError } from '../../../lib/errors.js'
import { integrationFetcher } from '../../outbound/client.js'
import { HetznerClient } from './client.js'

export async function inspectWindowsMedia(config: HetznerConfig, projectId: string, selection?: { windows: number; virtio: number },
  fetcher = integrationFetcher('hetzner')) {
  const matches = config.accounts.filter(account => account.id === projectId)
  const token = matches[0]?.apiToken
  if (matches.length !== 1 || !token || /\s/.test(token)) throw new ProviderPermanentError('The selected Hetzner project has no usable credential')
  const client = new HetznerClient(config.baseUrl, token, fetcher)
  const [media, types] = await Promise.all([client.pages('/isos', 'isos'), client.pages('/server_types', 'server_types')])
  const clean = (value: unknown) => typeof value === 'string' ? value.replaceAll(token, '[redacted]').slice(0, 500) : null
  const validId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
  const seen = new Set<number>()
  const isos = media.map(raw => {
    if (!validId(raw.id) || seen.has(raw.id) || typeof raw.name !== 'string' || !raw.name) {
      throw new ProviderRetryableError('Hetzner returned an incomplete or inconsistent ISO catalog')
    }
    seen.add(raw.id)
    const type = raw.type === 'private' || raw.type === 'public' ? raw.type : null
    return { id: raw.id, name: clean(raw.name)!, description: clean(raw.description), architecture: clean(raw.architecture),
      type, deprecated: clean(raw.deprecated) }
  })
  const selected = selection && {
    windows: isos.find(iso => iso.id === selection.windows),
    virtio: isos.find(iso => iso.id === selection.virtio),
  }
  const blockedReasons: string[] = []
  if (!selected?.windows || !selected?.virtio || selected.windows.id === selected.virtio.id) {
    blockedReasons.push('Identify distinct approved Windows Server and VirtIO ISO IDs visible in this project.')
  }
  for (const iso of [selected?.windows, selected?.virtio]) {
    if (!iso) continue
    if (iso.architecture !== 'x86' && iso.architecture !== null) blockedReasons.push(`ISO ${iso.id} is incompatible with x86.`)
    if (iso.architecture === null) blockedReasons.push(`Verify the architecture and contents of ISO ${iso.id} independently.`)
    if (iso.deprecated || !iso.type) blockedReasons.push(`Verify the availability of ISO ${iso.id} with Hetzner.`)
  }
  const x86PlanCandidates = types.filter(type => type.architecture === 'x86' && /^c(?:x|px|cx)\d+/i.test(String(type.name)))
    .map(type => ({ name: clean(type.name), cores: type.cores, memoryGiB: type.memory, diskGiB: type.disk }))
  if (!x86PlanCandidates.length) blockedReasons.push('No x86 plan from the CX, CPX or CCX families was found.')
  return {
    projectId, isos, x86PlanCandidates, blockedReasons,
    catalogStatus: blockedReasons.length ? 'needs_review' : 'catalog_match',
    salesReadiness: 'no_go_pending_licensed_installation_test',
  }
}
