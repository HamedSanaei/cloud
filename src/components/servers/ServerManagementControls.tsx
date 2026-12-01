import { useEffect, useRef, useState } from 'react'
import { Power, TriangleAlert } from 'lucide-react'
import { Button } from '../ui/Button'
import { Input } from '../ui/FormControls'
import { CopyableIp } from '../ui/CopyableIp'
import { Modal } from '../ui/Modal'
import { formatFaDateTime, formatToman } from '../../lib/format'
import { acknowledgeServerPassword, actionLabels, claimServerPassword, type ManagementAction, type PrimaryIpv4Quote, type ServerDetail, type ServerOperation } from '../../lib/serverManagement'

export function PrimaryIpv4Summary({ quote, unavailableReason }: { quote: PrimaryIpv4Quote; unavailableReason?: string }) {
  return <dl className="server-facts">
    <div><dt>IPv4 فعلی</dt><dd><CopyableIp value={quote.currentIp} unavailableReason={unavailableReason} /></dd></div>
    <div><dt>هزینهٔ یک‌باره</dt><dd>{formatToman(quote.feeRial / 10)}</dd></div>
    <div><dt>کیف پول پرداخت سرور</dt><dd>{quote.walletName ? quote.walletName + ' · ' : ''}{formatToman(quote.balanceRial / 10)}</dd></div>
  </dl>
}

export function PrimaryIpv4Warning() {
  return <p className="server-notice">تعویض آدرس به خاموشی موقت نیاز دارد و ممکن است چند دقیقه یا بیشتر طول بکشد. پس از تغییر، تنظیمات SSH، DNS، فایروال، فهرست‌های مجاز و در صورت نیاز شبکهٔ سیستم‌عامل را به‌روز کنید. تعرفهٔ مستمر IPv4 هتزنر جدا از این هزینهٔ یک‌باره است. مبلغ هنگام ثبت کنار گذاشته می‌شود و در صورت شکست یا نتیجهٔ نامشخص بازمی‌گردد.</p>
}

export function ServerPowerActionButton({ action, disabled, onClick }: { action: ManagementAction; disabled: boolean; onClick: () => void }) {
  return <Button variant={action === 'power_off' || action === 'reset' ? 'danger' : 'secondary'} className="server-power-action" icon={<Power size={18} />} disabled={disabled} onClick={onClick}>{actionLabels[action]}</Button>
}
export interface ProtectionChange { flag: 'delete' | 'rebuild'; from: boolean; to: boolean }
export function DestructiveConfirmation({ server, action, busy, error, onClose, onConfirm, children, protectionChange }: { server: ServerDetail; action: ServerOperation['action']; busy: boolean; error: string; onClose: () => void; onConfirm: () => void; children?: React.ReactNode; protectionChange?: ProtectionChange }) {
  const [typed, setTyped] = useState(''), [ack, setAck] = useState(false)
  const destructive = ['delete', 'rebuild'].includes(action)
  const forced = ['power_off', 'reset'].includes(action)
  const protectionLabel = protectionChange?.flag === 'delete' ? 'حذف' : 'نصب مجدد (Rebuild)'
  const intent = action === 'change_protection' && protectionChange ? `${protectionChange.to ? 'فعال‌سازی' : 'غیرفعال‌سازی'} حفاظت ${protectionLabel}` : actionLabels[action]
  return <Modal className={`server-management-modal ${action === 'delete' ? 'server-delete-modal' : action === 'change_protection' ? 'server-protection-modal' : ''}`} trapFocus open onClose={() => { if (!busy) onClose() }} title={intent} description={`سرور ${server.name} — ${server.providerIdentity}`}
    footer={<><Button variant="secondary" disabled={busy} onClick={onClose}>انصراف</Button><Button variant={destructive || forced ? 'danger' : 'primary'} disabled={busy || !ack || typed !== server.name || (action === 'change_protection' && !protectionChange)} onClick={onConfirm}>{busy ? 'در حال ثبت درخواست…' : `تأیید ${intent}`}</Button></>}>
    <div className="server-confirmation">
      {children}
      {action === 'change_protection' && (protectionChange ? <>
        <dl className="server-facts"><div><dt>نوع حفاظت</dt><dd>{protectionLabel}</dd></div><div><dt>وضعیت فعلی</dt><dd>{protectionChange.from ? 'فعال' : 'غیرفعال'}</dd></div><div><dt>وضعیت پس از تغییر</dt><dd>{protectionChange.to ? 'فعال' : 'غیرفعال'}</dd></div></dl>
        <p className="server-notice">{protectionChange.flag === 'delete'
          ? protectionChange.to ? 'این حفاظت مانع حذف سرور می‌شود تا زمانی که آن را غیرفعال کنید.' : 'پس از غیرفعال‌سازی حفاظت، حذف سرور مجاز می‌شود. این تغییر به‌خودی‌خود سرور را حذف نمی‌کند.'
          : protectionChange.to ? 'این حفاظت مانع نصب مجدد سیستم‌عامل می‌شود تا زمانی که آن را غیرفعال کنید.' : 'پس از غیرفعال‌سازی حفاظت، نصب مجدد سیستم‌عامل مجاز می‌شود. این تغییر به‌خودی‌خود نصب مجدد انجام نمی‌دهد.'}</p>
      </> : <p role="alert">نوع تغییر حفاظت قابل تأیید نیست؛ وضعیت سرور را دوباره بررسی کنید.</p>)}
      {(destructive || forced) && <p className="server-danger-note"><TriangleAlert size={20} />{action === 'delete' ? <>با حذف سرور «<bdi>{server.name}</bdi>»، داده‌های روی دیسک آن برای همیشه پاک می‌شوند.</> : destructive ? 'این عملیات داده‌های دیسک سرور را از بین می‌برد و بازگشت‌پذیر نیست.' : 'این فرمان بدون انتظار برای خاموش‌شدن نرم سیستم‌عامل اجرا می‌شود و ممکن است داده‌های ذخیره‌نشده از بین بروند.'}</p>}
      {action === 'delete' && <p className="server-notice">تمدید و برداشت‌های آیندهٔ همین سرور فقط پس از تأیید حذف در Hetzner به‌طور نهایی متوقف می‌شوند. منابع مستقل مانند Volume، Snapshot و IP ممکن است باقی بمانند. برای دورهٔ پیش‌پرداخت، بازپرداخت خودکار انجام نمی‌شود.</p>}
      <Input autoComplete="off" label={`برای تأیید، ${server.name} را دقیق تایپ کنید`} value={typed} onChange={event => setTyped(event.target.value)} disabled={busy} dir="ltr" />
      <label className="server-checkbox"><input type="checkbox" checked={ack} onChange={event => setAck(event.target.checked)} disabled={busy} />پیامدهای این عملیات روی سرور مشخص‌شده را می‌پذیرم.</label>
      {error && <p role="alert" className="server-danger-note">{error}</p>}
    </div>
  </Modal>
}
const operationLabels = { queued: 'در صف', dispatching: 'در حال ارسال', provider_accepted: 'پذیرفته‌شده توسط Hetzner', confirmed: 'با موفقیت انجام شد', outcome_unknown: 'نتیجه نامشخص', failed: 'ناموفق' }
export function ServerOperationStatus({ operation }: { operation: ServerOperation }) {
  const ip = operation.primaryIpv4
  const ipSteps: Record<string, string> = { shutdown: 'خاموشی نرم سرور', create: 'دریافت آدرس جدید', detach_old: 'جداسازی آدرس قبلی', attach_new: 'اتصال آدرس جدید', restart: 'روشن‌کردن سرور', remove_old: 'آزادسازی آدرس قبلی', detach_new: 'جداسازی آدرس جدید', restore_old: 'بازیابی آدرس قبلی', restart_old: 'بازیابی وضعیت برق', remove_new: 'آزادسازی آدرس جدید' }
  return <article className="server-operation" role="status"><div><strong>{actionLabels[operation.action] ?? 'عملیات سرور'}</strong><span className={`server-lifecycle server-lifecycle--${operation.status === 'confirmed' ? 'ready' : operation.status === 'failed' ? 'failed' : operation.status === 'outcome_unknown' ? 'outcome_unknown' : 'provisioning'}`}>{operationLabels[operation.status]}</span></div>
    <p>شناسه عملیات: <bdi>{operation.id}</bdi>{operation.actionId ? <> · Action ID: <bdi>{operation.actionId}</bdi></> : null}</p><small>{formatFaDateTime(operation.updatedAt)}</small>{operation.message && <p>{operation.message}</p>}
    {operation.action === 'resize' && operation.resize && <p>{operation.resize.startedAfterResize
      ? 'پس از تغییر پلن، روشن‌شدن سرور توسط ارائه‌دهنده مشاهده و ثبت شد؛ آغازکنندهٔ روشن‌شدن از این نتیجه مشخص نیست.'
      : `وضعیت برق مشاهده‌شده پس از تغییر پلن: ${operation.resize.powerAfter === 'active' ? 'روشن' : operation.resize.powerAfter === 'suspended' ? 'خاموش' : 'نامشخص'}`}</p>}
    {ip && <><p>{ip.step && ipSteps[ip.step]} · IPv4 قبلی <bdi dir="ltr">{ip.oldIp}</bdi>{ip.newIp && <> · IPv4 جدید <bdi dir="ltr">{ip.newIp}</bdi></>}</p>
      <p>{formatToman(ip.feeRial / 10)} · شناسه تراکنش <bdi>{ip.ledgerId}</bdi>{ip.refundId && <> · بازگشت وجه <bdi>{ip.refundId}</bdi></>}</p></>}
  </article>
}
export function ServerBillingTerminationState({ server }: { server: ServerDetail }) {
  return <section className="server-billing-termination"><h3>وضعیت برداشت</h3><strong>{server.billing.futureDebits === 'stopped' ? 'حذف قطعی تأیید شد؛ برداشت‌های آینده متوقف‌اند.' : server.billing.futureDebits === 'held_pending_confirmation' ? 'نتیجهٔ حذف هنوز نهایی نیست؛ تمدیدهای جدید موقتاً نگه داشته شده‌اند.' : 'اشتراک طبق دورهٔ خریداری‌شده محاسبه می‌شود.'}</strong><p>سوابق مالی قبلی حفظ می‌شوند. خاموش‌کردن VM هزینهٔ ارائه‌دهنده را متوقف نمی‌کند.</p></section>
}
export function OneTimePassword({ server, operationId, onClose, automatic = false }: {
  server: ServerDetail; operationId: string; onClose: () => void; automatic?: boolean
}) {
  const operation = server.operations.find(item => item.id === operationId)
  const [secret, setSecret] = useState<{ password: string; expiresAt: string } | null>(null), [busy, setBusy] = useState(false), [error, setError] = useState('')
  const mounted = useRef(true)
  const autoClaim = useRef<ReturnType<typeof claimServerPassword> | null>(null)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  useEffect(() => {
    if (!secret) return
    const clear = () => { setSecret(null); onClose() }
    const hide = () => { if (document.visibilityState === 'hidden') clear() }
    const timer = window.setTimeout(clear, Math.max(0, new Date(secret.expiresAt).getTime() - Date.now()))
    document.addEventListener('visibilitychange', hide)
    return () => { window.clearTimeout(timer); document.removeEventListener('visibilitychange', hide) }
  }, [secret, onClose])
  const failed = operation?.status === 'failed' || operation?.status === 'outcome_unknown'
  const confirmed = operation?.status === 'confirmed'
  useEffect(() => {
    if (!automatic || !confirmed) return
    let active = true
    const accept = (result: Awaited<ReturnType<typeof claimServerPassword>>) => {
      if (!active) return
      if (document.visibilityState === 'hidden') closeRef.current()
      else setSecret(result)
    }
    autoClaim.current ??= claimServerPassword(server.id, operationId)
    void autoClaim.current.then(accept, () => {
      if (active) setError('بازنشانی موفق بود. دریافت امن رمز در این پنجره ممکن نشد؛ وضعیت را در فهرست عملیات بررسی کنید.')
    })
    return () => { active = false }
  }, [automatic, confirmed, operationId, server.id])
  const claim = async () => {
    if (busy) return; setBusy(true)
    try { const result = await claimServerPassword(server.id, operationId); if (mounted.current) { if (document.visibilityState === 'hidden') onClose(); else setSecret(result) } }
    catch { if (mounted.current) setError('رمز قابل دریافت نیست، قبلاً نمایش داده شده یا عملیات هنوز تأیید نشده است.') }
    finally { if (mounted.current) setBusy(false) }
  }
  return <Modal className="server-management-modal" trapFocus open onClose={onClose} title={operation?.action === 'enable_rescue' ? 'رمز Rescue — فقط یک‌بار'
    : server.initialPasswordOperationId === operationId ? 'رمز اولیهٔ root — فقط یک‌بار' : 'رمز جدید root — فقط یک‌بار'}>
    <div className="server-secret-panel">
    {operation && <div className="server-secret-context">
      <strong>{actionLabels[operation.action]}</strong>
      <time dateTime={operation.createdAt}>{formatFaDateTime(operation.createdAt)}</time>
      <small>شناسهٔ عملیات <bdi dir="ltr">{operation.id}</bdi></small>
    </div>}
    <p className="server-notice">رمز را در محل امن نگه دارید. پس از بستن این پنجره یا خروج از تب، نمایش دوباره ممکن نیست.</p>
    {automatic && confirmed && <strong role="status">رمز عبور روت با موفقیت بازنشانی شد</strong>}
    {secret ? <><output className="server-password" dir="ltr">{secret.password}</output><div className="server-inline-actions"><Button onClick={() => { void navigator.clipboard.writeText(secret.password).catch(() => setError('کپی خودکار در این مرورگر ممکن نیست.')) }}>کپی رمز</Button><Button variant="secondary" onClick={() => { setSecret(null); void acknowledgeServerPassword(server.id, operationId); onClose() }}>مشاهده و دریافت شد</Button></div></> : automatic
      ? (failed ? <p role="alert">{operation?.status === 'failed' ? 'بازنشانی رمز ناموفق بود.' : 'نتیجهٔ بازنشانی هنوز قابل تأیید نیست. وضعیت را در بخش عملیات بررسی کنید.'}</p>
        : !error && <p role="status">{confirmed ? 'در حال دریافت امن رمز…' : 'در حال انتظار برای تأیید بازنشانی از ارائه‌دهنده…'}</p>)
      : <Button disabled={busy} onClick={claim}>دریافت امن رمز</Button>}
    {error && <p role="alert">{error}</p>}
    </div>
  </Modal>
}
