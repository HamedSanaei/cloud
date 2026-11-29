import { type AccountRole } from '../../backend/src/contracts/account-role'
import { apiGet, apiPatch, apiPost } from '../lib/apiClient'
import type { ServerOperation } from '../lib/serverManagement'
import type { ServerActionEvidence } from '../../backend/src/modules/providers/customer.interface'
import type { Ticket } from '../lib/types'

export interface AdminUser {
  id: string
  email: string
  firstName: string | null
  lastName: string | null
  mobile: string | null
  role: AccountRole
  status: 'active' | 'pending' | 'disabled'
  emailVerifiedAt: string | null
  mobileVerifiedAt: string | null
  dataDeleted?: boolean
  createdAt: string
  balanceRial?: number
  balanceToman?: number
  serverCount?: number
}
export interface AdminOrder {
  id: string
  orderNumber: string
  userId: string
  userName?: string
  userEmail?: string
  status: string
  totalRial: number
  totalToman: number
  hostname: string
  provider: string
  providerProductId: string
  providerLocation: string
  billingInterval: string
  operatingSystem: string
  paidAt: string | null
  createdAt: string
  error: string | null
  serverStatus?: string | null
}
export interface AdminServer {
  id: string
  userId: string
  orderId: string
  name: string
  status: string
  provider: string
  providerLocation: string
  providerServerId: string | null
  ipv4: string | null
  ipv6: string | null
  vcpu: number
  memoryMb: number
  diskGb: number
  operatingSystem: string
  trafficLimitGb: number | null
  trafficUsedGb: number
  createdAt: string
  activatedAt: string | null
  lastSyncedAt: string | null
  ownerName?: string
  ownerEmail?: string
}
export interface HetznerFleetServer {
  providerServerId: string
  accountId: string
  name: string
  status: string
  ipv4: string | null
  ipv6: string | null
  vcpu: number | null
  memoryMb: number | null
  diskGb: number | null
  location: string | null
  serverType: string | null
  operatingSystem: string | null
  createdAt: string | null
  lastSeenAt: string
  source: 'website' | 'hetzner'
  websiteServerId: string | null
  websiteUserId: string | null
}
export interface HetznerFleet { items: HetznerFleetServer[]; accounts: number; syncedAt: string }

export interface Paged<T> {
  items: T[]
  total: number
  page: number
  limit: number
  pages: number
}
export interface AdminOverview {
  source: 'website'
  accounts: Array<{ role: AccountRole; status: string; count: number }>
  orderCounts: Record<string, number>
  serverCounts: Record<string, number>
  ordersNeedingAttention: number
  checkedAt: string
  overdue: number
  failedRenewals24h: number
  finance?: {
    initialRial: number; renewalRial: number; trafficRial: number; refundsRial: number; netRial: number; depositsRial: number
    exceptionCount: number; renewalMismatchCount: number
    exceptions: Array<{ id: string; orderNumber: string; debitRial: number; refundRial: number; invoicedRial: number; unreturned: boolean; mismatch: boolean }>
  }
  recentOrders: AdminOrder[]
}
export interface AdminUserDetail {
  user: AdminUser
  actions?: { canBlock: boolean; deleteBlocked: string | null } | null
  balanceRial: number
  balanceToman: number
  wallets: Array<{ id: string; name: string; currency: string; isDefault: boolean; balanceRial: number; balanceToman: number }>
  transactions: Array<{ id: string; walletId: string; type: string; description: string | null; amountRial: number; amountToman: number; createdAt: string;
    status?: string; wallet?: string; direction?: 'credit' | 'debit' | null; referenceType?: string | null; referenceId?: string | null }>
  servers: AdminServer[]
  orders: AdminOrder[]
}
export interface AdminOrderDetail {
  order: AdminOrder
  user: AdminUser | null
  items: Array<{ id: string; description: string; quantity: number; totalRial: number; totalToman: number }>
  events: Array<{ fromStatus: string | null; toStatus: string; reason: string | null; createdAt: string }>
  invoice: { id: string; number: string; status: string; totalRial: number } | null
  financialEvidence?: { debitRial: number; refundRial: number; invoicedRial: number; invoiceIds: string[]; transactionIds: string[]; unreturned?: boolean;
    operations: Array<{ id: string; status: string; kind: string }>; adjustments: Array<{ id: string; type: string; amountRial: number; referenceId: string | null; createdAt: string }> } | null
}
export interface AdminServerDetail {
  server: AdminServer
  owner: AdminUser | null
  legacyPowerOperation?: ServerOperation | null
}
export interface LegacyPowerEvidence { state: string; candidates: ServerActionEvidence[] }
const legacyPowerPath = (serverId: string, operationId: string) =>
  `/admin/console/servers/${encodeURIComponent(serverId)}/legacy-power/${encodeURIComponent(operationId)}`
export interface ListFilters { page: number; search: string; status: string; limit?: number }
export interface AdminTabaPayTransaction {
  id: string; userId: string; firstName: string | null; lastName: string | null; email: string
  amountRial: number; status: string; sandbox: boolean; providerReference: string | null; createdAt: string; updatedAt: string
}
export type ActivityResult = 'success' | 'accepted' | 'failed'
export interface CustomerActivity {
  id: string; action: string; result: ActivityResult; httpStatus: number; occurredAt: string; referenceId: string | null
  operation: { kind: 'order' | 'payment' | 'server'; id: string; status: string } | null
}
export type AdminTicket = Ticket & { ownerId: string; ownerEmail: string; preview?: string }
export type AdminTicketDetail = Omit<AdminTicket, 'replies'> & { createdAt: string; replies: Array<{ id: string; body: string; sender: string; createdAt: string; fromCustomer: boolean }> }
const prefix = '/admin/console'
const fetchData = async <T>(path: string): Promise<T> =>
  (await apiGet<{ data: T }>(prefix + path, { timeoutMs: 25000 })).data
export const adminInboxChanged = 'admin-inbox-changed'
async function readDetail<T>(path: string) {
  const data = await fetchData<T>(path)
  window.dispatchEvent(new Event(adminInboxChanged))
  return data
}
const listQuery = ({ page, search, status, limit = 20 }: ListFilters) =>
  '?' + new URLSearchParams({ page: String(page), limit: String(limit), search: search.trim(), status }).toString()
export const adminApi = {
  inbox: () => fetchData<Record<'tickets' | 'orders' | 'users' | 'servers', number>>('/inbox'),
  ticketEmailRecipients: () => fetchData<string[]>('/ticket-email-recipients'),
  saveTicketEmailRecipients: async (emails: string[]) =>
    (await apiPatch<{ data: string[] }>(prefix + '/ticket-email-recipients', { emails })).data,
  tickets: (filter: ListFilters) => fetchData<Paged<AdminTicket>>('/tickets' + listQuery(filter)),
  ticket: (id: string) => fetchData<AdminTicketDetail>('/tickets/' + encodeURIComponent(id)),
  actOnTicket: (id: string, input: { requestId: string; reply?: string; close?: true }) =>
    apiPost(prefix + '/tickets/' + encodeURIComponent(id) + '/action', input),
  createTicket: (input: { requestId: string; userId: string; department: string; title: string; body: string }) =>
    apiPost<{ data: Ticket }>(prefix + '/tickets', input),
  providers: () => fetchData<Array<{ id: string; name: string; enabled: boolean; configured: boolean }>>('/providers'),
  setProviderSales: (id: string, enabled: boolean) => apiPatch(prefix + '/providers/' + encodeURIComponent(id), { enabled }),
  overview: () => fetchData<AdminOverview>('/overview'),
  tabapay: (page: number, paymentId: string | null) => {
    const query = new URLSearchParams({ page: String(page) })
    if (paymentId) query.set('paymentId', paymentId)
    return fetchData<Paged<AdminTabaPayTransaction>>('/finance/tabapay?' + query)
  },
  users: (filter: ListFilters) => fetchData<Paged<AdminUser>>('/users' + listQuery(filter)),
  user: (id: string) => readDetail<AdminUserDetail>('/users/' + encodeURIComponent(id)),
  userActivity: (id: string, result: ActivityResult | '', cursor: string | null) => {
    const query = new URLSearchParams()
    if (result) query.set('result', result)
    if (cursor) query.set('cursor', cursor)
    return fetchData<{ items: CustomerActivity[]; nextCursor: string | null }>('/users/' + encodeURIComponent(id) + '/activity?' + query)
  },
  userAccountAction: (id: string, action: 'block' | 'delete_data', reason: string) =>
    apiPost(prefix + '/users/' + encodeURIComponent(id) + '/account-action', { action, confirm: id, reason }),
  userServers: (id: string, filter: ListFilters) => fetchData<Paged<AdminServer>>('/users/' + encodeURIComponent(id) + '/servers' + listQuery(filter)),
  orders: (filter: ListFilters) => fetchData<Paged<AdminOrder>>('/orders' + listQuery(filter)),
  order: (id: string) => readDetail<AdminOrderDetail>('/orders/' + encodeURIComponent(id)),
  servers: (filter: ListFilters) => fetchData<Paged<AdminServer>>('/servers' + listQuery(filter)),
  hetznerInventory: async () => (await apiGet<{ data: HetznerFleet }>(prefix + '/hetzner/inventory', { timeoutMs: 120000 })).data,
  server: (id: string) => readDetail<AdminServerDetail>('/servers/' + encodeURIComponent(id)),
  legacyPowerEvidence: async (serverId: string, operationId: string) => (await apiGet<{ data: LegacyPowerEvidence }>(legacyPowerPath(serverId, operationId), { timeoutMs: 65_000 })).data,
  resolveLegacyPower: (serverId: string, operationId: string, actionId: number, note: string) =>
    apiPost(legacyPowerPath(serverId, operationId), { actionId, note }, { timeoutMs: 65_000 }),
}
export const userName = (u?: Pick<AdminUser, 'firstName' | 'lastName' | 'email'> | null) =>
  u ? [u.firstName, u.lastName].filter(Boolean).join(' ') || u.email : '—'
