import { describe, expect, it, vi } from 'vitest'
import { createHetznerProvider } from '../../src/modules/providers/hetzner/live.js'
import { hetznerCommands } from '../../src/modules/providers/hetzner/customer.js'
import type { ManagementAction } from '../../src/modules/providers/customer.interface.js'

describe('explicit Hetzner customer commands and owning project', () => {
  it('uses distinct commands, allowlisted payloads and only the original project credential', async () => {
    const requests: Array<{ path: string; method: string; body: unknown; authorization: string | null }> = []
    const provider = createHetznerProvider({ enabled: true, orderingEnabled: true, displayName: 'Fixture', baseUrl: 'https://fixture.test/v1', accounts: [
      { id: 'alpha', label: 'alpha', enabled: true, state: 'active', priority: 1, apiToken: 'fixture-alpha' },
      { id: 'beta', label: 'beta', enabled: false, state: 'disabled', priority: 2, apiToken: 'fixture-beta' },
    ] }, { fetch: async (url, init) => {
      requests.push({ path: new URL(String(url)).pathname, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : null, authorization: new Headers(init?.headers).get('authorization') })
      return Response.json({ action: { id: 123, status: 'running' } })
    } })
    const input = { serverType: 'cx-fixture', upgradeDisk: true, image: '11', iso: '22', delete: false, rebuild: true, apiToken: 'must-not-forward', priceRial: 1 }
    for (const action of Object.keys(hetznerCommands) as ManagementAction[]) await provider.customer!.submit('beta:42', action, input)
    expect(requests.every(r => r.authorization === 'Bearer fixture-beta')).toBe(true)
    expect(requests.map(r => r.path)).toEqual(Object.entries(hetznerCommands).map(([action, command]) => action === 'delete' ? '/v1/servers/42' : `/v1/servers/42/actions/${command}`))
    expect(requests.find(r => r.method === 'DELETE')!.body).toBeNull()
    expect(requests.find(r => r.path.endsWith('/change_type'))!.body).toEqual({ server_type: 'cx-fixture', upgrade_disk: true })
    expect(requests.find(r => r.path.endsWith('/rebuild'))!.body).toEqual({ image: 11 })
    expect(JSON.stringify(requests)).not.toContain('must-not-forward')
    await expect(provider.customer!.submit('42', 'power_on', {})).rejects.toThrow(/Explicit owning project/)
    await expect(provider.customer!.submit('unknown:42', 'delete', {})).rejects.toThrow(/ownership/)
    expect(requests).toHaveLength(Object.keys(hetznerCommands).length)
  })
  it('recognizes absence only from an authenticated not_found response, never from denied access', async () => {
    let status = 403
    const provider = createHetznerProvider({ enabled: true, orderingEnabled: true, displayName: 'Fixture', baseUrl: 'https://fixture.test/v1', accounts: [
      { id: 'alpha', label: 'alpha', enabled: true, state: 'active', priority: 1, apiToken: 'fixture-alpha' },
    ] }, { fetch: async () => Response.json({ error: { code: status === 404 ? 'not_found' : 'forbidden' } }, { status }) })
    await expect(provider.customer!.absent('alpha:42')).rejects.toThrow()
    status = 404; expect(await provider.customer!.absent('alpha:42')).toBe(true)
  })
})

describe('Hetzner backups', () => {
  function fixture(server: object, page: object) {
    const fetcher = vi.fn<typeof fetch>(async url => Response.json(new URL(String(url)).pathname.endsWith('/images') ? page : { server }))
    const provider = createHetznerProvider({ enabled: true, orderingEnabled: true, displayName: 'Fixture', baseUrl: 'https://fixture.test/v1', accounts: [
      { id: 'alpha', label: 'alpha', enabled: true, state: 'active', priority: 1, apiToken: 'fixture-alpha' },
      { id: 'beta', label: 'beta', enabled: false, state: 'disabled', priority: 2, apiToken: 'fixture-beta' },
    ] }, { fetch: fetcher })
    return { backups: provider.customer!.backups!, fetcher }
  }

  const page = { meta: { pagination: { page: 1, next_page: null } } }
  const image = { id: 101, type: 'backup', status: 'available', bound_to: 42, created: '2026-12-01T00:00:00Z' }

  it('requests only the owning project and returns only its available backups bound to the exact server', async () => {
    const { backups, fetcher } = fixture({ id: 42, backup_window: '22-02' }, { ...page, images: [
      { ...image, description: 'private provider metadata' },
      { ...image, id: 102, created: '2026-12-02T00:00:00Z' },
      { ...image, id: 103, bound_to: 41, created_from: { id: 42 } },
      { ...image, id: 104, type: 'snapshot' },
      { ...image, id: 105, status: 'creating' },
      { ...image, id: 106, bound_to: null },
    ] })
    expect(await backups('beta:42')).toEqual({ state: 'enabled', windowUtc: '22-02', images: [
      { id: '102', createdAt: '2026-12-02T00:00:00.000Z' }, { id: '101', createdAt: '2026-12-01T00:00:00.000Z' },
    ] })
    expect(fetcher.mock.calls.map(([url, init]) => [String(url), init?.method, new Headers(init?.headers).get('authorization')])).toEqual([
      ['https://fixture.test/v1/servers/42', 'GET', 'Bearer fixture-beta'],
      ['https://fixture.test/v1/images?type=backup&bound_to=42&status=available&per_page=50&page=1', 'GET', 'Bearer fixture-beta'],
    ])
  })

  it.each([[null, 'disabled'], [undefined, 'unknown'], ['invalid', 'unknown']])('interprets provider window %s as %s', async (backup_window, state) => {
    const { backups } = fixture({ id: 42, backup_window }, { ...page, images: [] })
    await expect(backups('alpha:42')).resolves.toEqual({ state, windowUtc: null, images: [] })
  })

  it('rejects an unverified server before listing backups', async () => {
    const { backups, fetcher } = fixture({ id: 43 }, { ...page, images: [image] })
    await expect(backups('alpha:42')).rejects.toThrow(/different server/)
    await expect(backups('42')).rejects.toThrow(/owning project/)
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('does not treat an incomplete response or invalid backup metadata as an empty list', async () => {
    const incomplete = fixture({ id: 42 }, { images: [], meta: { pagination: { page: 1, next_page: 2 } } })
    await expect(incomplete.backups('alpha:42')).rejects.toThrow(/list could not be verified/)
    const invalid = fixture({ id: 42 }, { ...page, images: [{ ...image, created: 'unknown' }] })
    await expect(invalid.backups('alpha:42')).rejects.toThrow(/metadata could not be verified/)
  })
})
