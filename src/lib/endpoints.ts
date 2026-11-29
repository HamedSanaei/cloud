import { apiDelete, apiGet, apiPatch, apiPost, apiPut, isApiConfigured } from './apiClient'
import { platformGet, platformPost } from './platformClient'
import { operationHeaders, type EmailProof, type OperationIntent } from './operationEmail'
import type { HistoryFilters, HistoryPage } from '../hooks/useCustomerHistory'
import type {
  AppNotification,
  ChargeRequest,
  CreateServerPayload,
  CreateTicketPayload,
  DashboardSummary,
  Domain,
  DomainAvailability,
  DomainOrder,
  Invoice,
  IpAddress,
  Paginated,
  Profile,
  Server,
  Session,
  StorefrontCatalog,
  Ticket,
  TicketSummary,
  TrafficPackage,
  Transaction,
  Wallet,
  WalletSummary,
  ServerTracking,
} from './types'

function unwrapList<T>(payload: unknown): T[] {
  if (Array.isArray(payload)) return payload as T[]
  if (payload && typeof payload === 'object') {
    const record = payload as Record<string, unknown>
    if (Array.isArray(record.items)) return record.items as T[]
    if (Array.isArray(record.data)) return record.data as T[]
    if (Array.isArray(record.results)) return record.results as T[]
  }
  return []
}

function unwrapOne<T>(payload: unknown, fallback: T): T {
  if (payload && typeof payload === 'object' && 'data' in (payload as Record<string, unknown>)) {
    return (payload as { data: T }).data ?? fallback
  }
  return (payload as T) ?? fallback
}

const EMPTY_SUMMARY: DashboardSummary = {
  activeServers: 0,
  ips: 0,
  domains: 0,
  trafficPackages: 0,
  openTickets: 0,
  unpaidInvoices: 0,
  walletBalance: 0,
}

const noApi = () => !isApiConfigured()

// --- Dashboard / overview -------------------------------------------------

export async function getDashboardSummary(): Promise<DashboardSummary> {
  if (noApi()) return EMPTY_SUMMARY
  const payload = await apiGet<DashboardSummary | { data: DashboardSummary }>('/dashboard/summary')
  return unwrapOne(payload, EMPTY_SUMMARY)
}

export async function getRecentServers(): Promise<Server[]> {
  if (noApi()) return []
  const payload = await apiGet<Paginated<Server> | Server[]>('/servers?limit=5')
  return unwrapList<Server>(payload).slice(0, 5)
}

export async function getRecentTickets(): Promise<Ticket[]> {
  if (noApi()) return []
  const payload = await apiGet<Paginated<Ticket> | Ticket[]>('/tickets?limit=5')
  return unwrapList<Ticket>(payload).slice(0, 5)
}

export async function getWalletSummary(): Promise<WalletSummary> {
  if (noApi()) {
    return { totalBalance: 0, wallets: 0, defaultWallet: 'پیش‌فرض', connectedProducts: 0 }
  }
  const payload = await apiGet<WalletSummary | { data: WalletSummary }>('/wallets/summary')
  return unwrapOne(payload, { totalBalance: 0, wallets: 0, defaultWallet: 'پیش‌فرض', connectedProducts: 0 })
}

export async function getNotifications() {
  if (noApi()) return { items: [], unreadCount: 0 }
  const payload = await apiGet<{ data: AppNotification[]; unreadCount?: number }>('/notifications')
  const items = unwrapList<AppNotification>(payload)
  return { items, unreadCount: payload.unreadCount ?? items.filter(item => !item.read).length }
}

export async function markNotificationsRead(ids?: string[]): Promise<void> {
  await apiPatch('/notifications/read', ids ? { ids } : { all: true })
}

// --- Servers / IPs / traffic / domains ------------------------------------

export async function listServers(): Promise<Server[]> {
  if (noApi()) return []
  const payload = await apiGet<Paginated<Server> | Server[]>('/servers')
  return unwrapList<Server>(payload)
}

export async function searchServerOrders(reference: string): Promise<Server[]> {
  if (noApi()) return []
  return (await apiGet<{ data: Server[] }>(`/servers/provisioning/search?${new URLSearchParams({ reference })}`)).data
}

export async function getServerTracking(tracking: ServerTracking, signal?: AbortSignal): Promise<Server> {
  const path = tracking.source === 'platform' ? `platform/${tracking.serverId}` : tracking.orderId
  return (await apiGet<{ data: Server }>(`/servers/provisioning/${encodeURIComponent(path ?? '').replace('%2F', '/')}`, { signal })).data
}

export async function findCheckoutOrder(key: string): Promise<Server | null> {
  return (await apiGet<{ data: Server | null }>(`/servers/provisioning/by-request/${encodeURIComponent(key)}`)).data
}

export async function changeServerPower(serverId: string, action: 'power-on' | 'power-off'): Promise<void> {
  if (noApi()) throw new Error('اتصال به کنترل سرور پیکربندی نشده است.')
  await apiPost(`/servers/${encodeURIComponent(serverId)}/actions/${action}`, {})
}

export async function getStorefrontCatalog(): Promise<StorefrontCatalog> {
  if (noApi()) throw new Error('اتصال به سرویس کاتالوگ پیکربندی نشده است.')
  const payload = await apiGet<{ data: StorefrontCatalog }>('/catalog/storefront', { timeoutMs: 50000, cache: 'no-store' })
  return payload.data
}

function serverCreationBody(payload: CreateServerPayload) {
  const { idempotencyKey: _key, pricing, ...body } = payload
  return pricing ? { offerId: payload.offerId, image: payload.os, ...pricing } : body
}

export function serverCreateIntent(payload: CreateServerPayload & { idempotencyKey: string }): OperationIntent {
  const body = serverCreationBody(payload)
  return { key: payload.idempotencyKey, action: payload.pricing ? 'platform_order' : 'create',
    payload: payload.pricing ? { path: '/orders', method: 'POST', body } : body }
}

export async function createServer(payload: CreateServerPayload, proof?: EmailProof): Promise<Server> {
  if (noApi()) throw new Error('اتصال به سرویس ایجاد سرور پیکربندی نشده است.')
  const body = serverCreationBody(payload)
  if (payload.pricing) {
    const result = await platformPost<{ serverId: string }>('/orders', body, payload.idempotencyKey, proof)
    if (!result.serverId) throw new Error('پاسخ ثبت سفارش معتبر نیست؛ پیش از تکرار، وضعیت سرورها را بررسی کنید.')
    return { id: result.serverId, platformServerId: result.serverId, name: payload.name, status: 'building', datacenter: '', cpu: '', ram: '', disk: '', os: payload.os,
      lifecycle: 'queued', tracking: { source: 'platform', reference: result.serverId, serverId: result.serverId, orderId: null, operationId: null,
        state: 'queued', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
      power: { canPowerOn: false, canPowerOff: false, canReboot: false, billingBlocked: false, requiredBalanceToman: null, pendingAction: null } }
  }
  const created = await apiPost<Server | { data: Server }>('/servers', body, {
    headers: { ...(payload.idempotencyKey ? { 'idempotency-key': payload.idempotencyKey } : {}), ...operationHeaders(proof) },
  })
  const server = 'data' in created ? created.data : created
  if (!server?.id) throw new Error('پاسخ سرویس ایجاد سرور معتبر نیست.')
  return server
}

export async function getOfferImages(offerId: string): Promise<Array<{ id: string; label: string; family?: string }>> {
  const images = await platformGet<Array<{ id: string; name: string }>>(`/offers/${encodeURIComponent(offerId)}/images`)
  return images.map(image => ({ id: image.id, label: image.name }))
}

export interface InfrastructureCapabilities {
  ips: { enabled: boolean; reason?: string; purchasePlanned?: boolean }
  trafficPackages: { enabled: boolean; reason?: string; planned?: boolean }
  domains?: { enabled: boolean; reason?: string; planned?: boolean }
}

export async function getInfrastructureCapabilities(): Promise<InfrastructureCapabilities> {
  if (noApi()) throw new Error('اتصال سرویس خرید پیکربندی نشده است.')
  return (await apiGet<{ data: InfrastructureCapabilities }>('/infrastructure/capabilities')).data
}

export async function listIps(): Promise<IpAddress[]> {
  if (noApi()) return []
  const payload = await apiGet<Paginated<IpAddress> | IpAddress[]>('/ips')
  return unwrapList<IpAddress>(payload)
}

export async function buyIp(): Promise<IpAddress> {
  return unwrapOne(await apiPost<IpAddress | { data: IpAddress }>('/ips', {}), {
    id: `ip-${Date.now()}`,
    address: '',
    version: 'IPv4',
    status: 'reserved',
    datacenter: '',
  })
}

export async function listTrafficPackages(): Promise<TrafficPackage[]> {
  if (noApi()) return []
  const payload = await apiGet<Paginated<TrafficPackage> | TrafficPackage[]>('/traffic-packages')
  return unwrapList<TrafficPackage>(payload)
}

export async function buyTrafficPackage(): Promise<TrafficPackage> {
  return unwrapOne(await apiPost<TrafficPackage | { data: TrafficPackage }>('/traffic-packages', {}), {
    id: `pkg-${Date.now()}`,
    name: '',
    connectedServers: 0,
    downloadGb: 0,
    uploadGb: 0,
    status: 'pending',
  })
}

export async function listDomains(): Promise<Domain[]> {
  if (noApi()) return []
  const payload = await apiGet<Paginated<Domain> | Domain[]>('/domains')
  return unwrapList<Domain>(payload)
}

export async function listDomainOrders(): Promise<DomainOrder[]> {
  if (noApi()) return []
  const payload = await apiGet<Paginated<DomainOrder> | DomainOrder[]>('/domains/orders')
  return unwrapList<DomainOrder>(payload)
}

export async function checkDomainAvailability(domain: string): Promise<DomainAvailability> {
  const payload = await apiGet<DomainAvailability | { data: DomainAvailability }>(
    `/domains/availability?domain=${encodeURIComponent(domain)}`,
  )
  return unwrapOne(payload, { domain, available: false, pricePerYear: 0 })
}

export async function registerDomain(payload: { domain: string; periodYears: number; walletId?: string }): Promise<DomainOrder> {
  return unwrapOne(await apiPost<DomainOrder | { data: DomainOrder }>('/domains', payload), {
    id: `order-${Date.now()}`,
    domain: payload.domain,
    status: 'pending',
  })
}

export async function transferDomain(domain: string): Promise<void> {
  await apiPost('/domains/transfer', { domain })
}

// --- Finance ---------------------------------------------------------------

export async function listWallets(): Promise<Wallet[]> {
  if (noApi()) return []
  const payload = await apiGet<Paginated<Wallet> | Wallet[]>('/wallets')
  return unwrapList<Wallet>(payload)
}

export async function listTransactions(period: '24h' | '7d' | { since: number; until: number }): Promise<{ rows: Transaction[]; complete: boolean }> {
  if (noApi()) return { rows: [], complete: true }
  const end = typeof period === 'string' ? Date.now() : period.until
  const since = typeof period === 'string' ? end - (period === '24h' ? 1 : 7) * 86400000 : period.since
  const range = new URLSearchParams({ since: new Date(since).toISOString(), until: new Date(end).toISOString(), limit: '100' })
  const rows: Transaction[] = []
  let offset = 0
  let complete = true
  for (;;) {
    range.set('offset', String(offset))
    const payload: Paginated<Transaction> & { pagination?: { nextOffset: number | null; complete?: boolean } } = await apiGet(`/wallets/transactions?${range}`)
    rows.push(...unwrapList<Transaction>(payload))
    complete &&= payload.pagination?.complete !== false
    const next = payload.pagination?.nextOffset
    if (next == null) return { rows: rows.filter(row => Date.parse(row.date) >= since && Date.parse(row.date) < end), complete }
    if (!Number.isSafeInteger(next) || next <= offset) throw new Error('صفحه‌بندی گردش کیف پول معتبر نیست.')
    offset = next
  }
}

async function listCustomerHistory<T>(path: string, filters: HistoryFilters): Promise<HistoryPage<T>> {
  if (noApi()) return { items: [] }
  const params = new URLSearchParams({ search: filters.search, status: filters.status, offset: String(filters.offset) })
  if (filters.department && filters.department !== 'all') params.set('department', filters.department)
  if (filters.serverId) params.set('serverId', filters.serverId)
  const url = filters.serverId || filters.search || filters.status !== 'all' || filters.offset || params.has('department') ? `${path}?${params}` : path
  const payload = await apiGet<{ data: T[]; pagination?: HistoryPage<T>['pagination'] }>(url)
  return { items: unwrapList<T>(payload), pagination: payload.pagination }
}

export const listFinancialDocuments = (type: 'invoice' | 'charge', filters: HistoryFilters) =>
  listCustomerHistory<Invoice | ChargeRequest>(type === 'invoice' ? '/invoices' : '/charge-requests', filters)

export const getInvoiceServers = async () => noApi() ? [] :
  (await apiGet<{ data: Array<{ id: string; name: string; ip: string | null }> }>('/invoices/servers')).data

export const getWalletDeposit = async (id: string) =>
  (await apiGet<{ data: ChargeRequest }>('/charge-requests/' + encodeURIComponent(id))).data

export async function getInvoice(id: string) {
  return (await apiGet<{ data: Invoice }>('/invoices/' + encodeURIComponent(id))).data
}

// --- Tickets ----------------------------------------------------------------
export const listTickets = (filters: HistoryFilters) => listCustomerHistory<Ticket>('/tickets', filters)
export const replyToTicket = (id: string, input: { requestId: string; body: string }) =>
  apiPost('/tickets/' + encodeURIComponent(id) + '/replies', input)

export async function markTicketRepliesRead(ticketId: string, ids: string[]) {
  for (let start = 0; start < ids.length; start += 200) {
    await apiPost(`/tickets/${encodeURIComponent(ticketId)}/read`, { replyIds: ids.slice(start, start + 200) })
  }
}

export async function getTicket(id: string): Promise<Ticket> {
  return (await apiGet<{ data: Ticket }>(`/tickets/${encodeURIComponent(id)}`)).data
}

export async function listTicketServers(): Promise<Array<{ id: string; name: string; ip: string | null; status: string }>> {
  return (await apiGet<{ data: Array<{ id: string; name: string; ip: string | null; status: string }> }>('/tickets/servers')).data
}

export async function getTicketSummary(): Promise<TicketSummary> {
  if (noApi()) return { total: 0, open: 0, reviewing: 0, answered: 0, unread: 0 }
  const payload = await apiGet<TicketSummary | { data: TicketSummary }>('/tickets/summary')
  return unwrapOne(payload, { total: 0, open: 0, reviewing: 0, answered: 0, unread: 0 })
}

export async function createTicket(payload: CreateTicketPayload): Promise<Ticket> {
  return unwrapOne(await apiPost<Ticket | { data: Ticket }>('/tickets', payload), {
    id: `ticket-${Date.now()}`,
    title: payload.title,
    department: payload.department,
    status: 'pending',
  })
}

// --- Account -----------------------------------------------------------------

export async function getProfile(): Promise<Profile | null> {
  if (noApi()) return null
  const payload = await apiGet<Profile | { data: Profile }>('/profile')
  return unwrapOne<Profile | null>(payload, null)
}

export async function updateProfile(payload: Omit<Profile, 'mobile'>): Promise<Profile> {
  return unwrapOne(await apiPut<Profile | { data: Profile }>('/profile', payload), { mobile: '', ...payload })
}

export async function verifyNationalCode(payload: { nationalCode: string; mobile: string }): Promise<void> {
  await apiPost('/profile/verify-national-code', payload)
}

export async function listSessions(): Promise<Session[]> {
  if (noApi()) return []
  const payload = await apiGet<Paginated<Session> | Session[]>('/sessions')
  return unwrapList<Session>(payload)
}

export async function revokeOtherSessions(): Promise<void> {
  await apiDelete('/sessions/others')
}
export async function revokeSession(id: string): Promise<void> {
  await apiDelete(`/sessions/${encodeURIComponent(id)}`)
}

export async function updateTimezone(timezone: string): Promise<void> {
  if (noApi()) return
  await apiPatch('/settings/timezone', { timezone })
}
