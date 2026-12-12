import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { useParams, useSearchParams } from 'react-router-dom'
import { ArrowRight, HardDrive, RefreshCw } from 'lucide-react'
import { Button, LinkButton } from '../components/ui/Button'
import { Card } from '../components/ui/Card'
import { CopyableIp } from '../components/ui/CopyableIp'
import { serverAddressUnavailable } from '../lib/serverLifecycle'
import { Select } from '../components/ui/FormControls'
import { PageHeader } from '../components/ui/PageHeader'
import { LoadingState, QueryError } from '../components/ui/States'
import { useToast } from '../components/ui/Toast'
import { LifecycleBadge, ServerResourceMetricCard } from '../components/servers/ServerPrimitives'
import { DestructiveConfirmation, OneTimePassword, PrimaryIpv4Summary, PrimaryIpv4Warning, ServerBillingTerminationState, ServerOperationStatus, ServerPowerActionButton, type ProtectionChange } from '../components/servers/ServerManagementControls'
import { ServerConsole } from '../components/servers/ServerConsole'
import { ServerIso } from '../components/servers/ServerIso'
import { OperationEmail } from '../components/EmailConfirmation'
import type { EmailProof } from '../lib/operationEmail'
import { ServerAccess, ServerCredentialList } from '../components/servers/ServerAccess'
import { ResizeEffects, resizeEffectsVerified } from '../components/servers/ResizeEffects'
import { MetricChart } from '../components/servers/MetricChart'
import { useAuth } from '../auth/AuthContext'
import { useApiQuery } from '../hooks/useApiQuery'
import { formatFaDateTime, formatFaNumber, formatToman } from '../lib/format'
import { isTrafficByteCount } from '../../backend/src/contracts/home-tariffs'
import { formatPanelTrafficTb, HetznerTraffic } from '../components/servers/HetznerTraffic'
import { actionLabels, getResizeOptions, getServerBackups, getServerDetail, getServerMetrics, previewResize, recheckServerOperation, submitPrimaryIpv4, submitServerAction,
  type ManagementAction, type PrimaryIpv4Quote, type ResizePreview, type ServerDetail, type ServerOperation } from '../lib/serverManagement'

const missing = 'در دسترس نیست'
const providerIssueText = {
  access_denied: 'دسترسی به پروژهٔ ارائه‌دهنده تأیید نشد. با پشتیبانی تماس بگیرید.',
  not_found: 'ارائه‌دهنده این سرور را در پاسخ پیدا نکرد. وضعیت حذف هنوز تأیید نشده است.',
  rate_limited: 'ارائه‌دهنده درخواست‌های تازه را موقتاً محدود کرده است.',
  provider_error: 'سرویس ارائه‌دهنده با خطا پاسخ داد.',
  timeout: 'زمان پاسخ‌گویی ارائه‌دهنده تمام شد.',
  network: 'ارتباط با ارائه‌دهنده موقتاً برقرار نشد.',
}
const trafficUsage = (bytes: number | null | undefined) => isTrafficByteCount(bytes) ? formatPanelTrafficTb(bytes) : missing
const amount = (value: number | null) => value === null ? missing : formatToman(value / 10)
const periodLabels: Record<string, string> = { HOURLY: 'ساعتی', DAILY: 'روزانه', MONTHLY: 'ماهانه' }
const tabs = [['overview', 'نمای کلی'], ['monitoring', 'مانیتورینگ'], ['operations', 'عملیات'], ['resize', 'تغییر پلن'], ['access', 'سیستم‌عامل و دسترسی'], ['console', 'کنسول'], ['advanced', 'امکانات پیشرفته']] as const
type ActionRequest = { action: ManagementAction; input: Record<string, unknown>; imageLabel?: string; resizePreview?: ResizePreview; protectionChange?: ProtectionChange } | { action: 'replace_primary_ipv4'; quote: PrimaryIpv4Quote }
export function ServerDetailsPage() {
  const { id = '' } = useParams(), [search, setSearch] = useSearchParams(), tab = search.get('tab') || 'overview'
  const overview = ['overview', 'billing', 'settings'].includes(tab)
  const advanced = ['advanced', 'storage', 'network'].includes(tab)
  const [consoleServer, setConsoleServer] = useState<string | null>(null)
  if (tab === 'console' && consoleServer !== id) setConsoleServer(id)
  const fresh = useRef(false)
  const deleteBlockId = useId()
  const detail = useApiQuery(() => {
    const refresh = fresh.current
    fresh.current = false
    return getServerDetail(id, refresh)
  }, [id]), { showToast } = useToast()
  const [request, setRequest] = useState<ActionRequest | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState('')
  const [emailPending, setEmailPending] = useState(false)
  const [checking, setChecking] = useState(false)
  const [checked, setChecked] = useState<{ serverId: string; operationId: string; message: string } | null>(null)
  const [resetReceipt, setResetReceipt] = useState<{ serverId: string; operation: ServerOperation } | null>(null)
  const [secretOperation, setSecretOperation] = useState<string | null>(null), rounds = useRef(0), key = useRef('')
  const server = detail.data?.id === id ? detail.data : null, refresh = detail.refetch
  const recheck = () => { rounds.current = 0; fresh.current = true; refresh() }
  const blockingOperation = server?.operations.find(op => !['confirmed', 'failed'].includes(op.status))
  const pending = !!blockingOperation
  const latestIpChange = server?.operations.find(op => op.action === 'replace_primary_ipv4')
  const lastIpCompletion = useRef<string | undefined>(undefined)
  useEffect(() => {
    setRequest(current => current?.action === 'delete' || current?.action === 'attach_iso' || current?.action === 'detach_iso' ? null : current)
  }, [id, tab])
  useEffect(() => {
    if (latestIpChange?.status !== 'confirmed' || latestIpChange.id === lastIpCompletion.current) return
    lastIpCompletion.current = latestIpChange.id
    window.dispatchEvent(new Event('server-lifecycle-changed'))
  }, [latestIpChange])
  const checkOperation = async (operation: ServerOperation) => {
    if (checking) return
    setChecking(true)
    setChecked(null)
    try {
      const result = await recheckServerOperation(id, operation.id)
      const message = result.operation.status === 'confirmed' ? 'ارائه‌دهنده انجام عملیات را تأیید کرد.'
        : result.operation.status === 'failed' ? 'عملیات ناموفق بود. وضعیت فعلی سرور را بررسی کنید.'
          : result.operation.needsOperator ? 'این عملیات همچنان به بررسی پشتیبانی نیاز دارد. شناسهٔ عملیات را در تیکت وارد کنید.'
            : result.checkFailed ? 'تأیید نتیجه از ارائه‌دهنده ممکن نشد. دوباره بررسی کنید یا با پشتیبانی تماس بگیرید.'
            : 'نتیجه هنوز نهایی نشده است. اگر این وضعیت ادامه داشت، با پشتیبانی تماس بگیرید.'
      setChecked({ serverId: id, operationId: operation.id, message })
    } catch {
      setChecked({ serverId: id, operationId: operation.id, message: 'بررسی عملیات ناموفق بود. دوباره تلاش کنید.' })
    } finally {
      recheck()
      setChecking(false)
    }
  }
  useEffect(() => {
    const resume = () => { if (document.visibilityState !== 'hidden' && pending) { rounds.current = 0; refresh() } }
    window.addEventListener('focus', resume); document.addEventListener('visibilitychange', resume)
    return () => { window.removeEventListener('focus', resume); document.removeEventListener('visibilitychange', resume) }
  }, [pending, refresh])
  useEffect(() => {
    if (!pending || rounds.current >= 60 || detail.loading) return
    const timer = window.setTimeout(() => { if (document.visibilityState !== 'hidden') { rounds.current++; refresh() } }, Math.min(5000 * 1.3 ** rounds.current, 30000))
    return () => window.clearTimeout(timer)
  }, [pending, detail.loading, server?.operations, refresh])
  const ask = (action: ManagementAction, input: Record<string, unknown> = {}, resizePreview?: ResizePreview) => {
    const { imageLabel, ...payload } = input
    const protection = server?.facts?.protection
    const flags = action === 'change_protection' && protection ? (['delete', 'rebuild'] as const).filter(flag => typeof input[flag] === 'boolean' && input[flag] !== protection[flag]) : []
    const flag = flags.length === 1 ? flags[0] : undefined
    const protectionChange = flag && protection ? { flag, from: protection[flag], to: input[flag] as boolean } : undefined
    key.current = crypto.randomUUID(); setError(''); setEmailPending(false)
    setRequest({ action, input: payload, imageLabel: typeof imageLabel === 'string' ? imageLabel : undefined, resizePreview, protectionChange })
  }
  const confirm = async (proof?: EmailProof) => {
    if (!request || !server || busy) return
    if (request.action === 'attach_iso' && (disabled || detail.loading || detail.error || !server.capabilities.iso || server.facts?.isoId)) {
      setError('وضعیت سرور برای اتصال ISO تغییر کرده است. فهرست را دوباره بررسی کنید.')
      return
    }
    if (!proof && (request.action === 'delete' || request.action === 'reset_password')) { setEmailPending(true); return }
    if (request.action === 'change_protection') {
      const current = server.facts?.protection, change = request.protectionChange
      const other = change?.flag === 'delete' ? 'rebuild' : 'delete'
      if (!change || !current || current[change.flag] !== change.from || current[other] !== request.input[other] || disabled || detail.loading || detail.error || !server.capabilities.protection) {
        setError('وضعیت حفاظت تغییر کرده یا قابل تأیید نیست؛ پنجره را ببندید و وضعیت سرور را دوباره بررسی کنید.')
        return
      }
    }
    if (request.action === 'resize' && (!request.resizePreview || !resizeEffectsVerified(request.resizePreview) || Date.now() >= Date.parse(request.resizePreview.expiresAt))) {
      setError('جزئیات تغییر پلن یا اعتبار قیمت قابل تأیید نیست؛ پیش‌نمایش را دوباره دریافت کنید.')
      return
    }
    if (request.action === 'resize' && (pending || checking || detail.loading || detail.error || !server.capabilities.resize || !server.providerAvailable || server.resizeBlock || server.providerState !== 'suspended')) {
      setError('برای تأیید تغییر پلن، وضعیت خاموش سرور و نتیجهٔ عملیات قبلی را دوباره بررسی کنید.')
      return
    }
    setBusy(true); setError('')
    try {
      if (request.action === 'replace_primary_ipv4') await submitPrimaryIpv4(server.id, server.name, request.quote, key.current)
      else {
        const operation = await submitServerAction(server.id, server.name, request.action, request.input, key.current, proof)
        if (request.action === 'reset_password') setResetReceipt({ serverId: server.id, operation })
      }
      showToast('درخواست ثبت شد؛ نتیجهٔ نهایی ارائه‌دهنده در تاریخچه نمایش داده می‌شود.', 'info')
      setEmailPending(false); setRequest(null); rounds.current = 0; refresh(); window.dispatchEvent(new Event('server-lifecycle-changed'))
    } catch (error) {
      if (proof) throw error
      setError(error instanceof Error ? error.message : 'ثبت عملیات ناموفق بود؛ پیش از تکرار، تاریخچه را بررسی کنید.')
    }
    finally { setBusy(false) }
  }
  if (!server) return detail.loading ? <LoadingState label="دریافت اطلاعات معتبر سرور…" /> : <QueryError message={detail.error || missing} onRetry={refresh} />
  const disabled = busy || checking || pending || !['ready', 'delete_failed'].includes(server.lifecycle) || !server.providerAvailable
  const addressUnavailable = serverAddressUnavailable(server)
  const checkingState = checking || detail.loading
  const consoleBlock = server.consoleBlock ?? (pending ? 'operation_pending'
    : server.lifecycle === 'terminated' ? 'server_deleted'
      : ['deletion_requested', 'deleting'].includes(server.lifecycle) ? 'deletion_pending'
        : !['ready', 'delete_failed'].includes(server.lifecycle) ? 'server_not_ready'
          : !server.capabilities.console ? 'unsupported' : !server.providerAvailable ? 'provider_unavailable' : null)
  const feedback = checked?.serverId === server.id && (!blockingOperation || checked.operationId === blockingOperation.id) ? checked.message : null
  const operationRecovery = blockingOperation && <div className="server-notice server-operation-recovery">
    <p>{`تا روشن شدن نتیجهٔ «${actionLabels[blockingOperation.action] ?? 'عملیات سرور'}»، عملیات جدید امکان‌پذیر نیست.`}</p>
    <div className="server-inline-actions">
      <Button variant="secondary" size="sm" disabled={checkingState} onClick={() => void checkOperation(blockingOperation)}>{checking ? 'در حال بررسی نتیجه…' : 'بررسی نتیجهٔ عملیات'}</Button>
      {tab === 'resize' && <Button variant="secondary" size="sm" onClick={() => setSearch({ tab: 'operations' })}>مشاهدهٔ عملیات</Button>}
      {blockingOperation.status === 'outcome_unknown' && <LinkButton variant="secondary" size="sm" to="/tickets">پشتیبانی</LinkButton>}
    </div>
  </div>
  return <div className="page-stack server-detail-page" dir="rtl">
    <PageHeader title="مشخصات و مدیریت سرور" subtitle={`${server.name} · ${server.provider ?? 'ارائه‌دهنده'}`} icon={<HardDrive />}
      actions={<><LinkButton to="/servers" variant="secondary" icon={<ArrowRight size={17} />}>بازگشت به سرورها</LinkButton><Button variant="secondary" disabled={detail.loading} icon={<RefreshCw size={16} />} onClick={recheck}>بروزرسانی</Button></>} />
    <Card className="server-identity"><div><h2>{server.name}</h2><p>{[server.facts?.location || server.datacenter, server.facts?.image || server.os, server.facts?.serverType || server.serverType].filter(Boolean).join(' · ')}</p></div>
      <LifecycleBadge state={server.lifecycle} /><dl className="server-ip-list"><div><dt>IPv4</dt><dd><CopyableIp value={server.facts?.ipv4 ?? server.ip} unavailableReason={addressUnavailable} /></dd></div><div><dt>IPv6</dt><dd><CopyableIp value={server.facts?.ipv6 ?? server.ipv6} unavailableReason={addressUnavailable} /></dd></div></dl>
    </Card>
    <nav className="server-detail-tabs" aria-label="مدیریت سرور">{tabs.map(([value, label]) => <button key={value} aria-current={(value === tab || value === 'overview' && overview || value === 'advanced' && advanced) ? 'page' : undefined} onClick={() => setSearch({ tab: value })}>{label}</button>)}</nav>
    {!server.providerAvailable && server.lifecycle !== 'terminated' && <div className="server-notice" role="status">
      {server.providerIssue ? providerIssueText[server.providerIssue] : 'اطلاعات زندهٔ ارائه‌دهنده فعلاً قابل دریافت نیست.'}
      {server.factsSource === 'snapshot' && server.factsObservedAt ? <>
        {' آخرین اطلاعات ذخیره‌شده در '}<time dateTime={server.factsObservedAt}>{formatFaDateTime(server.factsObservedAt)}</time>{' نمایش داده می‌شود.'}
      </> : <p>برای دریافت مشخصات از «بروزرسانی» استفاده کنید.</p>}
    </div>}
    {detail.error && <QueryError message={detail.error} onRetry={refresh} />}
    {(tab === 'operations' || tab === 'resize' || tab === 'access' || !blockingOperation) && feedback && <p className="server-notice" role="status">{feedback}</p>}
    {overview && <ServerOverview server={server} />}
    {tab === 'monitoring' && <ServerMonitoring server={server} />}
    {tab === 'operations' && <><Card><h2>عملیات برق سرور</h2><p className="server-notice">خاموشی نرم با خاموشی اجباری متفاوت است. خاموش‌کردن VM هزینهٔ Hetzner را متوقف نمی‌کند.</p>
      {operationRecovery}
      <p>وضعیت برق: {server.providerState === 'active' ? 'روشن' : server.providerState === 'suspended' ? 'خاموش' : missing}</p>
      <div className="server-power-grid">{(['power_on', 'shutdown', 'power_off', 'reboot', 'reset'] as const).map(action => <ServerPowerActionButton key={action} action={action} disabled={disabled || checkingState || !!detail.error || !server.capabilities.power || (action === 'power_on' ? server.providerState !== 'suspended' || server.power.billingBlocked : server.providerState !== 'active')} onClick={() => ask(action)} />)}</div>
      {server.power.billingBlocked && <p>اعتبار کیف پول برای روشن کردن کافی نیست. <LinkButton to="/wallet" variant="secondary">افزایش موجودی</LinkButton></p>}</Card>
      <Card><h2>تاریخچه عملیات</h2>{server.operations.length ? server.operations.map(operation => <ServerOperationStatus key={operation.id} operation={operation} />) : <p>هنوز عملیاتی ثبت نشده است.</p>}</Card></>}
    {tab === 'resize' && <ServerResize key={server.id} server={server} disabled={disabled || checkingState || !!detail.error}
      recovery={operationRecovery} recheck={recheck} checking={checkingState} openOperations={() => setSearch({ tab: 'operations' })} ask={ask} />}
    {tab === 'access' && <ServerAccess key={server.id} server={server} busy={busy} loading={detail.loading || checking} stale={!!detail.error}
      ask={ask} reveal={setSecretOperation} recheck={recheck} checkOperation={operation => { void checkOperation(operation) }} openTab={tab => setSearch({ tab })} />}
    {consoleServer === server.id && <div hidden={tab !== 'console'}><ServerConsole key={server.id} serverId={server.id}
      block={consoleBlock ?? (detail.error ? 'refresh_failed' : checkingState ? 'checking' : null)} recheck={recheck}
      openOperations={() => setSearch({ tab: 'operations' })} />
      </div>}
    {advanced && <Card><h2>امکانات پیشرفته</h2><nav className="server-advanced-links" aria-label="بخش‌های امکانات پیشرفته">
      <Button aria-current={tab !== 'network' ? 'page' : undefined} variant={tab !== 'network' ? 'primary' : 'secondary'} onClick={() => setSearch({ tab: 'storage' })}>پشتیبان‌گیری و دیسک‌ها</Button>
      <Button aria-current={tab === 'network' ? 'page' : undefined} variant={tab === 'network' ? 'primary' : 'secondary'} onClick={() => setSearch({ tab: 'network' })}>شبکه، حفاظت و بازیابی</Button>
    </nav></Card>}
    {(tab === 'storage' || tab === 'advanced') && <ServerStorage server={server} />}
    {tab === 'network' && <><ServerNetwork server={server} disabled={disabled || !!detail.error} ask={ask} reveal={setSecretOperation} openOperations={() => setSearch({ tab: 'operations' })} />
      <Card><h2>تعویض IPv4 اصلی</h2>{server.primaryIpv4 ? <>
        {server.provider === 'hetzner' && <><PrimaryIpv4Summary quote={server.primaryIpv4} unavailableReason={addressUnavailable} /><PrimaryIpv4Warning /></>}
        {server.primaryIpv4.reason && <p>{server.primaryIpv4.reason}</p>}
        {server.primaryIpv4.needsTopUp && <LinkButton variant="secondary" to="/wallet">افزایش موجودی</LinkButton>}
        <Button variant="secondary" disabled={disabled || detail.loading || !!detail.error || !!server.primaryIpv4.reason || !server.primaryIpv4.currentIp}
          onClick={() => { key.current = crypto.randomUUID(); setError(''); setRequest({ action: 'replace_primary_ipv4', quote: server.primaryIpv4! }) }}>درخواست تعویض IPv4 اصلی</Button>
      </> : <p>تعویض IPv4 اصلی برای این سرور در دسترس نیست.</p>}
      {latestIpChange && <ServerOperationStatus operation={latestIpChange} />}
      {blockingOperation?.action === 'replace_primary_ipv4' && operationRecovery}</Card></>}
    {!tabs.some(([value]) => value === tab) && !overview && !advanced && <Card><p>این بخش یافت نشد.</p><Button onClick={() => setSearch({ tab: 'overview' })}>نمای کلی</Button></Card>}
    {overview && <Card className="server-danger-zone">
      <div><h2>حذف دائمی سرور</h2><p>داده‌ها از بین می‌روند. حذف باید در ارائه‌دهنده تأیید شود.</p></div>
      <Button variant="danger" disabled={disabled} aria-describedby={blockingOperation ? deleteBlockId : undefined} onClick={() => ask('delete')}>حذف دائمی سرور</Button>
      {blockingOperation && <div className="server-notice server-operation-recovery server-delete-block" id={deleteBlockId}>
        <p>حذف تا مشخص‌شدن نتیجهٔ «{actionLabels[blockingOperation.action] ?? 'عملیات سرور'}» در دسترس نیست.</p>
        <p>زمان درخواست <time dateTime={blockingOperation.createdAt}>{formatFaDateTime(blockingOperation.createdAt)}</time> · وضعیت برق {server.providerState === 'active' ? 'روشن' : server.providerState === 'suspended' ? 'خاموش' : 'نامشخص'}</p>
        <p>شناسهٔ عملیات <bdi>{blockingOperation.id}</bdi></p>
        {blockingOperation.needsOperator && <p>رسید این درخواست ثبت نشده است. برای بررسی سابقهٔ ارائه‌دهنده، شناسهٔ عملیات را در تیکت پشتیبانی وارد کنید.</p>}
        {feedback && <p role="status">{feedback}</p>}
        <div className="server-inline-actions">
          <Button variant="secondary" size="sm" disabled={checkingState} onClick={() => void checkOperation(blockingOperation)}>بررسی دوبارهٔ عملیات</Button>
          <LinkButton variant="secondary" size="sm" to="/tickets">تماس با پشتیبانی</LinkButton>
        </div>
      </div>}
    </Card>}
    {request && !emailPending && (request.action !== 'delete' || overview) && <DestructiveConfirmation key={key.current} server={server} action={request.action} protectionChange={request.action === 'change_protection' ? request.protectionChange : undefined} busy={busy} error={error} onClose={() => setRequest(null)} onConfirm={() => { void confirm() }}>
      {request.action === 'replace_primary_ipv4' && <><PrimaryIpv4Summary quote={request.quote} unavailableReason={addressUnavailable} /><PrimaryIpv4Warning /></>}
      {request.action === 'resize' && request.resizePreview && <ResizeEffects preview={request.resizePreview} />}
      {request.action === 'rebuild' && request.imageLabel && <p>سیستم‌عامل مقصد <bdi>{request.imageLabel}</bdi></p>}
      {request.action === 'attach_iso' && <>
        <p>دیسک انتخابی <bdi>{request.imageLabel} (#{String(request.input.iso)})</bdi></p>
        <p className="server-notice">سرور خودکار راه‌اندازی مجدد نمی‌شود. در بوت بعدی ممکن است نصب‌کننده اجرا شود. نصب سیستم‌عامل می‌تواند داده‌های دیسک را پاک کند. هزینهٔ سرور طبق اشتراک ادامه دارد.</p>
      </>}
      {request.action === 'enable_rescue' && <p className="server-notice">Hetzner بوت بعدی را برای Rescue آماده می‌کند. برای ورود به محیط بازیابی، ظرف ۶۰ دقیقه از بخش عملیات، سرور را جداگانه راه‌اندازی مجدد کنید. سرویس‌های سرور در زمان راه‌اندازی مجدد در دسترس نخواهند بود.</p>}
      {request.action === 'disable_rescue' && <p className="server-notice">این درخواست تنظیم Rescue برای بوت بعدی را لغو می‌کند. اگر سرور اکنون در محیط Rescue است، برای بازگشت به سیستم‌عامل روی دیسک باید جداگانه راه‌اندازی مجدد شود.</p>}
    </DestructiveConfirmation>}
    {emailPending && (request?.action === 'reset_password' || request?.action === 'delete' && overview) &&
      <OperationEmail intent={{ action: request.action, key: key.current, payload: { serverId: server.id, hostname: server.name } }}
        execute={confirm} close={() => { setEmailPending(false); setRequest(null) }}>
        <p>{actionLabels[request.action]} · <bdi>{server.name}</bdi></p>
        {request.action === 'delete' && <p className="server-danger-note">با حذف سرور «<bdi>{server.name}</bdi>»، داده‌های روی دیسک آن برای همیشه پاک می‌شوند.</p>}
      </OperationEmail>}
    {resetReceipt?.serverId === server.id && <OneTimePassword key={resetReceipt.operation.id} automatic
      server={server.operations.some(operation => operation.id === resetReceipt.operation.id) ? server : { ...server, operations: [resetReceipt.operation, ...server.operations] }}
      operationId={resetReceipt.operation.id} onClose={() => { setResetReceipt(null); refresh() }} />}
    {secretOperation && <OneTimePassword server={server} operationId={secretOperation} onClose={() => { setSecretOperation(null); refresh() }} />}
  </div>
}
function ServerOverview({ server }: { server: ServerDetail }) {
  const f = server.facts, b = server.billing
  const historical = server.lifecycle === 'terminated' || server.providerState === 'terminated'
  const cpu = f?.vcpu == null ? server.cpu : `${formatFaNumber(f.vcpu)} vCPU`
  const ram = f?.memoryMb == null ? server.ram : `${formatFaNumber(f.memoryMb / 1024)} GB`
  const disk = f?.diskGb == null ? server.disk : `${formatFaNumber(f.diskGb)} GB`
  const renewalEnded = server.lifecycle === 'terminated' || server.providerState === 'terminated'
    || b.futureDebits === 'stopped' || b.state === 'cancelled' || b.state === 'expired'
  const recordedAt = f?.createdAt || server.createdAt
  const entries = [['شناسه Hetzner / پروژه مالک', server.providerIdentity], ['نوع سرور / سیستم‌عامل', [f?.serverType || server.serverType, f?.image || server.os].filter(Boolean).join(' / ')], ['تاریخ ایجاد', recordedAt ? formatFaDateTime(recordedAt) : missing], ['موقعیت دیتاسنتر', f?.location || server.datacenter], ['وضعیت برق', historical ? 'حذف‌شده' : server.providerState === 'active' ? 'روشن' : server.providerState === 'suspended' ? 'خاموش' : missing], ['دورهٔ محاسبهٔ مصرف', f?.trafficPeriod || 'ارائه‌دهنده دورهٔ مصرف را در این پاسخ اعلام نکرده است.']]
  return <>{(historical || !server.providerAvailable) && <p className="server-notice">مشخصات تاریخی / آخرین اطلاعات ثبت‌شدهٔ سرور نمایش داده می‌شود؛ این مشخصات، دادهٔ زندهٔ مانیتورینگ نیست.</p>}
    <div className="server-metric-grid"><ServerResourceMetricCard label="پردازنده" value={cpu} /><ServerResourceMetricCard label="حافظه رم" value={ram} /><ServerResourceMetricCard label="دیسک" value={disk} /><ServerResourceMetricCard label="ترافیک خروجی" value={trafficUsage(f?.outgoingTrafficBytes)} /></div>
    <div className="server-detail-columns"><Card><h2>اطلاعات فنی</h2><dl className="server-facts">{entries.map(([label, value]) => <div key={label}><dt>{label}</dt><dd><bdi>{value || missing}</bdi></dd></div>)}</dl>
        {!historical && <p className="server-notice">وضعیت برق از ارائه‌دهنده دریافت می‌شود. برای بررسی دسترسی SSH، آدرس و پورت تب «سیستم‌عامل و دسترسی» را از شبکهٔ خودتان امتحان کنید. در صورت اختلال، زمان، مسیر اتصال و متن خطا را در <LinkButton to="/tickets" size="sm" variant="secondary">تیکت پشتیبانی</LinkButton> بفرستید.</p>}
      </Card>
      <Card><h2>صورت‌حساب و کیف پول</h2><div className="storefront-dual-prices">{['hourly', 'monthly'].map(period => <p key={period}>قیمت {period === 'hourly' ? 'ساعتی' : 'ماهانه'} فعلی (مقایسه): {amount(b.comparisonPrices?.find(p => p.period === period)?.totalRial ?? null)} / {period === 'hourly' ? 'ساعت' : 'ماه'}</p>)}</div><p>قیمت دورهٔ پرداخت‌شده تا پایان همان دوره ثابت است؛ تعرفهٔ مقایسه مبلغ برداشت قبلی را تغییر نمی‌دهد.</p><dl className="server-facts"><div><dt>قیمت مشتری</dt><dd>{amount(b.customerPriceRial)} / {periodLabels[b.period ?? ''] ?? missing}</dd></div><div><dt>اشتراک</dt><dd>{b.state === 'active' ? 'فعال' : b.state === 'suspended' ? 'تعلیق' : b.state === 'cancelled' || b.state === 'expired' ? 'پایان‌یافته' : missing}</dd></div><div><dt>تمدید بعدی</dt><dd>{renewalEnded ? 'تمدید نمی‌شود' : b.nextInvoiceAt ? formatFaDateTime(b.nextInvoiceAt) : missing}</dd></div></dl>
        {b.providerQuotedRate && <p className="server-muted">نرخ خرید ثبت‌شدهٔ ارائه‌دهنده، جدا از قیمت مشتری: {new Intl.NumberFormat('fa-IR', { maximumFractionDigits: 8 }).format(b.providerQuotedRate.amountCents / 100)} {b.providerQuotedRate.currency} / {periodLabels[b.providerQuotedRate.period] ?? b.providerQuotedRate.period}</p>}
        {b.trafficOverage !== undefined && <HetznerTraffic className="server-muted" includedBytes={b.includedTrafficBytes ?? server.facts?.includedTrafficBytes} overage={b.trafficOverage} />}
        <ServerBillingTerminationState server={server} />
        {server.purchaseInvoiceId && <LinkButton size="sm" variant="secondary" to={'/invoices?invoice=' + encodeURIComponent(server.purchaseInvoiceId)}>مشاهدهٔ فاکتور خرید</LinkButton>}
      </Card></div></>
}
function ServerMonitoring({ server }: { server: ServerDetail }) {
  if (server.lifecycle === 'terminated' || server.providerState === 'terminated') return <Card><h2>مانیتورینگ سرور</h2><p>این سرور حذف شده است؛ مانیتورینگ زنده در دسترس نیست.</p></Card>
  return <LiveServerMonitoring key={server.id} server={server} />
}
function LiveServerMonitoring({ server }: { server: ServerDetail }) {
  const { user } = useAuth()
  const [window, setWindow] = useState('1h'), metrics = useApiQuery(() => getServerMetrics(server.id, window), [server.id, window])
  const group = (prefix: string, unit?: string) => Object.fromEntries(Object.entries(metrics.data?.series ?? {}).filter(([key]) => key.startsWith(prefix) && (!unit || key.includes(`.${unit === 'bytes' ? 'bandwidth' : unit}.`))))
  return <><div className="server-window-filter"><Select label="بازهٔ زمانی" value={window} onChange={event => setWindow(event.target.value)}><option value="1h">یک ساعت</option><option value="6h">شش ساعت</option><option value="24h">۲۴ ساعت</option></Select><Button variant="secondary" disabled={metrics.loading} onClick={metrics.refetch}>دریافت مجدد</Button></div>
    {metrics.data && !metrics.loading && !metrics.error && <p>بازهٔ نمونه‌ها از {formatFaDateTime(metrics.data.start, user?.timezone)} تا {formatFaDateTime(metrics.data.end, user?.timezone)} · {user?.timezone || 'به وقت ایران'}</p>}
    {metrics.loading ? <LoadingState label="دریافت دادهٔ مانیتورینگ…" /> : metrics.error ? <QueryError message={metrics.error} onRetry={metrics.refetch} /> : <div className="server-chart-grid"><MetricChart title="مصرف پردازنده" unit="%" series={group('cpu')} metrics={metrics.data} timezone={user?.timezone} /><MetricChart title="نرخ انتقال دادهٔ شبکه" unit="bytes/s" series={group('network.', 'bytes')} metrics={metrics.data} timezone={user?.timezone} /><MetricChart title="نرخ بسته‌های شبکه" unit="packets/s" series={group('network.', 'pps')} metrics={metrics.data} timezone={user?.timezone} /><MetricChart title="نرخ خواندن و نوشتن دیسک" unit="bytes/s" series={group('disk.', 'bandwidth')} metrics={metrics.data} timezone={user?.timezone} /><MetricChart title="نرخ عملیات دیسک" unit="operations/s" series={group('disk.', 'iops')} metrics={metrics.data} timezone={user?.timezone} /><Card><h3>سهمیهٔ ترافیک</h3><p>مصرف خروجی: {trafficUsage(server.facts?.outgoingTrafficBytes)}</p><p>سهمیهٔ اعلام‌شده: {formatPanelTrafficTb(server.facts?.includedTrafficBytes ?? server.billing.includedTrafficBytes)}</p><p className="server-muted">{server.facts?.trafficPeriod || 'دورهٔ مصرف از API ارائه نشده است.'}</p></Card></div>}
  </>
}
function ServerResize({ server, disabled, recovery, checking, recheck, openOperations, ask }: {
  server: ServerDetail; disabled: boolean; recovery: ReactNode; checking: boolean; recheck: () => void; openOperations: () => void
  ask: (action: ManagementAction, input: Record<string, unknown>, preview?: ResizePreview) => void
}) {
  const verifiedOff = !recovery && !server.resizeBlock && server.providerAvailable && server.capabilities.resize && server.providerState === 'suspended'
  if (!verifiedOff) {
    if (recovery) return <>{recovery}</>
    const canShutDown = !disabled && !server.resizeBlock && server.capabilities.power && server.capabilities.resize && server.providerState === 'active'
    const reason = server.resizeBlock === 'server_deleted' ? 'این سرور حذف شده است.'
      : server.resizeBlock === 'deletion_pending' ? 'درخواست حذف سرور هنوز در حال پیگیری است.'
        : server.resizeBlock === 'server_not_ready' ? 'سرور هنوز آمادهٔ مدیریت نیست.'
          : server.resizeBlock === 'provider_access_denied' ? 'دسترسی به سرور در پروژهٔ ارائه‌دهنده تأیید نشد.'
            : !server.capabilities.resize ? 'تغییر پلن برای این سرور پشتیبانی نمی‌شود.'
              : 'برای تغییر پلن، خاموش بودن سرور باید توسط ارائه‌دهنده تأیید شود.'
    return <div className="server-notice server-operation-recovery">
      <p>{canShutDown ? 'سرور روشن است. برای تغییر پلن، از بخش عملیات درخواست خاموشی بدهید.' : reason}</p>
      {canShutDown ? <Button variant="secondary" size="sm" onClick={openOperations}>رفتن به عملیات برق</Button>
        : server.resizeBlock !== 'server_deleted' && server.capabilities.resize && <Button variant="secondary" size="sm" disabled={checking} onClick={recheck}>بررسی دوبارهٔ وضعیت</Button>}
    </div>
  }
  return <ResizeForm key={`${server.id}:${server.facts?.serverType}:${server.facts?.diskGb}`} server={server} disabled={disabled} ask={ask} />
}
function ResizeForm({ server, disabled, ask }: { server: ServerDetail; disabled: boolean; ask: (action: ManagementAction, input: Record<string, unknown>, preview?: ResizePreview) => void }) {
  const options = useApiQuery(() => getResizeOptions(server.id), [server.id])
  const [selected, setSelected] = useState(''), [upgradeDisk, setUpgradeDisk] = useState(false)
  const [preview, setPreview] = useState<ResizePreview | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState('')
  const eligible = (options.data ?? []).filter(option => option.available && option.type !== server.facts?.serverType)
  const selectionValid = !options.loading && !options.error && eligible.some(option => option.offerId === selected)
  const estimate = async () => {
    if (disabled || !selectionValid || busy) return
    setBusy(true); setError(''); setPreview(null)
    try { setPreview(await previewResize(server.id, selected, upgradeDisk)) }
    catch (error) { setError(error instanceof Error ? error.message : 'دریافت قیمت ناموفق بود.') }
    finally { setBusy(false) }
  }
  return <><p className="server-notice">تغییر پلن به سرور خاموش نیاز دارد. کاهش ظرفیت دیسک و تغییر معماری مجاز نیست. هزینهٔ دوره‌های تسویه‌شده تغییر نمی‌کند.</p>
    {options.loading ? <LoadingState /> : options.error ? <QueryError message={options.error} onRetry={options.refetch} />
      : eligible.length === 0 ? <p>پلن سازگاری برای این سرور پیدا نشد.</p>
        : <div className="server-resize-grid">{eligible.map(option => <button key={option.offerId} className={`server-resize-option ${selected === option.offerId ? 'is-selected' : ''}`} disabled={disabled || busy} aria-pressed={selected === option.offerId} onClick={() => { setSelected(option.offerId); setPreview(null) }}><strong>{option.type}</strong><span>{option.vcpu} vCPU · {option.memoryMb / 1024} GB RAM</span><span>{option.diskGb} GB · {option.architecture}</span></button>)}</div>}
    <Card><h2>پیش‌نمایش صورتحساب</h2><label className="server-checkbox"><input type="checkbox" checked={upgradeDisk} disabled={disabled || busy} onChange={event => { setUpgradeDisk(event.target.checked); setPreview(null) }} />افزایش دائمی ظرفیت دیسک را می‌خواهم؛ بازگشت به دیسک کوچک‌تر ممکن نیست.</label>
      <Button disabled={disabled || !selectionValid || busy} onClick={estimate}>بررسی قیمت و محدودیت‌ها</Button>
      {preview && <div className="server-price-preview"><p>قیمت قبل: {amount(preview.currentPriceRial)} · قیمت جدید: {amount(preview.priceRial)} / {periodLabels[preview.period]}</p><p>برداشت فوری: {amount(preview.immediateChargeRial)} · اعمال در تمدیدهای آتی پس از تأیید تغییر</p><p>اعتبار قیمت: {formatFaDateTime(preview.expiresAt)}</p>
        {resizeEffectsVerified(preview) ? <ResizeEffects preview={preview} /> : <p role="alert">جزئیات ظرفیت دیسک قابل تأیید نیست؛ پیش‌نمایش را دوباره دریافت کنید.</p>}
        <Button disabled={disabled || !selectionValid || !resizeEffectsVerified(preview) || Date.now() >= new Date(preview.expiresAt).getTime()} onClick={() => ask('resize', { quoteId: preview.quoteId, upgradeDisk: preview.upgradeDisk }, preview)}>تأیید تغییر پلن</Button></div>}
      {error && <p role="alert">{error}</p>}
    </Card></>
}
function ServerStorage({ server }: { server: ServerDetail }) {
  const showBackups = server.provider === 'hetzner' && (server.lifecycle === 'ready' || server.lifecycle === 'delete_failed')
  return <div className="server-detail-columns"><Card>
    <h2>پشتیبان‌گیری</h2>
    <h3>تصویر لحظه‌ای سرور (Snapshot)</h3>
    <p>تصویری از دیسک در یک لحظه برای بازیابی بعدی. ساخت و بازیابی در این پنل در دسترس نیست.</p>
    <h3>نسخهٔ پشتیبان (Backup)</h3>
    {showBackups ? <ServerBackups key={server.id} id={server.id} /> : <p>{missing}</p>}
  </Card><Card><h2>دیسک جانبی (Volume)</h2><p>فضای ذخیره‌سازی جداگانه. فهرست دیسک‌های متصل به این سرور را می‌بینید.</p>{server.facts ? server.facts.volumes.length ? server.facts.volumes.map(id => <p key={id}>شناسهٔ دیسک <bdi>{id}</bdi></p>) : <p>دیسک جانبی متصل گزارش نشده است.</p> : <p>{missing}</p>}<p>منابع مستقل ممکن است پس از حذف سرور باقی بمانند.</p></Card></div>
}
function ServerBackups({ id }: { id: string }) {
  const backups = useApiQuery(() => getServerBackups(id), [id])
  const { user } = useAuth()
  if (backups.loading) return <LoadingState label="دریافت نسخه‌های پشتیبان…" />
  if (!backups.data || backups.error) return <QueryError message="وضعیت پشتیبان‌گیری و نسخه‌های موجود از هتزنر قابل تأیید نیست." onRetry={backups.refetch} />
  const { state, windowUtc, images } = backups.data
  const status = { enabled: 'فعال', disabled: 'غیرفعال', unknown: 'نامشخص' }
  return <>
    <p>پشتیبان‌گیری خودکار: <strong>{status[state]}</strong></p>
    {windowUtc && <p>بازهٔ پشتیبان‌گیری: <bdi>{windowUtc} UTC</bdi></p>}
    {images.length ? <ul aria-label="نسخه‌های پشتیبان قابل بازیابی">
      {images.map(image => <li key={image.id}><time dateTime={image.createdAt}>{formatFaDateTime(image.createdAt, user?.timezone)}</time></li>)}
    </ul> : <p>هتزنر نسخهٔ آمادهٔ بازیابی گزارش نکرده است.</p>}
    <p>نسخه‌ها فقط دیسک اصلی سرور را پوشش می‌دهند. فعال‌سازی، غیرفعال‌سازی و بازیابی در این پنل در دسترس نیست.</p>
  </>
}
function ServerNetwork({ server, disabled, ask, reveal, openOperations }: { server: ServerDetail; disabled: boolean; ask: (action: ManagementAction, input?: Record<string, unknown>) => void; reveal: (id: string) => void; openOperations: () => void }) {
  const f = server.facts
  const addressUnavailable = serverAddressUnavailable(server)
  return <div className="server-detail-columns"><Card><h2>شبکه و آدرس‌ها</h2><dl className="server-ip-list"><div><dt>IPv4</dt><dd><CopyableIp value={f?.ipv4 ?? server.ip} unavailableReason={addressUnavailable} /></dd></div><div><dt>IPv6</dt><dd><CopyableIp value={f?.ipv6 ?? server.ipv6} unavailableReason={addressUnavailable} /></dd></div>
    {!addressUnavailable && f?.privateNetworks.map(network => <div key={network.id}><dt>شبکهٔ خصوصی {network.id}</dt><dd><CopyableIp value={network.ip} /></dd></div>)}</dl>
    <dl className="server-facts"><div><dt>شناسه‌های Floating IP</dt><dd>{f ? f.floatingIps.join('، ') || 'گزارش نشده' : missing}</dd></div></dl><p className="server-muted">تغییر شبکه و منابع مشترک پروژه بدون اثبات مالکیت اختصاصی مجاز نیست.</p></Card>
    <Card><h2>دیوارهٔ آتش، بازیابی و حفاظت</h2><p>حالت بازیابی (Rescue) برای عیب‌یابی وقتی سیستم‌عامل اصلی بالا نمی‌آید.</p>{f?.firewalls.map(firewall => <p key={firewall.id}>Firewall ID: {firewall.id} · {firewall.status}</p>)}<p>وضعیت تنظیم بازیابی: {f?.rescueEnabled == null ? missing : f.rescueEnabled ? 'آماده برای بوت بعدی در Rescue' : 'برای بوت بعدی فعال نیست'}</p>
      {f?.rescueEnabled && <p>برای بوت در Rescue طی ۶۰ دقیقه از فعال‌سازی، سرور را از بخش عملیات راه‌اندازی مجدد کنید. بوت واقعی را پس از راه‌اندازی با اتصال به محیط بازیابی بررسی کنید.</p>}
      <div className="server-inline-actions"><Button variant="secondary" disabled={disabled || f?.rescueEnabled == null} onClick={() => ask(f?.rescueEnabled ? 'disable_rescue' : 'enable_rescue')}>{f?.rescueEnabled ? 'غیرفعال‌سازی حالت بازیابی' : 'فعال‌سازی حالت بازیابی'}</Button></div>
      <Button variant="secondary" onClick={openOperations}>تاریخچهٔ عملیات و راه‌اندازی مجدد</Button>
      {server.operations.find(operation => operation.action === 'enable_rescue' || operation.action === 'disable_rescue') && <>
        <p>پس از تأیید فعال‌سازی، رمز در همان نشست درخواست‌کننده فقط یک بار و تا مهلت نمایش‌داده‌شده قابل دریافت است. پنجرهٔ دریافت رمز حدود ۵ دقیقه است و با مهلت ۶۰ دقیقه‌ای بوت تفاوت دارد.</p>
        <ServerCredentialList server={server} reveal={reveal} rescueOnly />
      </>}
      <ServerIso key={server.id} server={server} disabled={disabled} ask={ask} />
      {f?.protection && <><p>حفاظت در برابر حذف: {f.protection.delete ? 'فعال' : 'غیرفعال'} · حفاظت در برابر نصب مجدد: {f.protection.rebuild ? 'فعال' : 'غیرفعال'}</p><div className="server-inline-actions"><Button variant="secondary" disabled={disabled} onClick={() => ask('change_protection', { delete: !f.protection!.delete, rebuild: f.protection!.rebuild })}>تغییر حفاظت حذف</Button><Button variant="secondary" disabled={disabled} onClick={() => ask('change_protection', { delete: f.protection!.delete, rebuild: !f.protection!.rebuild })}>تغییر حفاظت Rebuild</Button></div></>}
    </Card></div>
}
