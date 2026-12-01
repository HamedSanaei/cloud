import { describe, expect, it, vi } from 'vitest'
import type { HetznerConfig } from '../../src/config.js'
import { inspectWindowsMedia } from '../../src/modules/providers/hetzner/windows-media.js'

const config: HetznerConfig = { enabled: true, orderingEnabled: false, baseUrl: 'https://fixture.test/v1', displayName: 'Fixture',
  accounts: ['other', 'selected'].map((id, priority) => ({ id, label: id, apiToken: `fixture-${id}`, priority, enabled: true, state: 'active' })) }

function provider({ architecture = 'x86', omitWindows = false } = {}) {
  return vi.fn<typeof fetch>(async (url, init) => {
    expect(init?.method).toBe('GET')
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-selected')
    const request = new URL(String(url))
    expect(request.origin).toBe('https://fixture.test')
    if (request.pathname === '/v1/server_types') return Response.json({
      server_types: [{ name: 'cx33', architecture: 'x86', cores: 4, memory: 8, disk: 80 }, { name: 'cax21', architecture: 'arm' }],
    })
    expect(request.pathname).toBe('/v1/isos')
    if (request.searchParams.get('page') === '1') return Response.json({
      isos: [{ id: 11, name: 'virtio-win', description: 'VirtIO', architecture: 'x86', type: 'public' }],
      meta: { pagination: { next_page: 2 } },
    })
    return Response.json({ isos: omitWindows ? [] : [
      { id: 22, name: 'windows-fixture', description: 'Private ISO fixture-selected', architecture, type: 'private' },
    ] })
  })
}

describe('Hetzner Windows media readiness spike', () => {
  it('uses only the selected project and paginates media without opening sales', async () => {
    const fetcher = provider()
    const result = await inspectWindowsMedia(config, 'selected', { windows: 22, virtio: 11 }, fetcher)
    expect(fetcher).toHaveBeenCalledTimes(3)
    expect(result).toMatchObject({ catalogStatus: 'catalog_match', salesReadiness: 'no_go_pending_licensed_installation_test',
      x86PlanCandidates: [{ name: 'cx33' }], isos: [{ id: 11, type: 'public' }, { id: 22, type: 'private', description: 'Private ISO [redacted]' }] })
  })

  it('blocks missing media, ARM media and unknown project selection', async () => {
    const selection = { windows: 22, virtio: 11 }
    expect((await inspectWindowsMedia(config, 'selected', selection, provider({ omitWindows: true }))).catalogStatus).toBe('needs_review')
    expect((await inspectWindowsMedia(config, 'selected', selection, provider({ architecture: 'arm' }))).blockedReasons)
      .toContain('ISO 22 is incompatible with x86.')
    const fetcher = provider()
    await expect(inspectWindowsMedia(config, 'unconfigured', selection, fetcher)).rejects.toThrow('no usable credential')
    expect(fetcher).not.toHaveBeenCalled()
  })
})
