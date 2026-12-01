export type ServerStatus = 'active' | 'inactive' | 'building'
export type { ProvisioningState, ServerLifecycle, ServerTracking } from '../../backend/src/contracts/server-lifecycle'
import type { ServerLifecycle, ServerTracking } from '../../backend/src/contracts/server-lifecycle'
export type IpStatus = 'active' | 'inactive' | 'reserved'
export type IpVersion = 'IPv4' | 'IPv6'

export interface DashboardSummary {
  activeServers: number
  ips: number
  domains: number
  trafficPackages: number
  openTickets: number
  unpaidInvoices: number
  walletBalance: number
}

export interface Server {
  id: string
  /** Canonical management identity; never inferred from a legacy database row. */
  platformServerId?: string
  name: string
  status: ServerStatus
  datacenter: string
  cpu: string
  ram: string
  disk: string
  ip?: string
  createdAt?: string
  serverId?: string
  orderId?: string
  provider?: string
  serverType?: string
  planName?: string
  os?: string
  ipv6?: string
  lifecycle?: ServerLifecycle
  tracking?: ServerTracking
  power: {
    canPowerOn: boolean
    canPowerOff: boolean
    canReboot: boolean
    billingBlocked: boolean
    requiredBalanceToman: number | null
    pendingAction: 'power_on' | 'power_off' | 'shutdown' | 'reboot' | 'reset' | null
  }
}

export interface CreateServerPayload {
  expectedTotalRial?: number
  expectedCoverageDays?: number
  name: string
  offerId: string
  os: string
  walletId?: string
  billingPeriod: BillingPeriod
  pricing?: { expectedMinor: number; expectedCurrency: string }
  idempotencyKey?: string
}

export type BillingPeriod = 'hourly' | 'monthly'

export interface StorefrontDatacenter {
  id: string
  name: string
  logo: string
  locations: Array<{ code: string; country: string | null; city: string | null }>
  billingPeriods: BillingPeriod[]
}

export interface StorefrontOffer {
  id: string
  provider: string
  location: string
  name: string
  category: string
  vcpu: number
  memoryMb: number
  diskGb: number
  trafficGb: number | null
  trafficOverage?: import('../../backend/src/contracts/home-tariffs').IndicativeTrafficTariff | null
  includedTrafficBytes?: number | null
  operatingSystems: Array<{ id: string; label?: string; family?: string }>
  prices: Array<{ period: BillingPeriod; totalRial: number; billingCycle: string; contractTerm?: string | number }>
  canonicalPricing?: { expectedMinor: number; expectedCurrency: string }
}

export interface StorefrontCatalog {
  datacenters: StorefrontDatacenter[]
  offers: StorefrontOffer[]
  freshness?: { validUntil: string }
  pricingUnavailable?: Array<{ id: string; name: string }>
  saleProviderIds?: string[]
  minimumCoverageDays?: number
  source?: 'platform'
}

export interface IpAddress {
  id: string
  address: string
  version: IpVersion
  status: IpStatus
  server?: string
  datacenter: string
  primaryReplacement?: { serverId: string; status: string | null; unavailableReason: string | null }
}

export interface TrafficPackage {
  id: string
  name: string
  connectedServers: number
  downloadGb: number
  uploadGb: number
  status: string
}

export interface Domain {
  id: string
  name: string
  status: string
  expiresAt?: string
}

export interface DomainOrder {
  id: string
  domain: string
  status: string
  createdAt?: string
}

export interface DomainAvailability {
  domain: string
  available: boolean
  pricePerYear: number
}

export interface Wallet {
  id: string
  name: string
  balance: number
  /** Exact ledger amount; displayed whole-toman values may be truncated. */
  balanceRial?: number
  isDefault: boolean
  description?: string
  connectedProducts?: number
}

export interface WalletSummary {
  totalBalance: number
  wallets: number
  defaultWallet: string
  connectedProducts: number
}

export interface Transaction {
  id: string
  description: string
  wallet: string
  amount: number
  amountRial?: number
  direction?: 'credit' | 'debit' | null
  currency?: string
  type?: string
  walletId?: string
  referenceType?: string | null
  referenceId?: string | null
  date: string
  status: string
  formattedAmount?: string
  scheduledAt?: string
  serviceName?: string
  invoiceNumber?: string
  renewal?: { invoiceId: string; invoiceNumber: string; serverName: string | null; subscriptionId: string | null; periodStart: string | null; periodEnd: string | null }
}

export interface Invoice {
  id: string
  number: string
  description: string
  amount: number
  status: string
  date: string
  dueAt?: string
  paidAt?: string
  billingPeriod?: { interval: string; start: string; end: string; baseRial?: number }
  order?: { id: string; orderNumber: string; hostname: string; billingInterval: string }
  paymentMethod?: 'wallet' | null
  subtotalRial?: number
  taxRial?: number
  discountRial?: number
  items?: Array<{ id: string; description: string; quantity: number; unitAmountRial: number; totalRial: number }>
  traffic?: Array<{ month: string; previousOutgoingBytes: number; outgoingBytes: number; includedBytes: number; blocks: number;
    fxRate: string; fxAt: string; taxRial: number; totalRial: number }>
}

export interface ChargeRequest {
  id: string
  number: string
  invoiceNumber?: string
  paymentReference?: string
  paymentId?: string
  paymentStatus?: string
  amount: number
  status: string
  date: string
  currency?: string
  formattedAmount?: string
}

export type TicketStatus = 'pending' | 'review' | 'answered' | 'closed'
export type TicketDepartment = 'technical' | 'finance' | 'sales'

export interface Ticket {
  replies?: Array<{ id: string; body: string; createdAt: string; read?: boolean; fromCustomer?: boolean }>
  createdAt?: string
  id: string
  title: string
  department: string
  status: string
  updatedAt?: string
  unread?: boolean
  description?: string
  serverId?: string | null
  relatedServer?: { id: string; name: string; ip: string | null; provider: string } | null
}

export interface TicketSummary {
  total: number
  open: number
  reviewing: number
  answered: number
  unread: number
}

export interface CreateTicketPayload {
  title: string
  department: TicketDepartment | string
  description: string
  serverId?: string | null
}

export interface Profile {
  firstName: string
  lastName: string
  mobile: string
  mobileVerified?: boolean
  nationalCode: string
  email: string
  emailVerified?: boolean
  emailChangeTotp?: boolean
  legalEnabled: boolean
  companyName?: string
  nationalId?: string
  registrationNumber?: string
  economicCode?: string
}

export interface Session {
  id: string
  device: string
  location: string
  lastActivity: string
  current: boolean
}

export interface AppNotification {
  id: string
  title: string
  body: string | null
  type: string
  read: boolean
  href?: string | null
  createdAt?: string
}

export interface Paginated<T> {
  items: T[]
  total: number
}
