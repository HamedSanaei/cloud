import { describe, expect, it, vi } from 'vitest'
import type { HetznerConfig } from '../../src/config.js'
import { inspectWindowsMedia } from '../../src/modules/providers/hetzner/windows-media.js'

const config: HetznerConfig = { enabled: true, orderingEnabled: false, baseUrl: 'https://fixture.test/v1', displayName: 'Fixture',
  accounts: ['other', 'selected'].map((id, priority) => ({ id, label: id, apiToken: `fixture-${id}`, priority, enabled: true, state: 'active' })) }

function provider({ architecture = 'x86' as string | null, omitWindows = false, detail = {}, detailStatus = 200,
  omitPagination = false, usableLocation = true, priceCurrency = 'EUR' } = {}) {
  const windows = { id: 22, name: 'windows-fixture', description: 'Private ISO fixture-selected', architecture, type: 'private' }
  const virtio = { id: 11, name: 'virtio-win', description: 'VirtIO', architecture: 'x86', type: 'public' }
  const pagination = (page: number, next_page: number | null) => ({ meta: { pagination: { page, per_page: 50, next_page } } })
  const plan = { name: 'cx33', architecture: 'x86', cores: 4, memory: 8, disk: 80,
    locations: [{ name: 'hel1', available: usableLocation }, { name: 'nbg1', available: true, deprecation: { unavailable_after: '2027-01-01' } },
      { name: 'fsn1', available: true }],
    prices: [{ location: 'hel1', currency: priceCurrency, price_hourly: { gross: '0.0100' } },
      { location: 'fsn1', price_hourly: { gross: '0.03' } }, { location: 'nbg1', price_hourly: { gross: '0.02' } }],
  }
  return vi.fn<typeof fetch>(async (url, init) => {
    expect(init?.method).toBe('GET')
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-selected')
    const request = new URL(String(url))
    expect(request.origin).toBe('https://fixture.test')
    if (request.pathname === '/v1/server_types') return Response.json({
      server_types: [plan, { ...plan, name: 'cax21', architecture: 'arm' }, { ...plan, name: 'cx23', disk: 20 },
        { ...plan, name: 'cpx22', memory: 2 }, { ...plan, name: 'ccx23-unverified' }], ...pagination(1, null),
    })
    if (request.pathname === '/v1/pricing') return Response.json({ pricing: { currency: 'EUR', primary_ips: [{ type: 'ipv4', prices: [
      { location: 'hel1', price_hourly: { gross: '0.0010' } }, { location: 'nbg1', price_hourly: { gross: '0.0010' } },
    ] }] } })
    if (request.pathname === '/v1/isos/11') return Response.json({ iso: virtio })
    if (request.pathname === '/v1/isos/22') return detailStatus === 200 ? Response.json({ iso: { ...windows, ...detail } })
      : Response.json({ error: { code: detailStatus === 404 ? 'not_found' : 'forbidden' } }, { status: detailStatus })
    expect(request.pathname).toBe('/v1/isos')
    if (request.searchParams.get('page') === '1') return Response.json({
      isos: [virtio], ...pagination(1, 2),
    })
    return Response.json({ isos: omitWindows ? [] : [windows], ...(omitPagination ? {} : pagination(2, null)) })
  })
}

describe('Hetzner Windows media readiness spike', () => {
  it('uses only the selected project, verifies both media IDs and reports eligible regional prices', async () => {
    const fetcher = provider()
    const result = await inspectWindowsMedia(config, 'selected', { windows: 22, virtio: 11 }, fetcher)
    expect(fetcher.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(expect.arrayContaining(['/v1/isos/11', '/v1/isos/22']))
    expect(fetcher).toHaveBeenCalledTimes(6)
    expect(result).toMatchObject({ catalogStatus: 'catalog_match', salesReadiness: 'no_go_pending_licensed_installation_test',
      selectedIsoIds: { windows: 22, virtio: 11 },
      isos: [{ id: 11, type: 'public' }, { id: 22, type: 'private', description: 'Private ISO [redacted]' }] })
    expect(result.x86PlanCandidates).toEqual([{ name: 'cx33', location: 'hel1', cores: 4, memoryGiB: 8, diskGb: 80,
      currency: 'EUR', computeHourlyGross: '0.01', ipv4HourlyGross: '0.001' }])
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

  it('returns needs_review for a null architecture, a new-style deprecation or an ISO that disappeared', async () => {
    const selection = { windows: 22, virtio: 11 }
    await expect(inspectWindowsMedia(config, 'selected', selection, provider({ architecture: null })))
      .resolves.toMatchObject({ catalogStatus: 'needs_review', blockedReasons: [expect.stringContaining('architecture')] })
    await expect(inspectWindowsMedia(config, 'selected', selection, provider({ detail: { deprecation: { unavailable_after: '2027-01-01' } } })))
      .resolves.toMatchObject({ catalogStatus: 'needs_review', blockedReasons: [expect.stringContaining('availability')] })
    await expect(inspectWindowsMedia(config, 'selected', selection, provider({ detailStatus: 404 })))
      .resolves.toMatchObject({ catalogStatus: 'needs_review', blockedReasons: [expect.stringContaining('no longer visible')] })
  })

  it('rejects incomplete pagination, mismatched detail IDs and forbidden project reads', async () => {
    const selection = { windows: 22, virtio: 11 }
    await expect(inspectWindowsMedia(config, 'selected', selection, provider({ omitPagination: true }))).rejects.toThrow('pagination evidence')
    await expect(inspectWindowsMedia(config, 'selected', selection, provider({ detail: { id: 23 } }))).rejects.toThrow('requested ISO identity')
    await expect(inspectWindowsMedia(config, 'selected', selection, provider({ detailStatus: 403 }))).rejects.toMatchObject({ httpStatus: 403 })
  })

  it('keeps discovery read-only and refuses to use one media ID for both roles', async () => {
    const fetcher = provider()
    await expect(inspectWindowsMedia(config, 'selected', { windows: 22, virtio: 22 }, fetcher))
      .resolves.toMatchObject({ catalogStatus: 'needs_review', selectedIsoIds: null })
    expect(fetcher.mock.calls.map(([url]) => new URL(String(url)).pathname)).not.toContain('/v1/isos/22')
  })

  it.each([{ usableLocation: false }, { priceCurrency: 'USD' }])('requires a currently available location with comparable prices (%j)', async options => {
    await expect(inspectWindowsMedia(config, 'selected', { windows: 22, virtio: 11 }, provider(options)))
      .resolves.toMatchObject({ catalogStatus: 'needs_review', x86PlanCandidates: [] })
  })
})
