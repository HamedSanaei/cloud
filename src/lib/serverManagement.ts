import { apiDelete, apiGet, apiPost } from './apiClient'
import { operationHeaders, type EmailProof } from './operationEmail'
import type { Server, ServerLifecycle } from './types'
import type { IndicativeTrafficTariff } from '../../backend/src/contracts/home-tariffs'
import type { ServerBackups } from '../../backend/src/contracts/server-backups'
export type { ManagementAction } from '../../backend/src/modules/providers/customer.interface'
import type { ManagementAction, ServerAccessBlock, ServerAccessEligibility, ServerMetrics, ServerOperationAction } from '../../backend/src/modules/providers/customer.interface'
export type { ServerAccessBlock } from '../../backend/src/modules/providers/customer.interface'
export type { ServerMetrics }
export interface ServerOperation {
  id: string; action: ServerOperationAction; status: 'queued' | 'dispatching' | 'provider_accepted' | 'confirmed' | 'outcome_unknown' | 'failed'
  actionId: number | null; createdAt: string; updatedAt: string; completedAt: string | null; message: string | null
  needsOperator?: boolean
  lastCheckedAt?: string
  primaryIpv4?: { oldIp: string; newIp: string | null; step: string | null; feeRial: number; ledgerId: string; refundId: string | null }
  resize?: { powerBefore: string | null; powerAfter: string; startedAfterResize: boolean }
}
export interface PrimaryIpv4Quote { currentIp: string | null; feeRial: number; version: string; balanceRial: number; walletName?: string | null; reason: string | null; needsTopUp: boolean }
export interface ServerDetail extends Server {
  purchaseInvoiceId?: string | null
  lifecycle: ServerLifecycle; providerAvailable: boolean; providerIdentity: string; providerState: string | null
  factsSource?: 'live' | 'snapshot' | null
  factsObservedAt?: string | null
  providerIssue?: 'access_denied' | 'not_found' | 'rate_limited' | 'provider_error' | 'timeout' | 'network' | null
  activationEmail?: { status: string; attempts: number; updatedAt: string; nextAttemptAt: string; canRetry: boolean } | null
  facts: null | { hostname: string | null; vcpu: number | null; memoryMb: number | null; diskGb: number | null; ipv4: string | null; ipv6: string | null;
    createdAt: string | null; location: string | null; serverType: string | null; image: string | null; imageId: string | null;
    outgoingTrafficBytes: number | null; includedTrafficBytes: number | null; trafficPeriod: string | null;
    protection: { delete: boolean; rebuild: boolean } | null; rescueEnabled: boolean | null; isoId: string | null; backupWindow: string | null;
    volumes: number[]; privateNetworks: Array<{ id: number; ip: string }>; firewalls: Array<{ id: number; status: string }>; floatingIps: number[] }
  billing: { comparisonPrices?: Array<{ period: string; totalRial: number }>; includedTrafficBytes?: number | null; trafficOverage?: IndicativeTrafficTariff | null; subscriptionId: string | null; state: string | null; period: string | null; customerPriceRial: number | null; nextInvoiceAt: string | null;
    currentPeriodEnd: string | null; autoRenew: boolean; futureDebits: 'stopped' | 'held_pending_confirmation' | 'normal'; refundPolicy: string;
    providerQuotedRate: { currency: string; amountCents: number; period: string; observedAt: string } | null }
  capabilities: { power: boolean; resize: boolean; rebuild: boolean; resetPassword: boolean; console: boolean; rescue: boolean; protection: boolean;
    iso: boolean; snapshots: boolean; backups: boolean; volumes: boolean; networkMutations: boolean; unavailableReason: string }
  accessEligibility?: ServerAccessEligibility
  resizeBlock?: ServerAccessBlock | null
  consoleBlock?: ServerAccessBlock | 'browser_session_required' | null
  primaryIpv4?: PrimaryIpv4Quote
  initialPasswordOperationId?: string
  operations: ServerOperation[]; credentials: Array<{ operationId: string | null; claimedAt: string | null; acknowledgedAt: string | null; expiresAt?: string }>
}
export interface ResizeOption { type: string; architecture: string; storageType: string; vcpu: number; memoryMb: number; diskGb: number; available: boolean; offerId: string }
export interface ResizePreview { quoteId: string; serverType: string; upgradeDisk: boolean; currentDiskGb: number; resultingDiskGb: number; powerAfterResize: 'may_start'; priceRial: number; currentPriceRial: number; period: string; effectiveAt: string; expiresAt: string; immediateChargeRial: number }
export const getServerDetail = async (id: string, refresh = false) =>
  (await apiGet<{ data: ServerDetail }>(`/servers/${encodeURIComponent(id)}/management${refresh ? '?refresh=1' : ''}`)).data
export const retryActivationEmail = (id: string) => apiPost(`/servers/${encodeURIComponent(id)}/activation-email/retry`, {})
export const recheckServerOperation = async (serverId: string, operationId: string) =>
  (await apiPost<{ data: { operation: ServerOperation; checkFailed: boolean } }>(
    `/servers/${encodeURIComponent(serverId)}/management/operations/${encodeURIComponent(operationId)}/recheck`, {}, { timeoutMs: 65_000 })).data
export const getServerIsos = async (id: string) => (await apiGet<{ data: Array<{ id: string; name: string }> }>(`/servers/${encodeURIComponent(id)}/isos`)).data
export const getServerMetrics = async (id: string, window: string) => (await apiGet<{ data: ServerMetrics }>(`/servers/${encodeURIComponent(id)}/metrics?window=${encodeURIComponent(window)}`)).data
export const getResizeOptions = async (id: string) => (await apiGet<{ data: ResizeOption[] }>(`/servers/${encodeURIComponent(id)}/resize-options`)).data
export const getServerImages = async (id: string) => (await apiGet<{ data: Array<{ id: string; name: string }> }>(`/servers/${encodeURIComponent(id)}/images`)).data
export const getServerBackups = async (id: string) => (await apiGet<{ data: ServerBackups }>(`/servers/${encodeURIComponent(id)}/backups`)).data
export const previewResize = async (id: string, offerId: string, upgradeDisk: boolean) => (await apiPost<{ data: ResizePreview }>(`/servers/${encodeURIComponent(id)}/resize-preview`, { offerId, upgradeDisk })).data
export const submitServerAction = async (id: string, hostname: string, action: ManagementAction, input: Record<string, unknown>, key: string, proof?: EmailProof) =>
  (await apiPost<{ data: ServerOperation }>(`/servers/${encodeURIComponent(id)}/management/actions`, { ...input, action, hostname, confirm: true }, { headers: { 'idempotency-key': key, ...operationHeaders(proof) } })).data
export const submitPrimaryIpv4 = async (id: string, hostname: string, quote: PrimaryIpv4Quote, key: string) =>
  (await apiPost<{ data: ServerOperation }>(`/servers/${encodeURIComponent(id)}/primary-ipv4`, {
    hostname, currentIp: quote.currentIp, version: quote.version, feeRial: quote.feeRial, confirm: true,
  }, { headers: { 'idempotency-key': key } })).data
export const claimServerPassword = async (id: string, operationId: string) => (await apiPost<{ data: { password: string; expiresAt: string } }>(`/servers/${encodeURIComponent(id)}/credentials/claim`, { operationId })).data
export const acknowledgeServerPassword = (id: string, operationId: string) => apiPost(`/servers/${encodeURIComponent(id)}/credentials/ack`, { operationId })
export const requestServerConsole = async (id: string) => (await apiPost<{ data: { grantId: string; password: string; expiresAt: string; maxSessionSeconds: number } }>(`/servers/${encodeURIComponent(id)}/console`, {}, { timeoutMs: 35_000 })).data
export const revokeServerConsole = (id: string, grantId: string) =>
  apiDelete(`/servers/${encodeURIComponent(id)}/console/${encodeURIComponent(grantId)}`, { keepalive: true })
export const actionLabels: Record<ServerOperationAction, string> = { power_on: 'روشن کردن', shutdown: 'خاموشی نرم (ACPI)', power_off: 'خاموشی اجباری', reboot: 'راه‌اندازی مجدد نرم', reset: 'ریست سخت‌افزاری', delete: 'حذف دائمی سرور', resize: 'تغییر پلن', rebuild: 'نصب مجدد سیستم‌عامل', reset_password: 'بازنشانی رمز عبور', enable_rescue: 'فعال‌سازی Rescue', disable_rescue: 'غیرفعال‌سازی Rescue', attach_iso: 'اتصال ISO', detach_iso: 'قطع ISO', change_protection: 'تغییر حفاظت سرور', replace_primary_ipv4: 'تعویض IPv4 اصلی' }
