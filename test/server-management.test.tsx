import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { toast } from 'react-toastify'
import { ServerDetailsPage } from '../src/pages/ServerDetailsPage'
import { ToastProvider } from '../src/components/ui/Toast'
import { OneTimePassword } from '../src/components/servers/ServerManagementControls'
// @ts-expect-error Synthetic JS fixtures shared with the loopback design preview.
import { detailServer, serverUxFixture } from './server-management-fixtures.mjs'
import type { ServerDetail } from '../src/lib/serverManagement'
import { formatFaDateTime } from '../src/lib/format'
import { AuthProvider } from '../src/auth/AuthContext'
import type { ServerBackups } from '../backend/src/contracts/server-backups'

let requests: Array<{ path: string; method: string; body: unknown; key?: string }>
let isoResponses: Response[]
let detail: ServerDetail
let backups: ServerBackups | undefined
let backupReadFailed: boolean
beforeEach(() => {
  requests = []
  isoResponses = []
  detail = structuredClone(detailServer)
  backups = undefined
  backupReadFailed = false
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const path = url.replace('/api', '')
    requests.push({ path, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined, key: new Headers(init?.headers).get('idempotency-key') ?? undefined })
    if (path.endsWith('/isos')) return isoResponses.shift() ?? Response.json({ data: [{ id: '41', name: 'debian-13.iso' }] })
    if (path.endsWith('/credentials/claim')) return Response.json({ data: { password: 'synthetic-operation-password', expiresAt: new Date(Date.now() + 60_000).toISOString() } })
    if (path === '/auth/operation-email/channels') return Response.json({ data: { email: 'f***@example.test', sms: null } })
    if (path === '/auth/operation-email/start') return Response.json({ data: { token: 'fixture-email-code', destination: 'f***@example.test', expiresIn: 300, resendAfter: 30 } })
    if (path.endsWith('/backups') && backupReadFailed) return Response.json({ error: { message: 'Provider error' } }, { status: 503 })
    if (path.endsWith('/backups') && backups) return Response.json({ data: backups })
    return Response.json(path.includes('/management') && (!init?.method || init.method === 'GET')
      ? { data: detail } : serverUxFixture(path.split('?')[0]))
  }))
})
afterEach(() => toast.dismiss())
function open(tab = 'overview') {
  return render(<MemoryRouter initialEntries={[`/servers/${detailServer.id}?tab=${tab}`]}><AuthProvider><ToastProvider><Routes><Route path="/servers/:id" element={<ServerDetailsPage />} /></Routes></ToastProvider></AuthProvider></MemoryRouter>)
}
describe('customer server management UI', () => {
  it('shows the live backup window and available restore points without any backup mutation', async () => {
    open('advanced')
    const list = await screen.findByRole('list', { name: 'نسخه‌های پشتیبان قابل بازیابی' })
    expect(screen.getByText('پشتیبان‌گیری خودکار:').textContent).toContain('فعال')
    expect(screen.getByText('22-02 UTC')).toBeTruthy()
    expect(list.querySelector('time')?.dateTime).toBe('2026-11-15T00:00:00.000Z')
    expect(screen.getByText(/فعال‌سازی، غیرفعال‌سازی و بازیابی در این پنل/)).toBeTruthy()
    expect(requests.filter(request => request.path.endsWith('/backups')).map(request => request.method)).toEqual(['GET'])
  })

  it.each([['disabled', 'غیرفعال'], ['unknown', 'نامشخص']] as const)('shows %s independently from an empty list of available backup copies', async (state, label) => {
    backups = { state, windowUtc: null, images: [] }
    open('storage')
    expect(await screen.findByText('هتزنر نسخهٔ آمادهٔ بازیابی گزارش نکرده است.')).toBeTruthy()
    expect(screen.getByText('پشتیبان‌گیری خودکار:').querySelector('strong')?.textContent).toBe(label)
  })

  it('offers a retry for provider errors without reporting an empty list or a disabled service', async () => {
    backupReadFailed = true
    open('storage')
    const retry = await screen.findByRole('button', { name: 'تلاش مجدد' })
    expect(screen.queryByText('هتزنر نسخهٔ آمادهٔ بازیابی گزارش نکرده است.')).toBeNull()
    expect(screen.queryByText('پشتیبان‌گیری خودکار:')).toBeNull()
    backupReadFailed = false
    fireEvent.click(retry)
    expect(await screen.findByRole('list', { name: 'نسخه‌های پشتیبان قابل بازیابی' })).toBeTruthy()
  })

  it('does not fetch backup metadata for terminated servers', async () => {
    detail.lifecycle = 'terminated'
    open('storage')
    await screen.findByRole('heading', { name: 'نسخهٔ پشتیبان (Backup)' })
    expect(requests.some(request => request.path.endsWith('/backups'))).toBe(false)
  })

  it('explains the Rescue boot window before submission and links the armed state to operations', async () => {
    detail.facts = { ...detail.facts!, rescueEnabled: false }
    open('network')
    fireEvent.click(await screen.findByRole('button', { name: 'فعال‌سازی حالت بازیابی' }))
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getByText(/ظرف ۶۰ دقیقه.*جداگانه راه‌اندازی مجدد/)).toBeTruthy()
    expect(requests.every(request => request.method === 'GET')).toBe(true)
    fireEvent.click(dialog.getByRole('button', { name: 'بستن' }))
    detail = { ...detail, facts: { ...detail.facts!, rescueEnabled: true } }
    act(() => window.dispatchEvent(new Event('server-lifecycle-changed')))
    expect(await screen.findByText(/آماده برای بوت بعدی در Rescue/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'تاریخچهٔ عملیات و راه‌اندازی مجدد' }))
    expect(await screen.findByRole('heading', { name: 'تاریخچه عملیات' })).toBeTruthy()
  })
  it('loads public ISO options on demand and confirms the exact disk without a restart', async () => {
    const user = userEvent.setup()
    detail.capabilities.iso = true
    open('network')
    const show = await screen.findByRole('button', { name: 'نمایش ISOهای سازگار' })
    expect(requests.some(request => request.path.endsWith('/isos'))).toBe(false)
    await user.click(show)
    const select = await screen.findByRole('combobox', { name: 'ISO عمومی سازگار' })
    const attach = screen.getByRole<HTMLButtonElement>('button', { name: 'اتصال ISO' })
    expect(attach.disabled).toBe(true)
    await user.selectOptions(select, '41')
    await user.click(attach)
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getByText('debian-13.iso (#41)')).toBeTruthy()
    expect(dialog.getByText(/هزینهٔ سرور طبق اشتراک ادامه دارد/)).toBeTruthy()
    const confirm = dialog.getByRole<HTMLButtonElement>('button', { name: 'تأیید اتصال ISO' })
    expect(confirm.disabled).toBe(true)
    await user.type(dialog.getByRole('textbox'), detail.name)
    await user.click(dialog.getByRole('checkbox'))
    await user.click(confirm)
    const writes = requests.filter(request => request.method !== 'GET')
    expect(writes).toHaveLength(1)
    expect(writes[0].body).toEqual({ action: 'attach_iso', hostname: detail.name, iso: '41', confirm: true })
    expect(writes[0].key).toBeTruthy()
  })
  it('recovers from unavailable and empty ISO lists and hides selection after attachment', async () => {
    detail.capabilities.iso = true
    isoResponses.push(Response.json({}, { status: 503 }), Response.json({ data: [] }))
    open('network')
    fireEvent.click(await screen.findByRole('button', { name: 'نمایش ISOهای سازگار' }))
    expect(await screen.findByText('دریافت فهرست ISO ناموفق بود.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'دریافت دوبارهٔ فهرست ISO' }))
    expect(await screen.findByText(/ISO عمومی سازگاری برای این سرور پیدا نشد/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'دریافت دوبارهٔ فهرست ISO' }))
    expect(await screen.findByRole('combobox', { name: 'ISO عمومی سازگار' })).toBeTruthy()
    detail = { ...detail, capabilities: { ...detail.capabilities, iso: false }, facts: { ...detail.facts!, isoId: '41' } }
    act(() => window.dispatchEvent(new Event('server-lifecycle-changed')))
    expect(await screen.findByRole('button', { name: 'قطع ISO متصل' })).toBeTruthy()
    expect(screen.queryByRole('combobox', { name: 'ISO عمومی سازگار' })).toBeNull()
    expect(requests.every(request => request.method === 'GET')).toBe(true)
  })
  it('requires a fresh confirmation if protection changes while the dialog is open', async () => {
    const user = userEvent.setup()
    open('network')
    await user.click(await screen.findByRole('button', { name: 'تغییر حفاظت حذف' }))
    const dialog = within(screen.getByRole('dialog'))
    await user.type(dialog.getByRole('textbox'), detail.name)
    await user.click(dialog.getByRole('checkbox'))
    detail = { ...detail, facts: { ...detail.facts!, protection: { delete: true, rebuild: false } } }
    act(() => window.dispatchEvent(new Event('server-lifecycle-changed')))
    await waitFor(() => expect(requests.filter(request => request.path.includes('/management'))).toHaveLength(2))
    await user.click(dialog.getByRole('button', { name: 'تأیید فعال‌سازی حفاظت حذف' }))
    expect(await dialog.findByText(/وضعیت حفاظت تغییر کرده یا قابل تأیید نیست/)).toBeTruthy()
    expect(requests.every(request => request.method === 'GET')).toBe(true)
  })

  it('uses recorded specifications for deleted overview without treating them as live data', async () => {
    detail.lifecycle = 'terminated'; detail.providerState = 'terminated'; detail.providerAvailable = false; detail.facts = null
    detail.cpu = '1 vCPU'; detail.ram = '1024 MB'; detail.disk = '20 GB'; detail.datacenter = 'hel1'; detail.serverType = 'cpx02'; detail.os = 'Debian 12'
    open()
    await screen.findByText(/مشخصات تاریخی \/ آخرین اطلاعات ثبت‌شده/)
    const card = (label: string) => screen.getByText(label).closest('article')!
    expect(card('پردازنده').textContent).toContain('1 vCPU')
    expect(card('حافظه رم').textContent).toContain('1024 MB')
    expect(card('دیسک').textContent).toContain('20 GB')
    expect(screen.getByText('موقعیت دیتاسنتر').nextElementSibling?.textContent).toBe('hel1')
    expect(screen.getByText('نوع سرور / سیستم‌عامل').nextElementSibling?.textContent).toBe('cpx02 / Debian 12')
    expect(card('ترافیک خروجی').textContent).toContain('در دسترس نیست')
    expect(screen.queryByRole('button', { name: /کپی آی‌پی/ })).toBeNull()
    expect(requests.every(request => request.method === 'GET')).toBe(true)
    expect(requests.some(request => request.path.includes('/metrics'))).toBe(false)
  })

  it('does not invent historical resources for a deleted server without recorded values', async () => {
    detail.lifecycle = 'terminated'; detail.providerAvailable = false; detail.facts = null
    detail.cpu = ''; detail.ram = ''; detail.disk = ''; detail.datacenter = ''; detail.serverType = ''; detail.os = ''
    open()
    await screen.findByText('اطلاعات فنی')
    for (const label of ['پردازنده', 'حافظه رم', 'دیسک']) expect(screen.getByText(label).closest('article')?.textContent).toContain('در دسترس نیست')
    expect(screen.getByText('موقعیت دیتاسنتر').nextElementSibling?.textContent).toBe('در دسترس نیست')
  })

  it.each(['delete', 'rebuild'] as const)('identifies enabling and disabling %s protection and submits only the intended flag', async flag => {
    const user = userEvent.setup()
    detail.facts!.protection = { delete: true, rebuild: true }
    open('network')
    await user.click(await screen.findByRole('button', { name: flag === 'delete' ? 'تغییر حفاظت حذف' : 'تغییر حفاظت Rebuild' }))
    const dialog = within(screen.getByRole('dialog'))
    const label = flag === 'delete' ? 'حذف' : 'نصب مجدد (Rebuild)'
    expect(dialog.getByRole('heading', { name: `غیرفعال‌سازی حفاظت ${label}` })).toBeTruthy()
    expect(dialog.getByText('وضعیت فعلی').nextElementSibling?.textContent).toBe('فعال')
    expect(dialog.getByText('وضعیت پس از تغییر').nextElementSibling?.textContent).toBe('غیرفعال')
    expect(dialog.getByText(/این تغییر به‌خودی‌خود/)).toBeTruthy()
    const confirm = dialog.getByRole<HTMLButtonElement>('button', { name: `تأیید غیرفعال‌سازی حفاظت ${label}` })
    expect(confirm.disabled).toBe(true)
    await user.type(dialog.getByRole('textbox'), 'wrong-name'); await user.click(dialog.getByRole('checkbox'))
    expect(confirm.disabled).toBe(true)
    await user.clear(dialog.getByRole('textbox')); await user.type(dialog.getByRole('textbox'), detail.name)
    expect(confirm.disabled).toBe(false)
    await user.click(confirm)
    await waitFor(() => expect(requests.filter(request => request.method === 'POST')).toHaveLength(1))
    expect(requests.find(request => request.method === 'POST')?.body).toEqual({ action: 'change_protection', hostname: detail.name, confirm: true, delete: flag !== 'delete', rebuild: flag !== 'rebuild' })
  })

  it.each(['delete', 'rebuild'] as const)('explains enabling %s protection without submitting on cancel', async flag => {
    detail.facts!.protection = { delete: false, rebuild: false }
    open('network')
    fireEvent.click(await screen.findByRole('button', { name: flag === 'delete' ? 'تغییر حفاظت حذف' : 'تغییر حفاظت Rebuild' }))
    const dialog = within(screen.getByRole('dialog'))
    const label = flag === 'delete' ? 'حذف' : 'نصب مجدد (Rebuild)'
    expect(dialog.getByRole('heading', { name: `فعال‌سازی حفاظت ${label}` })).toBeTruthy()
    expect(dialog.getByText('وضعیت فعلی').nextElementSibling?.textContent).toBe('غیرفعال')
    expect(dialog.getByText('وضعیت پس از تغییر').nextElementSibling?.textContent).toBe('فعال')
    expect(dialog.getByText(/این حفاظت مانع/)).toBeTruthy()
    fireEvent.click(dialog.getByRole('button', { name: 'انصراف' }))
    expect(requests.every(request => request.method === 'GET')).toBe(true)
  })

  it.each(['lifecycle', 'provider'])('skips live monitoring and retries for %s-confirmed deletion', async source => {
    if (source === 'lifecycle') detail.lifecycle = 'terminated'
    else detail.providerState = 'terminated'
    open('monitoring')
    expect(await screen.findByText('این سرور حذف شده است؛ مانیتورینگ زنده در دسترس نیست.')).toBeTruthy()
    expect(screen.queryByRole('combobox', { name: 'بازهٔ زمانی' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'دریافت مجدد' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'تلاش مجدد' })).toBeNull()
    expect(requests.some(request => request.path.includes('/metrics'))).toBe(false)
  })

  it.each([false, true])('shows server-validated disk outcomes and startup warning in quote and confirmation (expand=%s)', async upgradeDisk => {
    detail.providerState = 'suspended'
    detail.facts!.diskGb = 20
    const fallback = vi.mocked(fetch).getMockImplementation()!
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (String(url).endsWith('/resize-preview')) return Response.json({ data: {
        quoteId: 'quote-disk', serverType: 'CX33', upgradeDisk, currentDiskGb: 20, resultingDiskGb: upgradeDisk ? 80 : 20, powerAfterResize: 'may_start',
        currentPriceRial: 20000, priceRial: 30000, immediateChargeRial: 0, period: 'HOURLY', expiresAt: new Date(Date.now() + 60_000).toISOString(),
      } })
      return fallback(url, init)
    })
    open('resize')
    fireEvent.click(await screen.findByRole('button', { name: /CX33/ }))
    if (upgradeDisk) fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: 'بررسی قیمت و محدودیت‌ها' }))
    await screen.findByText('ظرفیت دیسک پس از تغییر')
    expect(screen.getByText('ظرفیت فعلی دیسک').nextElementSibling?.textContent).toBe('20 GB')
    expect(screen.getByText('ظرفیت دیسک پس از تغییر').nextElementSibling?.textContent).toBe(upgradeDisk ? '80 GB' : '20 GB')
    expect(screen.getByText(/سرور ممکن است پس از تغییر پلن روشن شود/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'تأیید تغییر پلن' }))
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getByText('ظرفیت فعلی دیسک').nextElementSibling?.textContent).toBe('20 GB')
    expect(dialog.getByText('ظرفیت دیسک پس از تغییر').nextElementSibling?.textContent).toBe(upgradeDisk ? '80 GB' : '20 GB')
    expect(dialog.getByText(upgradeDisk ? /افزایش ظرفیت دیسک دائمی است/ : /دیسک فعلی حفظ می‌شود/)).toBeTruthy()
    expect(dialog.getByText(/سرور ممکن است پس از تغییر پلن روشن شود/)).toBeTruthy()
    expect(requests.some(request => request.method === 'POST')).toBe(false)
  })

  it('labels credentials by operation and time, links Rescue to its panel, and never claims them automatically', async () => {
    detail.operations = [
      { id: 'rebuild-83', action: 'rebuild', status: 'confirmed', actionId: 83, createdAt: '2026-11-16T10:00:00Z', updatedAt: '2026-11-16T10:01:00Z', completedAt: '2026-11-16T10:01:00Z', message: null },
      { id: 'rescue-83', action: 'enable_rescue', status: 'confirmed', actionId: 84, createdAt: '2026-11-16T11:00:00Z', updatedAt: '2026-11-16T11:01:00Z', completedAt: '2026-11-16T11:01:00Z', message: null },
    ]
    detail.credentials = detail.operations.map(op => ({ operationId: op.id, claimedAt: null, acknowledgedAt: null }))
    open('access')
    const rebuild = await screen.findByRole('button', { name: /دریافت امن رمز — نصب مجدد سیستم‌عامل.*rebuild-83/ })
    const rescue = screen.getByRole('button', { name: /دریافت امن رمز Rescue.*rescue-83/ })
    expect(rebuild.getAttribute('aria-label')).toContain(formatFaDateTime(detail.operations[0].createdAt))
    expect(rescue.getAttribute('aria-label')).toContain(formatFaDateTime(detail.operations[1].createdAt))
    expect(requests.some(request => request.path.includes('/credentials/claim'))).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'امکانات پیشرفته' }))
    fireEvent.click(await screen.findByRole('button', { name: 'شبکه، حفاظت و بازیابی' }))
    expect(await screen.findByRole('button', { name: /دریافت امن رمز Rescue.*rescue-83/ })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /دریافت امن رمز — نصب مجدد/ })).toBeNull()
    expect(requests.every(request => request.method === 'GET')).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: /دریافت امن رمز Rescue.*rescue-83/ }))
    const dialog = within(screen.getByRole('dialog'))
    expect(dialog.getByText(/فعال‌سازی Rescue/)).toBeTruthy()
    expect(dialog.getByText('rescue-83')).toBeTruthy()
    expect(requests.some(request => request.path.includes('/credentials/claim'))).toBe(false)
    fireEvent.click(dialog.getByRole('button', { name: 'دریافت امن رمز', exact: true }))
    await waitFor(() => expect(requests.filter(request => request.path.endsWith('/credentials/claim'))).toHaveLength(1))
    expect(requests.find(request => request.path.endsWith('/credentials/claim'))?.body).toEqual({ operationId: 'rescue-83' })
  })

  it('shows observed startup in a confirmed resize result without attributing its initiator', async () => {
    detail.operations = [{ id: 'resize-81', action: 'resize', status: 'confirmed', actionId: 81, createdAt: '2026-11-16T10:00:00Z', updatedAt: '2026-11-16T10:01:00Z', completedAt: '2026-11-16T10:01:00Z', message: null,
      resize: { powerBefore: 'suspended', powerAfter: 'active', startedAfterResize: true } }]
    open('operations')
    expect(await screen.findByText(/روشن‌شدن سرور توسط ارائه‌دهنده مشاهده و ثبت شد/)).toBeTruthy()
    expect(requests.every(request => request.method === 'GET')).toBe(true)
  })

  it.each([
    ['confirmed lifecycle deletion', { lifecycle: 'terminated' }],
    ['provider-confirmed deletion with a cached ready lifecycle', { providerState: 'terminated' }],
    ['stopped future debits', { billing: { ...detailServer.billing, futureDebits: 'stopped' } }],
    ['cancelled subscription', { billing: { ...detailServer.billing, state: 'cancelled' } }],
    ['expired subscription', { billing: { ...detailServer.billing, state: 'expired' } }],
  ])('does not present a historical renewal date for %s', async (_label, overrides) => {
    Object.assign(detail, overrides)
    const original = structuredClone(detail)
    open()
    const renewal = await screen.findByText('تمدید بعدی')
    expect(renewal.nextElementSibling?.textContent).toBe('تمدید نمی‌شود')
    if (['cancelled', 'expired'].includes(detail.billing.state!)) expect(screen.getByText('پایان‌یافته')).toBeTruthy()
    expect(detail.billing.nextInvoiceAt).toBeTruthy() // Retain historical API data, without scheduling or changing anything.
    expect(detail).toEqual(original)
    expect(requests.every(request => request.method === 'GET')).toBe(true)
  })

  it.each(['active', 'grace', 'suspended'])('retains the scheduled date for a non-ended %s subscription', async state => {
    detail.billing.state = state
    open()
    const renewal = await screen.findByText('تمدید بعدی')
    expect(renewal.nextElementSibling?.textContent).toBe(formatFaDateTime(detail.billing.nextInvoiceAt!))
    expect(screen.queryByText('تمدید نمی‌شود')).toBeNull()
  })

  it('does not invent a renewal date when an active subscription has none', async () => {
    detail.billing.nextInvoiceAt = null
    open()
    const renewal = await screen.findByText('تمدید بعدی')
    expect(renewal.nextElementSibling?.textContent).toBe('در دسترس نیست')
  })

  it.each(['overview', 'network', 'operations'])('does not present historical addresses as active in a deleted server %s view', async tab => {
    detail.lifecycle = 'terminated'; detail.status = 'inactive'; detail.providerState = 'terminated'; detail.providerAvailable = false
    detail.ipv6 = '2001:db8::/64'
    detail.billing.state = 'cancelled'; detail.billing.futureDebits = 'stopped'
    detail.primaryIpv4 = { currentIp: detail.ip!, feeRial: 1000, balanceRial: 0, version: 'fixture', reason: 'سرور حذف شده', needsTopUp: false }
    detail.operations = [{ id: 'delete-op-51', action: 'delete', status: 'confirmed', actionId: 51,
      createdAt: '2026-11-14T00:00:00Z', updatedAt: '2026-11-14T00:01:00Z', completedAt: '2026-11-14T00:01:00Z', message: null }]
    if (tab === 'overview') detail.facts = null // Real deleted response: cached top-level IP remains.
    open(tab)
    expect((await screen.findAllByText('سرور حذف شده؛ آدرس فعال ندارد')).length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: /کپی آی‌پی/ })).toBeNull()
    for (const address of ['192.0.2.19', '2001:db8::/64', '10.0.1.2']) expect(screen.queryByText(address)).toBeNull()
    expect(screen.queryByRole('button', { name: 'اشتراک و هزینه' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'نمای کلی', exact: true }))
    expect(screen.getByText('صورت‌حساب و کیف پول')).toBeTruthy()
    expect(screen.getByText('وضعیت برداشت')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'عملیات', exact: true }))
    expect(await screen.findByText('تاریخچه عملیات')).toBeTruthy()
    expect(screen.getByText('delete-op-51')).toBeTruthy()
    expect(requests.every(request => request.method === 'GET')).toBe(true)
  })
  it('honors confirmed provider deletion even if a cached lifecycle is still ready', async () => {
    detail.providerState = 'terminated'
    open()
    expect((await screen.findAllByText('سرور حذف شده؛ آدرس فعال ندارد')).length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: /کپی آی‌پی/ })).toBeNull()
  })
  it('shows the IPv4 quote and downtime before submitting the confirmed fee once', async () => {
    const user = userEvent.setup()
    detail.primaryIpv4 = { currentIp: '192.0.2.10', feeRial: 1500000, version: 'default', balanceRial: 5000000, reason: null, needsTopUp: false }
    open('network')
    await user.click(await screen.findByRole('button', { name: 'درخواست تعویض IPv4 اصلی' }))
    const dialog = screen.getByRole('dialog')
    expect(dialog.textContent).toContain('خاموشی موقت')
    expect(dialog.textContent).toMatch(/۱۵۰[٬,]۰۰۰ تومان/)
    const confirm = screen.getByRole<HTMLButtonElement>('button', { name: 'تأیید تعویض IPv4 اصلی' })
    expect(confirm.disabled).toBe(true)
    await user.type(screen.getByRole('textbox'), detailServer.name)
    await user.click(screen.getByRole('checkbox'))
    await user.click(confirm)
    const submitted = requests.filter(request => request.method === 'POST')
    expect(submitted).toEqual([expect.objectContaining({ path: `/servers/${detailServer.id}/primary-ipv4`, key: expect.any(String),
      body: { currentIp: '192.0.2.10', version: 'default', feeRial: 1500000, hostname: detailServer.name, confirm: true } })])
  })
  it('explains insufficient IPv4 replacement funds and links to the wallet', async () => {
    detail.primaryIpv4 = { currentIp: '192.0.2.10', feeRial: 1500000, version: 'default', balanceRial: 0, reason: 'موجودی کافی نیست.', needsTopUp: true }
    open('network')
    expect(await screen.findByText('موجودی کافی نیست.')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'افزایش موجودی' }).getAttribute('href')).toBe('/wallet')
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'درخواست تعویض IPv4 اصلی' }).disabled).toBe(true)
  })
  it('shows real resource fields and keeps provider and customer price separate', async () => {
    open()
    await screen.findByText('اطلاعات فنی')
    expect(screen.getByText('preview-project:1001')).toBeTruthy()
    expect(screen.getByText('صورت‌حساب و کیف پول')).toBeTruthy()
    expect(screen.getByText(/نرخ خرید ثبت‌شدهٔ ارائه‌دهنده/)).toBeTruthy()
    expect(requests.every(request => request.method === 'GET')).toBe(true)
  })
  it('requires the exact server name and explicit acknowledgment before a destructive request', async () => {
    const user = userEvent.setup(), success = vi.spyOn(toast, 'success')
    open('settings')
    await user.click(await screen.findByRole('button', { name: 'حذف دائمی سرور' }))
    const confirm = screen.getByRole('button', { name: 'تأیید حذف دائمی سرور' }) as HTMLButtonElement
    expect(confirm.disabled).toBe(true)
    await user.type(screen.getByRole('textbox'), 'wrong-server')
    await user.click(screen.getByRole('checkbox'))
    expect(confirm.disabled).toBe(true)
    expect(requests.filter(request => request.method === 'POST')).toHaveLength(0)
    await user.clear(screen.getByRole('textbox')); await user.type(screen.getByRole('textbox'), detailServer.name)
    await user.click(confirm)
    await user.click(await screen.findByRole('button', { name: 'ارسال کد به ایمیل' }))
    expect(requests.some(request => request.method === 'POST' && request.path.endsWith('/management/actions'))).toBe(false)
    await user.type(await screen.findByLabelText('کد تأیید ایمیل'), '123456')
    await user.click(screen.getByRole('button', { name: 'تأیید کد و ادامه' }))
    const submitted = () => requests.filter(request => request.method === 'POST' && request.path.endsWith('/management/actions'))
    await waitFor(() => expect(submitted()).toHaveLength(1))
    expect(submitted()[0]).toMatchObject({ body: { action: 'delete', hostname: detailServer.name, confirm: true }, key: expect.any(String) })
    expect(success).not.toHaveBeenCalled(); success.mockRestore()
  })
  it('offers deletion only at the end of Overview, including old Settings links', async () => {
    open('settings')
    const button = { name: 'حذف دائمی سرور', exact: true }
    expect(await screen.findAllByRole('button', button)).toHaveLength(1)
    const navigation = within(screen.getByRole('navigation', { name: 'مدیریت سرور' }))
    for (const name of ['مانیتورینگ', 'عملیات', 'تغییر پلن', 'سیستم‌عامل و دسترسی', 'کنسول']) {
      fireEvent.click(navigation.getByRole('button', { name, exact: true }))
      expect(screen.queryByRole('button', button)).toBeNull()
    }
    expect(navigation.queryByRole('button', { name: 'تنظیمات' })).toBeNull()
    fireEvent.click(navigation.getByRole('button', { name: 'نمای کلی' }))
    expect(screen.getAllByRole('button', button)).toHaveLength(1)
    expect(requests.every(request => request.method === 'GET')).toBe(true)
  })
  it('renders separate soft and forced power actions and leaves existing password retrieval unavailable', async () => {
    open('operations')
    expect(await screen.findByRole('button', { name: 'خاموشی نرم (ACPI)' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'خاموشی اجباری' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'سیستم‌عامل و دسترسی' }))
    expect(await screen.findByText(/رمز فعلی قابل بازیابی نیست/)).toBeTruthy()
    expect(screen.queryByText('نمایش رمز فعلی')).toBeNull()
  })
  it('explains an unresolved shutdown beside both controls and rechecks eligibility without submitting an action', async () => {
    detail.accessEligibility = { rebuild: 'operation_pending', resetPassword: 'operation_pending' }
    detail.operations = [{ id: 'pending-shutdown', action: 'power_off', status: 'outcome_unknown', actionId: null,
      createdAt: '2026-11-14T00:00:00.000Z', updatedAt: '2026-11-14T00:00:00.000Z', completedAt: null, message: null }]
    open('access')
    const password = await screen.findByRole<HTMLButtonElement>('button', { name: 'بازنشانی رمز عبور' })
    const images = screen.getByRole<HTMLSelectElement>('combobox', { name: 'تصویر سیستم‌عامل مجاز' })
    expect(password.disabled).toBe(true)
    expect(images.disabled).toBe(true)
    expect(document.getElementById(password.getAttribute('aria-describedby')!)?.textContent).toContain('خاموشی اجباری')
    expect(document.getElementById(images.getAttribute('aria-describedby')!)?.textContent).toContain('خاموشی اجباری')
    expect(requests.some(request => request.path.endsWith('/images'))).toBe(false)
    fireEvent.click(screen.getAllByRole('button', { name: 'مشاهدهٔ عملیات' })[0])
    expect(screen.getByText('تاریخچه عملیات')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'سیستم‌عامل و دسترسی' }))
    detail = { ...detail, accessEligibility: { rebuild: null, resetPassword: null }, operations: [] }
    fireEvent.click(screen.getAllByRole('button', { name: 'بررسی دوبارهٔ وضعیت' })[0])
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: 'بازنشانی رمز عبور' }).disabled).toBe(false))
    await waitFor(() => expect(screen.getByRole<HTMLSelectElement>('combobox').disabled).toBe(false))
    expect(requests.some(request => request.path.endsWith('/management?refresh=1'))).toBe(true)
    expect(requests.every(request => request.method === 'GET')).toBe(true)
  })
  it('blocks only rebuild when protection is on and retains the data-loss confirmation when it is off', async () => {
    detail.accessEligibility = { rebuild: 'rebuild_protected', resetPassword: null }
    open('access')
    expect(await screen.findByText(/حفاظت نصب مجدد .* فعال است/)).toBeTruthy()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'بازنشانی رمز عبور' }).disabled).toBe(false)
    expect(screen.getByRole<HTMLSelectElement>('combobox').disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'مشاهدهٔ حفاظت سرور' }))
    expect(screen.getByRole('button', { name: 'تغییر حفاظت Rebuild' })).toBeTruthy()
    detail = { ...detail, accessEligibility: { rebuild: null, resetPassword: null } }
    fireEvent.click(screen.getByRole('button', { name: 'بروزرسانی' }))
    fireEvent.click(screen.getByRole('button', { name: 'سیستم‌عامل و دسترسی' }))
    await screen.findByRole('option', { name: 'Ubuntu 24.04' })
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '11' } })
    fireEvent.click(screen.getByRole('button', { name: 'نصب مجدد و حذف داده‌ها' }))
    expect(screen.getByText(/این عملیات داده‌های دیسک سرور را از بین می‌برد/)).toBeTruthy()
    expect(within(screen.getByRole('dialog')).getByText('Ubuntu 24.04')).toBeTruthy()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'تأیید نصب مجدد سیستم‌عامل' }).disabled).toBe(true)
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'انصراف' }))
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '12' } })
    fireEvent.click(screen.getByRole('button', { name: 'نصب مجدد و حذف داده‌ها' }))
    expect(within(screen.getByRole('dialog')).getByText('Debian 12')).toBeTruthy()
  })
  it('offers support for provider access denial and does not promise a password reset', async () => {
    detail.accessEligibility = { rebuild: 'provider_access_denied', resetPassword: 'provider_access_denied' }
    detail.providerAvailable = false
    open('access')
    expect(await screen.findAllByText(/دسترسی به سرور در پروژهٔ ارائه‌دهنده تأیید نشد/)).toHaveLength(2)
    expect(screen.getAllByRole('link', { name: 'پشتیبانی' })[0].getAttribute('href')).toBe('/tickets')
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'بازنشانی رمز عبور' }).disabled).toBe(true)
    expect(screen.queryByText(/می‌توانید رمز را بازنشانی کنید/)).toBeNull()
  })
  it('honors individual capabilities when the response predates the eligibility fields', async () => {
    detail.capabilities.resetPassword = false
    open('access')
    expect(await screen.findByText(/از این عملیات پشتیبانی نمی‌کند/)).toBeTruthy()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'بازنشانی رمز عبور' }).disabled).toBe(true)
    await waitFor(() => expect(screen.getByRole<HTMLSelectElement>('combobox').disabled).toBe(false))
  })
  it('rechecks the blocking shutdown from Resize, then offers a plan and price after confirmed power off', async () => {
    const shutdown = { id: 'shutdown-27', action: 'power_off', status: 'outcome_unknown', actionId: 27,
      createdAt: '2026-11-14T00:00:00Z', updatedAt: '2026-11-14T00:00:00Z', completedAt: null, message: null } as const
    detail.operations = [shutdown]
    detail.resizeBlock = 'operation_pending'
    const fallback = vi.mocked(fetch).getMockImplementation()!
    let checkCount = 0
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      const path = String(url)
      if (path.endsWith('/operations/shutdown-27/recheck')) {
        expect(init?.method).toBe('POST')
        if (++checkCount === 1) return Response.json({ data: { operation: shutdown, checkFailed: false } })
        const confirmed = { ...shutdown, status: 'confirmed' as const, completedAt: new Date().toISOString() }
        detail = { ...detail, providerState: 'suspended', resizeBlock: null, operations: [confirmed] }
        return Response.json({ data: { operation: confirmed, checkFailed: false } })
      }
      if (path.endsWith('/resize-preview')) return Response.json({ data: { quoteId: 'fixture', upgradeDisk: false,
        currentDiskGb: 40, resultingDiskGb: 40, powerAfterResize: 'may_start', serverType: 'CX33',
        currentPriceRial: 20000, priceRial: 30000, immediateChargeRial: 0, period: 'HOURLY', expiresAt: new Date(Date.now() + 60_000).toISOString() } })
      return fallback(url, init)
    })
    open('resize')
    expect(await screen.findByText(/تا روشن شدن نتیجهٔ «خاموشی اجباری»/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /CX33/ })).toBeNull()
    expect(screen.queryByRole('button', { name: 'رفتن به عملیات برق' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'مشاهدهٔ عملیات' }))
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'خاموشی اجباری' }).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'بررسی نتیجهٔ عملیات' }))
    expect(await screen.findByText(/نتیجه هنوز نهایی نشده است/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'تغییر پلن' }))
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: 'بررسی نتیجهٔ عملیات' }).disabled).toBe(false))
    fireEvent.click(screen.getByRole('button', { name: 'بررسی نتیجهٔ عملیات' }))
    expect(await screen.findByText('ارائه‌دهنده انجام عملیات را تأیید کرد.')).toBeTruthy()
    const plan = await screen.findByRole<HTMLButtonElement>('button', { name: /CX33/ })
    await waitFor(() => expect(plan.disabled).toBe(false))
    fireEvent.click(plan)
    fireEvent.click(screen.getByRole('button', { name: 'بررسی قیمت و محدودیت‌ها' }))
    expect(await screen.findByText(/قیمت قبل/)).toBeTruthy()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'تأیید تغییر پلن' }).disabled).toBe(false)
    expect(checkCount).toBe(2)
  })
  it('uses actual metric series and keeps unsupported shared-project mutations out of the UI', async () => {
    open('monitoring')
    expect(await screen.findByRole('img', { name: /نمودار مصرف پردازنده/ })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'امکانات پیشرفته' }))
    expect(await screen.findByText(/ساخت و بازیابی در این پنل در دسترس نیست/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'ساخت اسنپ‌شات' })).toBeNull()
  })
  it('routes a console blocked by a prior operation to the operation history', async () => {
    detail.capabilities.console = true
    detail.consoleBlock = 'operation_pending'
    detail.operations = [{ id: 'pending-shutdown', action: 'power_off', status: 'outcome_unknown', actionId: null,
      createdAt: '2026-11-14T00:00:00Z', updatedAt: '2026-11-14T00:00:00Z', completedAt: null, message: null }]
    open('console')
    expect((await screen.findByRole<HTMLButtonElement>('button', { name: 'ایجاد نشست موقت' })).disabled).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'پایان نشست' }).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'مشاهدهٔ عملیات' }))
    expect(screen.getByRole('button', { name: 'بررسی نتیجهٔ عملیات' })).toBeTruthy()
  })
  it('does not reveal a delayed one-time credential after the tab becomes hidden', async () => {
    let resolve: (value: Response) => void = () => undefined
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(done => { resolve = done })))
    const close = vi.fn()
    render(<OneTimePassword server={detailServer} operationId="fixture-operation" onClose={close} />)
    fireEvent.click(screen.getByRole('button', { name: 'دریافت امن رمز' }))
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    await act(async () => resolve(Response.json({ data: { password: 'Fixture-no-hidden-reveal!', expiresAt: new Date(Date.now() + 60000).toISOString() } })))
    await waitFor(() => expect(close).toHaveBeenCalled())
    expect(screen.queryByText('Fixture-no-hidden-reveal!')).toBeNull()
    vi.restoreAllMocks()
  })
})
