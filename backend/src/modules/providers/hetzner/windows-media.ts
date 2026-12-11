import type { HetznerConfig } from '../../../config.js'
import { ProviderPermanentError, ProviderRetryableError } from '../../../lib/errors.js'
import { integrationFetcher } from '../../outbound/client.js'
import { decimal } from './catalog.js'
import { HetznerApiError, HetznerClient, object, type ApiObject } from './client.js'

const validId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const rows = (value: unknown) => Array.isArray(value) ? value.map(object) : []
const deprecated = (raw: ApiObject) => Boolean(raw.deprecated || raw.deprecation)
const locationCode = (value: unknown) => typeof value === 'string' ? value : object(value).name
const gross = (value: unknown) => decimal(object(value).gross) ?? null

// Use sizing headroom for a Desktop Experience PoC. CPU features and other guest requirements still need validation.
const minimumPocMemoryGiB = 4
const minimumPocDiskGb = 40

export async function inspectWindowsMedia(config: HetznerConfig, projectId: string, selection?: { windows: number; virtio: number },
  fetcher = integrationFetcher('hetzner')) {
  const matches = config.accounts.filter(account => account.id === projectId)
  const token = matches[0]?.apiToken
  if (matches.length !== 1 || !token || /\s/.test(token)) throw new ProviderPermanentError('The selected Hetzner project has no usable credential')
  const client = new HetznerClient(config.baseUrl, token, fetcher)
  const [media, types, { pricing: rawPricing }] = await Promise.all([
    client.pages('/isos', 'isos', { requirePagination: true }),
    client.pages('/server_types', 'server_types', { requirePagination: true }),
    client.request('GET', '/pricing'),
  ])
  const clean = (value: unknown) => typeof value === 'string' ? value.replaceAll(token, '[redacted]').slice(0, 500) : null
  const seen = new Set<number>()
  const isos = media.map(raw => {
    if (!validId(raw.id) || seen.has(raw.id) || typeof raw.name !== 'string' || !raw.name) {
      throw new ProviderRetryableError('Hetzner returned an incomplete or inconsistent ISO catalog')
    }
    seen.add(raw.id)
    const type = raw.type === 'private' || raw.type === 'public' ? raw.type : null
    return { id: raw.id, name: clean(raw.name), description: clean(raw.description), architecture: clean(raw.architecture),
      type, deprecated: deprecated(raw) }
  })
  const blockedReasons: string[] = []
  async function verifySelectedIso(id: number): Promise<string | null> {
    const listed = isos.find(iso => iso.id === id)
    if (!listed) return `ISO ${id} was not listed in this project.`
    let detail: ApiObject
    try { detail = object((await client.request('GET', `/isos/${id}`)).iso) } catch (error) {
      if (error instanceof HetznerApiError && error.httpStatus === 404 && error.providerCode === 'not_found') return `ISO ${id} is no longer visible in this project.`
      throw error
    }
    if (detail.id !== id) throw new ProviderRetryableError('Hetzner did not confirm the requested ISO identity')
    if (listed.deprecated || deprecated(detail) || !listed.type || detail.type !== listed.type) return `Verify the availability of ISO ${id} with Hetzner.`
    if (!listed.architecture || detail.architecture == null) return `Verify the architecture and contents of ISO ${id} independently.`
    if (listed.architecture !== 'x86' || detail.architecture !== 'x86') return `ISO ${id} is incompatible with x86.`
    return null
  }
  const selectedIsoIds = selection && validId(selection.windows) && validId(selection.virtio) && selection.windows !== selection.virtio ? selection : null
  if (selectedIsoIds) {
    const issues = await Promise.all([verifySelectedIso(selectedIsoIds.windows), verifySelectedIso(selectedIsoIds.virtio)])
    blockedReasons.push(...issues.filter(issue => issue !== null))
  } else blockedReasons.push('Identify distinct approved Windows Server and VirtIO ISO IDs visible in this project.')

  const pricing = object(rawPricing)
  const currency = typeof pricing.currency === 'string' && /^[A-Z]{3}$/.test(pricing.currency) ? pricing.currency : null
  const ipv4 = rows(pricing.primary_ips).find(item => item.type === 'ipv4')
  const regionalPrice = (prices: unknown, location: string) => rows(prices).find(price =>
    locationCode(price.location) === location && (price.currency === undefined || price.currency === currency))
  const x86PlanCandidates = types.flatMap(type => {
    const { name, cores, memory, disk } = type
    if (typeof name !== 'string' || !/^(?:cx|cpx|ccx)\d+$/.test(name) || type.architecture !== 'x86' || deprecated(type) ||
      !validId(cores) || typeof memory !== 'number' || !Number.isFinite(memory) || memory < minimumPocMemoryGiB ||
      !validId(disk) || disk < minimumPocDiskGb || !currency) return []
    return rows(type.locations).flatMap(entry => {
      const location = entry.name ?? locationCode(entry.location)
      if (typeof location !== 'string' || !/^[a-z0-9-]+$/.test(location) || entry.available !== true || deprecated(entry)) return []
      const compute = regionalPrice(type.prices, location), ip = regionalPrice(ipv4?.prices, location)
      const computeHourlyGross = gross(compute?.price_hourly), ipv4HourlyGross = gross(ip?.price_hourly)
      if (!computeHourlyGross || computeHourlyGross === '0' || ipv4HourlyGross === null) return []
      return [{ name: clean(name), location: clean(location), cores, memoryGiB: memory, diskGb: disk, currency,
        computeHourlyGross, ipv4HourlyGross }]
    })
  })
  if (!x86PlanCandidates.length) blockedReasons.push('No available x86 CX, CPX or CCX plan met the PoC sizing and regional compute/IPv4 pricing checks.')
  return {
    projectId, observedAt: new Date().toISOString(), selectedIsoIds, isos, x86PlanCandidates, blockedReasons,
    catalogStatus: blockedReasons.length ? 'needs_review' : 'catalog_match',
    salesReadiness: 'no_go_pending_licensed_installation_test',
  }
}
