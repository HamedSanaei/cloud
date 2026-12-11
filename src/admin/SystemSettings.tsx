import { createContext, useContext, useRef, useState, type ReactNode } from 'react'
import { NavLink, Outlet, useLocation, useNavigate, useOutletContext, useSearchParams } from 'react-router-dom'
import { adminApi } from './api'
import { useAuth } from '../auth/AuthContext'
import { CreditCard, Database, FileClock, Settings2, WalletCards } from 'lucide-react'
import { apiGet, apiPost, systemBinary } from '../lib/apiClient'
import { useApiQuery } from '../hooks/useApiQuery'
import { Button } from '../components/ui/Button'
import { Card } from '../components/ui/Card'
import { Input, Select, Toggle } from '../components/ui/FormControls'
import { Modal } from '../components/ui/Modal'
import { formatToman, toAsciiDigits } from '../lib/format'
import { iranResources, iranRateMaximum, type IranResource, type IranTariffs } from '../../backend/src/contracts/home-tariffs'
import { isCreationCoverageDays, maxCreationCoverageDays } from '../../backend/src/contracts/creation-funding'
import type { AccountRole } from '../../backend/src/contracts/account-role'
import './system-settings.css'

const base = '/admin/settings'
type RunSensitive = (action: string, payload: unknown, summary: string, execute: (proof: string) => Promise<void>) => void
const ActionContext = createContext<RunSensitive>(() => undefined)
export const useSensitive = () => useContext(ActionContext)
const post = async <T,>(url: string, data: unknown, key?: string) => (await apiPost<{ data: T }>(base + url, data, key ? { headers: { 'idempotency-key': key } } : undefined)).data
const get = async <T,>(url: string) => (await apiGet<{ data: T }>(base + url)).data
const authorizeSensitive = async (action: string, payload: unknown) => (await post<{ proof: string }>('/authorize', { action, payload })).proof
const errorText = (e: unknown) => e instanceof Error ? e.message : 'عملیات تکمیل نشد.'
const rial = (value: number) => new Intl.NumberFormat('fa-IR').format(value) + ' ریال'
const countLabel: Record<string,string> = { users: 'کاربران', tickets: 'تیکت‌ها', wallets: 'کیف پول‌ها', wallet_transactions: 'گردش‌های مالی', orders: 'سفارش‌ها', order_items: 'اقلام سفارش', order_events: 'رویدادهای سفارش', invoices: 'فاکتورها', invoice_items: 'اقلام فاکتور', subscriptions: 'اشتراک‌ها', subscription_events: 'رویدادهای اشتراک', renewal_attempts: 'تلاش‌های تمدید', servers: 'سرورها', provider_operations: 'عملیات سرویس‌دهنده', wallet_payments: 'پرداخت‌ها', gateway_credentials: 'نسخه‌های مرچنت', admin_adjustments: 'تعدیل‌های مالی', pricing_rules: 'قواعد قیمت‌گذاری' }
const label = (value: string) => ({ active: 'فعال', disabled: 'غیرفعال', pending: 'در انتظار', backup: 'پشتیبان', upload: 'فایل بارگذاری‌شده', rehearsal: 'آزمایش بازیابی', restore: 'بازیابی', completed: 'تکمیل‌شده', failed: 'ناموفق', running: 'در حال اجرا', queued: 'در صف', awaiting_approval: 'در انتظار تکمیل', interrupted: 'قطع‌شده؛ نیازمند بررسی', rolled_back: 'بازگردانی ایمن انجام شد', deleted: 'حذف‌شده', preflight: 'پیش‌بررسی', dumping: 'تهیه پشتیبان', encrypted: 'رمزگذاری‌شده', authenticated: 'اصالت تأیید شد', verified: 'صحت‌سنجی موفق', pre_backup: 'پشتیبان پیش از بازیابی', restoring: 'در حال بازیابی', rollback: 'بازگردانی ایمن', retention_expired: 'پایان دوره نگهداری' } as Record<string,string>)[value] || value
function date(value: string) { return new Date(value).toLocaleString('fa-IR', { timeZone: 'Asia/Tehran' }) }
interface Capabilities { allowed: boolean; encryptionReady: boolean; backupsEnabled: boolean; restoreEnabled: boolean; maxUploadBytes: number; dualApprovalRial: number }
function SimpleAdminActions({ children }: { children: ReactNode }) {
  const [error, setError] = useState('')
  const inFlight = useRef(false)
  const run: RunSensitive = (action, payload, _summary, execute) => {
    if (inFlight.current) return
    inFlight.current = true
    setError('')
    void (async () => {
      try {
        const proof = await authorizeSensitive(action, payload)
        await execute(proof)
      } catch (failure) {
        setError(errorText(failure))
      } finally {
        inFlight.current = false
      }
    })()
  }
  return <ActionContext.Provider value={run}>
    {children}
    {error ? <p role="alert" className="system-error">{error}</p> : null}
  </ActionContext.Provider>
}
export function SystemSettingsLayout() {
  const { pathname } = useLocation()
  const capabilities = useApiQuery(() => get<Capabilities>('/capabilities'), [pathname])
  const isOutbound = pathname.replace(/\/$/, '').endsWith('/outbound')
  return <div className="page-stack system-settings"><header><h1><Settings2 /> تنظیمات فروشگاه</h1><p>درگاه، رویدادها، پشتیبان‌گیری و عملیات مالی امن</p></header>
    {capabilities.data?.allowed && <nav className="system-tabs" aria-label="بخش‌های تنظیمات فروشگاه">{[
      { to: 'sms', label: 'پیامک‌های پارس‌گرین', icon: Settings2 }, { to: 'gateway', label: 'درگاه‌ها', icon: CreditCard }, { to: 'logs', label: 'لاگ‌ها', icon: FileClock },
      { to: 'backups', label: 'پشتیبان‌گیری و بازیابی', icon: Database }, { to: 'finance', label: 'عملیات مالی کاربران', icon: WalletCards },
      { to: 'tabapay', label: 'تراکنش‌های تاباپی', icon: CreditCard },
      { to: 'iran-tariffs', label: 'تعرفهٔ سرور ایران', icon: Settings2 },
      { to: 'primary-ipv4', label: 'تعرفهٔ تعویض IPv4', icon: Settings2 },
      { to: 'hetzner-margin', label: 'تنظیم سود سرورهای هتزنر', icon: Settings2 },
      { to: 'outbound', label: 'شبکه و پراکسی خروجی', icon: Settings2 },
      { to: 'ticket-email', label: 'گیرندگان ایمیل تیکت‌ها', icon: Settings2 },
      { to: 'admin-roles', label: 'نقش مدیران', icon: Settings2 },
    ].map(({ to, label, icon: Icon }) => <NavLink key={to} to={to}><Icon size={19} />{label}</NavLink>)}</nav>}
    {capabilities.loading ? <p role="status">در حال بررسی دسترسی…</p> : capabilities.error ? <p role="alert">{capabilities.error}</p> : !capabilities.data?.allowed ? <Card><h2>دسترسی مدیریت مجاز نیست</h2><p>این بخش فقط برای سوپرادمین فعال قابل استفاده است.</p></Card> : <SimpleAdminActions>{!capabilities.data.encryptionReady && !isOutbound ? <Card><h2>کلید رمزگذاری آماده نیست</h2><p>برای تغییر مرچنت TabaPay باید STORE_SECRET_KEY مستقل و پایدار در تنظیمات محافظت‌شده سرور ثبت شود. سایر بخش‌های مدیریتی قابل مشاهده و استفاده هستند و عملیات Backup نیز به تنظیمات مستقل خود نیاز دارد.</p></Card> : null}<Outlet context={capabilities.data} /></SimpleAdminActions>}
  </div>
}
export function SystemTicketEmail() {
  const current = useApiQuery(adminApi.ticketEmailRecipients)
  if (current.loading) return <p role="status">در حال دریافت گیرندگان…</p>
  if (current.error || !current.data) return <Card><p role="alert">{current.error ?? 'فهرست در دسترس نیست.'}</p>
    <Button variant="secondary" onClick={current.refetch}>تلاش دوباره</Button></Card>
  return <TicketEmailRecipients initial={current.data} />
}

function TicketEmailRecipients({ initial }: { initial: string[] }) {
  const [emails, setEmails] = useState(initial.join('\n'))
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  return <Card><h2>گیرندگان ایمیل تیکت‌ها</h2>
    <form className="form-stack" onSubmit={async event => {
      event.preventDefault()
      if (saving) return
      setSaving(true); setError(''); setNotice('')
      try {
        const saved = await adminApi.saveTicketEmailRecipients(emails.split(/\r?\n/).map(email => email.trim()).filter(Boolean))
        setEmails(saved.join('\n')); setNotice('فهرست ذخیره شد و از تیکت بعدی اعمال می‌شود.')
      } catch (failure) { setError(errorText(failure)) }
      finally { setSaving(false) }
    }}>
      <label className="field">نشانی ایمیل مدیران، هر نشانی در یک خط
        <textarea dir="ltr" rows={6} maxLength={12750} disabled={saving} value={emails} onChange={event => setEmails(event.target.value)} /></label>
      <p>با ذخیرهٔ فهرست خالی، ارسال ایمیل تیکت جدید متوقف می‌شود.</p>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      <div><Button type="submit" disabled={saving}>ذخیرهٔ گیرندگان</Button></div>
    </form>
  </Card>
}

export function SystemAdminRoles() {
  const { user, refresh } = useAuth()
  const navigate = useNavigate()
  type RoleAccount = { id: string; email: string | null; role: AccountRole }
  const accounts = useApiQuery(() => get<RoleAccount[]>('/admin-roles'))
  const [id, setId] = useState(''), [password, setPassword] = useState(''), [totp, setTotp] = useState('')
  const [confirmed, setConfirmed] = useState(false), [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState(''), [error, setError] = useState('')
  const [query, setQuery] = useState(''), [candidate, setCandidate] = useState<RoleAccount | null>(null), [looking, setLooking] = useState(false)
  const [role, setRole] = useState<AccountRole | ''>('')
  const roles: Record<AccountRole, string> = { user: 'کاربر عادی', admin: 'مدیر سامانه', super_admin: 'سوپرادمین با دسترسی کامل' }
  const options = [...(accounts.data ?? []), ...(candidate && !accounts.data?.some(account => account.id === candidate.id) ? [candidate] : [])]
  const target = options.find(account => account.id === id)
  return <Card><h2>نقش مدیران فعال</h2><p>مدیر سامانه به پنل مدیریت دسترسی دارد. تنظیمات محافظت‌شده و اعطای نقش در اختیار سوپرادمین است.</p>
    <form className="form-stack" onSubmit={async event => {
      event.preventDefault()
      if (looking || saving || !query.trim()) return
      setLooking(true); setId(''); setCandidate(null); setRole(''); setConfirmed(false); setNotice(''); setError('')
      try {
        const found = await post<RoleAccount | null>('/admin-roles/lookup', { query })
        if (!found) { setNotice('حساب فعال و تأییدشده‌ای پیدا نشد.'); return }
        setCandidate(found); setId(found.id)
      } catch (failure) { setError(errorText(failure)) }
      finally { setLooking(false) }
    }}>
      <Input label="ایمیل یا شمارهٔ همراه حساب" dir="ltr" value={query} disabled={looking || saving}
        onChange={event => { setQuery(event.target.value); setCandidate(null); setId(''); setRole(''); setConfirmed(false) }} />
      <Button type="submit" variant="secondary" disabled={looking || saving || !query.trim()}>یافتن حساب</Button>
    </form>
    {accounts.loading && <p role="status">در حال دریافت مدیران…</p>}
    {accounts.error && <p role="alert">{accounts.error}</p>}
    <form className="form-stack" onSubmit={async event => {
      event.preventDefault()
      if (saving || looking || !target || !confirmed || !role || role === target.role) return
      setSaving(true); setError(''); setNotice('')
      try {
        await post('/admin-roles', { id, role, expectedRole: target.role, password, totp: totp || undefined, confirm: true })
        if (id === user?.id) { await refresh(); navigate(role === 'user' ? '/dashboard' : '/admin', { replace: true }); return }
        setId(''); setRole(''); setCandidate(null); setNotice('نقش حساب به‌روزرسانی شد.'); accounts.refetch()
      } catch (failure) { setError(errorText(failure)) }
      finally { setPassword(''); setTotp(''); setConfirmed(false); setSaving(false) }
    }}>
      <Select label="حساب مدیر" value={id} disabled={looking || saving} onChange={event => { setId(event.target.value); setRole(''); setConfirmed(false) }} required>
        <option value="">انتخاب حساب</option>
        {options.map(account => <option key={account.id} value={account.id}>{account.email || account.id} ({roles[account.role]})</option>)}
      </Select>
      {target && <>
        <p>حساب انتخاب‌شده <bdi>{target.email || target.id}</bdi> · نقش فعلی {roles[target.role]}</p>
        <Select label="نقش جدید" value={role} required disabled={saving} onChange={event => { setRole(event.target.value as AccountRole | ''); setConfirmed(false) }}>
          <option value="">انتخاب سطح دسترسی</option>
          {(Object.keys(roles) as AccountRole[]).filter(value => value !== target.role).map(value => <option key={value} value={value}>{roles[value]}</option>)}
        </Select>
        <Input label="رمز فعلی خودتان" type="password" autoComplete="current-password" value={password} onChange={event => setPassword(event.target.value)} required />
        <Input label="کد دومرحله‌ای خودتان (اگر فعال است)" dir="ltr" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" value={totp} onChange={event => setTotp(event.target.value)} />
        {role && <Toggle label={`تغییر نقش به ${roles[role]} را تأیید می‌کنم`} checked={confirmed} onChange={setConfirmed} />}
        <Button type="submit" disabled={saving || !role || !confirmed}>ثبت تغییر نقش</Button>
      </>}
    </form>
    {notice && <p role="status">{notice}</p>}{error && <p role="alert">{error}</p>}
  </Card>
}
type IranTariffSettings = IranTariffs & { published: boolean }
const resources = Object.keys(iranResources) as IranResource[]
export function SystemIranTariffs() {
  const tariffs = useApiQuery(() => get<IranTariffSettings | null>('/iran-tariffs'))
  const [draft, setDraft] = useState<Partial<IranTariffSettings>>({})
  const [notice, setNotice] = useState(''), [busy, setBusy] = useState(false)
  if (tariffs.loading) return <p role="status">در حال دریافت تعرفه…</p>
  if (tariffs.error) return <p role="alert">{tariffs.error}</p>
  const value = { rates: { outbound: null, inbound: null, cpu: null, ram: null }, trafficUnit: 'TB', tax: 'excluded', published: false, ...tariffs.data, ...draft } satisfies IranTariffSettings
  return <Card><h2>تعرفهٔ ماهانهٔ منابع آسیاتک</h2><p>نرخ مصوب فروش به ریال وارد شود. ردیف خالی برای استعلام نمایش داده می‌شود.</p>
    <form className="form-stack" onSubmit={async event => {
      event.preventDefault()
      if (busy) return
      setBusy(true); setNotice('')
      try { await post('/iran-tariffs', value); tariffs.refetch(); setDraft({}); setNotice('تعرفه ذخیره شد.') }
      catch (error) { setNotice(errorText(error)) }
      finally { setBusy(false) }
    }}>
      {resources.map(resource => <Input key={resource} label={`${iranResources[resource]} (ریال)`} type="number" min={0} max={iranRateMaximum} step={1}
        value={value.rates[resource] ?? ''} onChange={event => setDraft({ ...draft, rates: { ...value.rates, [resource]: event.target.value === '' ? null : Number(event.target.value) } })} />)}
      <p>مبلغ هر ردیف ترافیک به ازای ۱ TB ده‌دهی است.</p>
      <Select label="مالیات" value={value.tax} onChange={event => setDraft({ ...draft, tax: event.target.value === 'included' ? 'included' : 'excluded' })}><option value="excluded">بدون مالیات</option><option value="included">شامل مالیات</option></Select>
      <Toggle label="انتشار نرخ‌های تأییدشده در صفحهٔ اصلی" checked={value.published} onChange={published => setDraft({ ...draft, published })} />
      <Button type="submit" disabled={busy}>ذخیرهٔ تعرفه</Button><p role="status">{notice}</p>
    </form>
  </Card>
}
type IpPricing = { feeRial: number; history: Array<{ actorId: string; createdAt: string; metadata: { previousRial: number; feeRial: number } }> }
export function SystemPrimaryIpv4Pricing() {
  const path = '/primary-ipv4-pricing/hetzner'
  const query = useApiQuery(() => get<IpPricing>(path))
  const [draft, setDraft] = useState(''), [busy, setBusy] = useState(false), [error, setError] = useState('')
  const value = Number(draft)
  if (query.loading && !query.data) return <p role="status">در حال دریافت تعرفه…</p>
  if (query.error || !query.data) return <p role="alert">{query.error || 'تعرفه دریافت نشد.'}</p>
  return <Card><h2>تعرفهٔ تعویض IPv4 اصلی هتزنر</h2><p>هزینهٔ فعلی {formatToman(query.data.feeRial / 10)} است. درخواست‌های ثبت‌شده با همان مبلغ قبلی ادامه پیدا می‌کنند.</p>
    <form className="form-stack" onSubmit={async event => {
      event.preventDefault()
      if (busy || !Number.isInteger(value) || value < 1 || value > 100_000_000) return
      setBusy(true); setError('')
      try { await post(path, { feeRial: value * 10, confirm: true }); setDraft(''); query.refetch() }
      catch (failure) { setError(errorText(failure)) }
      finally { setBusy(false) }
    }}>
      <Input label="تعرفهٔ جدید (تومان)" type="number" min={1} max={100_000_000} step={1} required value={draft} onChange={event => setDraft(event.target.value)} />
      <Button type="submit" disabled={busy || !draft}>تأیید و ثبت تعرفه</Button>
      {error && <p role="alert">{error}</p>}
    </form>
    <h3>آخرین تغییرات تعرفه</h3>
    {query.data.history.length ? <ul>{query.data.history.map(entry => <li key={`${entry.actorId}:${entry.createdAt}`}>
      {date(entry.createdAt)} · <bdi>{entry.actorId}</bdi> · {formatToman(entry.metadata.previousRial / 10)} ← {formatToman(entry.metadata.feeRial / 10)}
    </li>)}</ul> : <p>تغییری ثبت نشده است.</p>}
  </Card>
}
interface Gateway { enabled: boolean; sandbox: boolean; configured: boolean; source: string; maskedMerchant: string; domain: string; callbackUrl: string; returnUrl: string; versions: Array<{ fingerprint: string; suffix: string; createdAt: string }> }
export function SystemGateway() {
  const capabilities = useOutletContext<Capabilities>()
  const query = useApiQuery(() => get<Gateway>('/gateway')), sensitive = useSensitive()
  const [merchant, setMerchant] = useState(''), [version, setVersion] = useState(''), [enabled, setEnabled] = useState<boolean | null>(null), [sandbox, setSandbox] = useState<boolean | null>(null)
  const [notice, setNotice] = useState('')
  const data = query.data
  if (query.loading) return <p role="status">در حال دریافت درگاه…</p>
  if (!data || query.error) return <p role="alert">{query.error || 'درگاه دریافت نشد.'}</p>
  return <div className="system-columns"><Card><h2>درگاه تاباپی</h2><dl className="system-facts"><dt>وضعیت</dt><dd>{data.enabled ? 'فعال' : 'غیرفعال'} · {data.sandbox ? 'آزمایشی' : 'عملیاتی'}</dd><dt>مرچنت</dt><dd dir="ltr">{data.maskedMerchant || 'تنظیم نشده'}</dd><dt>منبع تنظیمات</dt><dd>{data.source === 'store' ? 'تنظیمات رمزگذاری‌شدهٔ فروشگاه' : 'محیط سرور'}</dd><dt>دامنه</dt><dd dir="ltr">{data.domain}</dd><dt>Callback</dt><dd dir="ltr">{data.callbackUrl}</dd><dt>بازگشت</dt><dd dir="ltr">{data.returnUrl}</dd></dl>
    <form className="form-stack" onSubmit={e => { e.preventDefault(); const payload = { enabled: enabled ?? data.enabled, sandbox: sandbox ?? data.sandbox, ...(merchant ? { merchant } : version ? { version } : {}), confirm: true }
      sensitive('gateway.update', payload, `ثبت تنظیمات درگاه برای ${data.domain}؛ نسخه‌های قبلی برای Verify پرداخت‌های قبلی حفظ می‌شوند.`, async proof => { await post('/gateway', { ...payload, proof }); setMerchant(''); setVersion(''); setNotice('تنظیمات بدون Restart اعمال شد.'); query.refetch() }) }}>
      <Toggle label="فعال بودن درگاه برای پرداخت‌های جدید" checked={enabled ?? data.enabled} onChange={setEnabled} /><Toggle label="محیط آزمایشی (فقط توسعه)" checked={sandbox ?? data.sandbox} onChange={setSandbox} />
      <Input label="مرچنت جدید (اختیاری)" type="password" autoComplete="off" placeholder="UUID" value={merchant} onChange={e => { setMerchant(e.target.value.trim()); setVersion('') }} hint="خالی بماند تا اعتبارنامهٔ فعلی حفظ شود؛ مقدار کامل در GET برگردانده نمی‌شود." />
      <Select label="بازگشت به نسخهٔ قبلی" value={version} onChange={e => { setVersion(e.target.value); setMerchant('') }}><option value="">حفظ نسخهٔ فعلی</option>{data.versions.map(v => <option key={v.fingerprint} value={v.fingerprint}>••••{v.suffix} — {date(v.createdAt)}</option>)}</Select>
      <Button type="submit" disabled={!capabilities.encryptionReady}>بازبینی و ثبت امن</Button>
    </form></Card><Card><h2>بررسی اتصال و دامنه</h2><p>تعویض مرچنت، دامنهٔ تأییدشده نزد تاباپی را تغییر نمی‌دهد. پیام خطای مرچنت و عدم تطابق دامنه جداگانه ثبت می‌شود. نبود Referer در مرورگر نیز می‌تواند مانع نمایش فرم درگاه شود.</p>
      <Button variant="secondary" onClick={() => sensitive('gateway.diagnose', { confirm: true }, 'فقط بررسی دسترسی شبکه و تنظیمات؛ هیچ تراکنش مالی ساخته نمی‌شود.', async proof => { const result = await post<{ reachable: boolean; credential: string; message: string }>('/gateway/diagnose', { confirm: true, proof }); setNotice(`دسترسی شبکه: ${result.reachable ? 'برقرار' : 'ناموفق'}؛ قالب مرچنت: ${result.credential === 'invalid_format' ? 'نامعتبر' : 'معتبر، تأیید ارائه‌دهنده انجام نشده'}. ${result.message}`) })}>بررسی بدون تراکنش</Button>
      <p role="status">{notice}</p></Card></div>
}
interface LogEvent { id: string; createdAt: string; level: string; service: string; event: string; actorId: string | null; requestId: string | null; metadata: Record<string, unknown> }
interface Page<T> { items: T[]; total: number; page: number; pages: number }
interface RenewalAlert {
  id: string; level: 'warn' | 'critical'; status: 'active' | 'acknowledged' | 'resolved'; code: string
  subscriptionId?: string; serverId?: string; dueAt?: string; lastPaidAt?: string; lastSeenAt: string; overduePeriods: number; fxAgeMs?: number
  shutdown?: {
    blockedAt: string; operationId?: string; action?: string; status?: string; startedAt?: string
    providerState: string; syncedAt?: string
  }
}
function RenewalAlerts() {
  const alerts = useApiQuery(() => get<RenewalAlert[]>('/renewal-alerts'))
  const [notice, setNotice] = useState('')
  const count = alerts.data?.filter(item => item.level === 'critical' && item.status !== 'resolved').length ?? 0
  return <Card><h2>هشدارهای تمدید ساعتی · <span>{count.toLocaleString('fa-IR')} خطرناک</span></h2>
    <Button variant="secondary" onClick={alerts.refetch}>به‌روزرسانی هشدارها</Button>
    {alerts.error && <p role="alert">{alerts.error}</p>}
    {alerts.loading && <p role="status">در حال دریافت…</p>}
    {alerts.data?.map(item => <details key={item.id} className={`system-record ${item.level === 'critical' && item.status !== 'resolved' ? 'system-critical' : ''}`}>
      <summary>{item.level === 'critical' ? 'خطرناک' : 'هشدار'} · {item.status === 'resolved' ? 'رفع‌شده' : item.status === 'acknowledged' ? 'مشاهده‌شده' : 'فعال'} · <bdi>{item.shutdown ? 'خاموشی خودکار به علت کمبود اعتبار تأیید نشده است' : item.code}</bdi></summary>
      {item.shutdown && <>
        <p>شروع کمبود اعتبار {date(item.shutdown.blockedAt)} · آخرین وضعیت ثبت‌شده نزد ارائه‌دهنده <bdi>{item.shutdown.providerState}</bdi> · {item.shutdown.syncedAt ? date(item.shutdown.syncedAt) : 'زمان همگام‌سازی نامشخص'}</p>
        {item.shutdown.operationId && item.shutdown.startedAt ? <p>
          {item.shutdown.action === 'reset_password' ? 'بازنشانی رمز' : <bdi>{item.shutdown.action}</bdi>} · <bdi>{item.shutdown.status}</bdi>
          {' · سن عملیات هنگام بررسی '}{Math.floor((Date.parse(item.lastSeenAt) - Date.parse(item.shutdown.startedAt)) / 60000).toLocaleString('fa-IR')} دقیقه
          {' · شناسهٔ عملیات '}<bdi>{item.shutdown.operationId}</bdi>
        </p> : <p>عملیات خاموشی ثبت نشده است.</p>}
        {item.serverId && <NavLink to={`/admin/servers/${item.serverId}`}>بررسی سرور</NavLink>}
      </>}
      <p>آخرین مشاهده {date(item.lastSeenAt)}{item.fxAgeMs === undefined ? '' : ` · سن نرخ ${Math.floor(item.fxAgeMs / 60000).toLocaleString('fa-IR')} دقیقه`}</p>
      {item.subscriptionId && <p>اشتراک <bdi>{item.subscriptionId}</bdi> · سرور <bdi>{item.serverId || '—'}</bdi></p>}
      {item.dueAt && <p>اولین سررسید {date(item.dueAt)} · دوره‌های معوق {item.overduePeriods.toLocaleString('fa-IR')}</p>}
      {item.lastPaidAt && <p>آخرین برداشت {date(item.lastPaidAt)}</p>}
      {item.status === 'active' && <Button variant="secondary" onClick={async () => {
        try { await post('/renewal-alerts/' + encodeURIComponent(item.id) + '/acknowledge', {}); alerts.refetch(); setNotice('مشاهده ثبت شد.') }
        catch (err) { setNotice(errorText(err)) }
      }}>ثبت مشاهده</Button>}
    </details>)}
    <p role="status">{notice}</p>
  </Card>
}
export function SystemLogs() {
  const [page, setPage] = useState(1), [level, setLevel] = useState(''), [service, setService] = useState(''), [event, setEvent] = useState(''), [actorId, setActorId] = useState(''), [search, setSearch] = useState(''), [from, setFrom] = useState(''), [to, setTo] = useState('')
  const [detail, setDetail] = useState<LogEvent | null>(null), [notice, setNotice] = useState('')
  const sensitive = useSensitive(), [filters, setFilters] = useState<Record<string, string | number>>({ level: '', service: '', event: '', actorId: '', search: '' })
  const query = useApiQuery(() => get<Page<LogEvent>>('/logs?' + new URLSearchParams(Object.entries({ ...filters, page, limit: 20 }).map(([k, v]) => [k, String(v)]))), [page, filters])
  return <div className="page-stack"><RenewalAlerts /><Card><h2>رویدادهای سیستم و Audit</h2><p>زمان‌ها با منطقهٔ Asia/Tehran نمایش داده می‌شوند. اطلاعات محرمانه و متن خام خطاها حذف شده‌اند؛ جست‌وجو بر اساس نام رخداد یا شناسهٔ درخواست است.</p>
    <form className="system-filter" onSubmit={e => { e.preventDefault(); setPage(1); setFilters({ level, service, event, actorId, search, ...(from ? { from: new Date(from).toISOString() } : {}), ...(to ? { to: new Date(to).toISOString() } : {}) }) }}>
      <Input label="جست‌وجو" value={search} onChange={e => setSearch(e.target.value)} /><Input label="نوع رخداد" value={event} onChange={e => setEvent(e.target.value)} /><Input label="شناسهٔ کاربر / مدیر" value={actorId} onChange={e => setActorId(e.target.value)} />
      <Select label="شدت" value={level} onChange={e => setLevel(e.target.value)}><option value="">همه</option><option value="info">اطلاعات</option><option value="warn">هشدار</option><option value="error">خطا</option><option value="critical">خطرناک</option></Select><Select label="سرویس" value={service} onChange={e => setService(e.target.value)}><option value="">همه</option>{['audit', 'billing', 'api', 'worker', 'cloud-api', 'cloud-server', 'cloud-worker', 'cloud-migrate'].map(s => <option key={s}>{s}</option>)}</Select>
      <Input label="از زمان" type="datetime-local" value={from} onChange={e => setFrom(e.target.value)} /><Input label="تا زمان" type="datetime-local" value={to} onChange={e => setTo(e.target.value)} /><Button type="submit">اعمال فیلتر</Button>
    </form>
    <Button variant="secondary" onClick={() => { const payload = { ...filters, page, limit: 20 }; sensitive('logs.export', payload, 'دریافت حداکثر ۱۰۰۰ رخداد پاک‌سازی‌شده با ثبت Audit.', async proof => { const data = await apiPost(base + '/logs/export', { ...payload, proof }); download(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }), 'system-events.json'); setNotice('خروجی آماده شد.') }) }}>دریافت خروجی امن</Button>
    {query.error ? <p role="alert">{query.error}</p> : null}{query.loading ? <p role="status">در حال دریافت…</p> : query.data?.items.map(item => <button className={`system-log ${item.level === 'critical' ? 'system-critical' : ''}`} key={item.id} onClick={() => setDetail(item)}><time>{date(item.createdAt)}</time><strong dir="ltr">{item.event}</strong><span>{item.level === 'critical' ? 'خطرناک' : item.level} · {item.service}</span><small dir="ltr">{item.requestId || item.actorId}</small></button>)}
    {!query.loading && !query.data?.items.length ? <p>رویدادی با این فیلترها یافت نشد.</p> : null}<Pagination page={page} pages={query.data?.pages ?? 0} setPage={setPage} /><p role="status">{notice}</p>
  </Card><Modal trapFocus open={!!detail} onClose={() => setDetail(null)} title="جزئیات رویداد"><pre className="system-json" dir="ltr">{JSON.stringify(detail, null, 2)}</pre></Modal></div>
}
function Pagination({ page, pages, setPage }: { page: number; pages: number; setPage: (n: number) => void }) { return <div className="system-pagination"><Button variant="secondary" disabled={page <= 1} onClick={() => setPage(page - 1)}>قبلی</Button><span>صفحهٔ {page} از {Math.max(1, pages)}</span><Button variant="secondary" disabled={page >= pages} onClick={() => setPage(page + 1)}>بعدی</Button></div> }
function download(blob: Blob, name: string) { const url = URL.createObjectURL(blob), link = document.createElement('a'); link.href = url; link.download = name; link.click(); window.setTimeout(() => URL.revokeObjectURL(url), 1000) }

interface FinancialUser { id: string; name: string; email: string; mobile: string; status: string; wallets: Array<{ id: string; name: string; balanceRial: number }> }
function MarketFxStatus() {
  type Status = { market: 'EUR' | 'USDT'; health: string; rate: string | null; lastSuccessAt: string | null; validUntil: string | null; failures: number; error: string | null }
  const fx = useApiQuery(() => get<Status[]>('/finance/fx-status'))
  const labels: Record<string, string> = { missing: 'ثبت نشده', expired: 'منقضی', expiring: 'نزدیک انقضا', fresh: 'معتبر' }
  return <Card><h2>سلامت نرخ ارز آبان‌تتر</h2>
    <p>نرخ یورو از EURIRT و مبنای قیمت‌گذاری دلاری از USDTIRT، با تبدیل تومان به ریال، ثبت می‌شود.</p>
    {fx.loading ? <p role="status">در حال بررسی…</p> : fx.error ? <p role="alert">{fx.error}</p> : fx.data?.map(item =>
      <section key={item.market} className="system-record">
        <strong>{item.market} · {labels[item.health] ?? item.health}</strong>
        <p>آخرین نرخ {item.rate ? rial(Number(item.rate)) : 'ثبت نشده'} · زمان ثبت {item.lastSuccessAt ? date(item.lastSuccessAt) : '—'} · اعتبار تا {item.validUntil ? date(item.validUntil) : '—'}</p>
        {item.failures > 0 && <p role="status">شکست‌های پیاپی {item.failures} · علت <bdi>{item.error}</bdi></p>}
      </section>)}
    <Button variant="secondary" disabled={fx.loading} onClick={fx.refetch}>به‌روزرسانی وضعیت نرخ</Button>
  </Card>
}
interface Adjustment { ownerEmail?: string; ownerName?: string; walletName?: string; id: string; actorId: string; userId: string; walletId: string; direction: string; amountRial: number; status: string; reason: string; reference: string; beforeRial: number | null; afterRial: number | null; createdAt: string }
function LinkOrderRefund() {
  const [params] = useSearchParams()
  const [orderId, setOrderId] = useState(params.get('refundOrder') ?? '')
  const [adjustmentId, setAdjustmentId] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const [notice, setNotice] = useState('')
  const sensitive = useSensitive()
  const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
  return <Card><h2>اتصال بازپرداخت به سفارش ردشده</h2>
    <p>شناسهٔ تعدیل تکمیل‌شده‌ای را وارد کنید که وجه همان خرید را به کیف پول مشتری بازگردانده است. این ثبت، موجودی را تغییر نمی‌دهد.</p>
    <form className="form-stack" onSubmit={event => {
      event.preventDefault()
      if (!confirmed || !uuid.test(orderId.trim()) || !uuid.test(adjustmentId.trim())) return
      const input = { orderId: orderId.trim(), adjustmentId: adjustmentId.trim(), confirm: true }
      setNotice('')
      sensitive('wallet.link-refund', input, 'اتصال اعتبار ثبت‌شده به سفارش ردشده', async proof => {
        await post('/finance/order-refunds/link', { ...input, proof })
        setConfirmed(false)
        setNotice('بازپرداخت در پیگیری سفارش ثبت شد.')
      })
    }}>
      <Input label="شناسهٔ سفارش ردشده" dir="ltr" required value={orderId} onChange={event => { setOrderId(event.target.value); setConfirmed(false) }} />
      <Input label="شناسهٔ تعدیل کیف پول" dir="ltr" required value={adjustmentId} onChange={event => { setAdjustmentId(event.target.value); setConfirmed(false) }} />
      <label><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} /> تأیید می‌کنم این تعدیل بازپرداخت همین سفارش است.</label>
      <Button type="submit" disabled={!confirmed || !uuid.test(orderId.trim()) || !uuid.test(adjustmentId.trim())}>ثبت ارتباط بازپرداخت</Button>
    </form>
    {notice && <p role="status">{notice}</p>}
  </Card>
}
function CreationFundingSettings() {
  const query = useApiQuery(() => get<{ minimumCoverageDays: number }>('/creation-funding'))
  const [input, setInput] = useState<string>()
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState<{ text: string; error?: boolean }>()
  const saved = query.data?.minimumCoverageDays
  const value = input ?? (saved === undefined ? '' : String(saved))
  const days = Number(value)
  return <Card>
    <h2>سیاست پوشش کیف پول</h2>
    <p>این تنظیم شرط موجودی ایجاد سرور و پوشش تعهدات کیف پول را تعیین می‌کند. پیش‌پرداخت ماهانه و برداشت دوره‌ای طبق دورهٔ پرداخت باقی می‌مانند.</p>
    {query.error && <p role="alert">{query.error} <Button variant="secondary" onClick={query.refetch}>تلاش دوباره</Button></p>}
    <form className="system-search" onSubmit={async event => {
      event.preventDefault()
      if (!isCreationCoverageDays(days) || days === saved || saving || query.loading || query.error) return
      setSaving(true); setNotice(undefined)
      try {
        await post('/creation-funding', { minimumCoverageDays: days })
        setNotice({ text: 'سیاست پوشش کیف پول ذخیره شد.' })
        query.refetch()
      } catch (error) {
        setNotice({ text: errorText(error), error: true })
      } finally {
        setSaving(false)
      }
    }}>
      <Input label="حداقل پوشش کیف پول برای ایجاد سرور (روز)" type="number" min={1} max={maxCreationCoverageDays} step={1}
        value={value} required disabled={saving || query.loading || !!query.error} onChange={event => { setInput(event.target.value); setNotice(undefined) }} />
      <Button type="submit" disabled={saving || query.loading || !!query.error || !isCreationCoverageDays(days) || days === saved}>ذخیره سیاست</Button>
    </form>
    {notice && <p role={notice.error ? 'alert' : 'status'}>{notice.text}</p>}
  </Card>
}

type AdjustmentDirection = 'credit' | 'debit'
const adjustmentText = { credit: 'افزایش موجودی', debit: 'کاهش موجودی' }

export function WalletAdjustmentForm({ user, initialDirection, onSaved, onCancel }: {
  user: Pick<FinancialUser, 'id' | 'wallets'> & { name: string; email?: string | null }
  initialDirection?: AdjustmentDirection
  onSaved: (notice: string, result: Adjustment) => void
  onCancel?: () => void
}) {
  const [direction, setDirection] = useState<AdjustmentDirection>(initialDirection ?? 'credit')
  const [walletId, setWalletId] = useState(user.wallets[0]?.id ?? '')
  const [amount, setAmount] = useState('')
  const [reason, setReason] = useState('')
  const [reference, setReference] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const request = useRef<{ serialized: string; key: string } | null>(null)
  const inFlight = useRef(false)
  const wallet = user.wallets.find(item => item.id === walletId)
  const value = Number(toAsciiDigits(amount))
  const after = (wallet?.balanceRial ?? 0) + (direction === 'credit' ? value : -value)
  const validAmount = Number.isSafeInteger(value) && value > 0 && value <= 1_000_000_000_000
  const valid = wallet && validAmount && Number.isSafeInteger(after) && after >= 0 && reason.trim().length >= 10 && reference.trim().length >= 3
  return <form className="form-stack" onSubmit={async event => {
    event.preventDefault()
    if (!valid || inFlight.current) return
    const payload = { userId: user.id, walletId, direction, amountRial: value, reason: reason.trim(), reference: reference.trim(), confirm: true }
    const serialized = JSON.stringify(payload)
    if (request.current?.serialized !== serialized) request.current = { serialized, key: crypto.randomUUID() }
    inFlight.current = true
    setBusy(true); setError('')
    try {
      const proof = await authorizeSensitive('wallet.adjust', payload)
      const result = await post<Adjustment>('/finance/adjustments', { ...payload, proof }, request.current.key)
      setAmount(''); setReason(''); setReference(''); request.current = null
      onSaved(result.status === 'completed' ? `عملیات ${result.id} ثبت شد. موجودی جدید ${rial(result.afterRial!)} است.`
        : `درخواست ${result.id} در انتظار بررسی است.`, result)
    } catch (failure) { setError(errorText(failure)) }
    finally { inFlight.current = false; setBusy(false) }
  }}>
    <p>صاحب حساب: {user.name} {user.email && <bdi dir="ltr">{user.email}</bdi>}</p>
    {user.wallets.length > 1
      ? <Select label="کیف پول هدف" disabled={busy} value={walletId} onChange={event => setWalletId(event.target.value)}>
        {user.wallets.map(item => <option key={item.id} value={item.id}>{item.name} · {rial(item.balanceRial)}</option>)}
      </Select>
      : wallet && <p>کیف پول هدف: {wallet.name} · موجودی فعلی {rial(wallet.balanceRial)}</p>}
    {!initialDirection && <Select label="نوع تعدیل" disabled={busy} value={direction} onChange={event => setDirection(event.target.value as AdjustmentDirection)}>
      <option value="credit">{adjustmentText.credit}</option><option value="debit">{adjustmentText.debit}</option>
    </Select>}
    <Input label="مبلغ دقیق (ریال)" dir="ltr" inputMode="numeric" required disabled={busy} value={amount} onChange={event => setAmount(event.target.value)} />
    <Input label="علت و توضیح اجباری" minLength={10} maxLength={500} required disabled={busy} value={reason} onChange={event => setReason(event.target.value)} />
    <Input label="شناسهٔ پیگیری / تیکت" minLength={3} maxLength={120} required disabled={busy} value={reference} onChange={event => setReference(event.target.value)} />
    {wallet && validAmount && <p>موجودی فعلی {rial(wallet.balanceRial)} · برآورد پس از تعدیل {rial(after)}</p>}
    {error && <p role="alert">{error}</p>}
    <div className="server-inline-actions">
      <Button type="submit" disabled={busy || !valid}>{busy ? 'در حال ثبت…' : initialDirection ? 'تأیید و ثبت تعدیل' : 'بازبینی و تأیید تعدیل'}</Button>
      {onCancel && <Button type="button" variant="secondary" disabled={busy} onClick={onCancel}>انصراف</Button>}
    </div>
  </form>
}

export function ProfileWalletActions({ user, onRefresh }: {
  user: Parameters<typeof WalletAdjustmentForm>[0]['user']
  onRefresh: () => void
}) {
  const access = useApiQuery(() => get<Capabilities>('/capabilities'))
  const [direction, setDirection] = useState<AdjustmentDirection>()
  const [notice, setNotice] = useState('')
  if (!access.data?.allowed || !user.wallets.length) return null
  return <>
    {notice && <p role="status">{notice}</p>}
    {direction
      ? <><h3>{adjustmentText[direction]}</h3><WalletAdjustmentForm user={user} initialDirection={direction} onCancel={() => setDirection(undefined)}
        onSaved={message => { setNotice(message); setDirection(undefined); onRefresh() }} /></>
      : <div className="server-inline-actions">
        <Button size="sm" variant="secondary" onClick={() => { setNotice(''); setDirection('credit') }}>{adjustmentText.credit}</Button>
        <Button size="sm" variant="secondary" onClick={() => { setNotice(''); setDirection('debit') }}>{adjustmentText.debit}</Button>
      </div>}
  </>
}

export function SystemFinance() {
  const [search, setSearch] = useState(''), [results, setResults] = useState<FinancialUser[]>([]), [user, setUser] = useState<FinancialUser | null>(null)
  const [notice, setNotice] = useState(''), [busy, setBusy] = useState(false), [page, setPage] = useState(1)
  const sensitive = useSensitive()
  const walletId = user?.wallets[0]?.id ?? ''
  const history = useApiQuery(() => get<Page<Adjustment>>('/finance/adjustments?' + new URLSearchParams({ page: String(page), ...(walletId ? { walletId } : {}) })), [page, walletId])
  return <div className="page-stack"><CreationFundingSettings /><MarketFxStatus /><Card><h2>یافتن دقیق حساب</h2><form className="system-search" onSubmit={async e => { e.preventDefault(); setBusy(true); setNotice(''); setUser(null); setResults([]); try { const found = await get<FinancialUser[]>('/finance/users?' + new URLSearchParams({ search })); setResults(found); if (!found.length) setNotice('حسابی پیدا نشد.') } catch (e) { setNotice(errorText(e)) } finally { setBusy(false) } }}>
    <Input label="شمارهٔ موبایل یا ایمیل کامل" required value={search} onChange={e => setSearch(e.target.value)} /><Button type="submit" disabled={busy}>جست‌وجوی حساب</Button></form>
    {results.map(item => <button type="button" className={'system-user ' + (user?.id === item.id ? 'is-selected' : '')} aria-pressed={user?.id === item.id} key={item.id} onClick={() => { setUser(item); setPage(1); setNotice('') }}><strong>{item.name || 'بدون نام'} · {label(item.status)}</strong><span dir="ltr">{item.email} · {item.mobile}</span><small dir="ltr">{item.id}</small></button>)}
  </Card>{user ? <Card><h2>تعدیل کیف پول حساب</h2><p>{user.name} · <bdi>{user.email}</bdi></p><p>همهٔ مبالغ این فرم دقیقاً به ریال هستند. تعدیل بزرگ نیاز به بررسی درخواست قدیمی دارد؛ برداشت نباید پوشش تعهدات فعال را کم کند.</p>
    <WalletAdjustmentForm key={user.id} user={user} onSaved={(message, adjustment) => {
      setNotice(message); history.refetch()
      if (adjustment.status === 'completed' && adjustment.afterRial !== null) {
        const update = (item: FinancialUser) => item.id !== adjustment.userId ? item : ({
          ...item, wallets: item.wallets.map(wallet => wallet.id !== adjustment.walletId ? wallet : { ...wallet, balanceRial: adjustment.afterRial! }),
        })
        setUser(item => item && update(item))
        setResults(items => items.map(update))
      }
    }} /></Card> : null}<p role="status">{notice}</p><LinkOrderRefund /><Card><h2>تاریخچه و درخواست‌های تأیید</h2>{history.error ? <p role="alert">{history.error}</p> : history.data?.items.map(item => <section className="system-record" key={item.id}><strong>{item.direction === 'credit' ? 'افزایش' : 'کاهش'} {rial(item.amountRial)} · {label(item.status)}</strong><p>{item.ownerName} · <bdi>{item.ownerEmail || item.userId}</bdi> · {item.walletName}</p><p>{item.reason} · پیگیری: {item.reference}</p><p dir="ltr">{item.id} · {item.walletId}</p><p>{date(item.createdAt)}{item.beforeRial !== null ? ` · ${rial(item.beforeRial)} ← ${rial(item.afterRial!)}` : ''}</p>
      {item.status === 'awaiting_approval' ? <Button variant="secondary" onClick={() => sensitive('wallet.approve', { id: item.id, confirm: true }, `بررسی درخواست قدیمی برای ${item.id}؛ ${rial(item.amountRial)}؛ کاربر ${item.ownerEmail || item.userId}؛ کیف پول ${item.walletName || ''} (${item.walletId})؛ ${item.reason}`, async proof => { await post(`/finance/adjustments/${item.id}/approve`, { confirm: true, proof }); history.refetch(); setNotice('تعدیل تکمیل شد.') })}>تکمیل درخواست قدیمی</Button> : null}</section>)}<Pagination page={page} pages={history.data?.pages ?? 0} setPage={setPage} /></Card></div>
}

interface Backup { id: string; kind: string; status: string; stage: string; createdAt: string; actorId: string; size?: number; checksum?: string; message?: string; sourceId?: string; preBackupId?: string; snapshot?: { counts: Record<string, number>; pgMajor: number; schemaHead: string }; restored?: { counts: Record<string, number> } }
export function SystemBackups() {
  const capabilities = useOutletContext<Capabilities>()
  const query = useApiQuery(() => capabilities.backupsEnabled ? get<Backup[]>('/backups') : Promise.resolve([]), [capabilities.backupsEnabled]), sensitive = useSensitive()
  const [notice, setNotice] = useState(''), [file, setFile] = useState<File | null>(null), [detail, setDetail] = useState<Backup | null>(null), [phrase, setPhrase] = useState('')
  if (!capabilities.backupsEnabled) return <Card><h2>پشتیبان‌گیری نیاز به تنظیم میزبان دارد</h2><p>اپراتور باید کلید مستقل Backup، شناسهٔ سامانه، ابزارهای PostgreSQL و فضای خصوصی را آماده و SYSTEM_BACKUP_ENABLED را فعال کند. Restore کلید فعال‌سازی جداگانه دارد.</p></Card>
  return <div className="page-stack"><Card><h2>پشتیبان‌گیری خصوصی PostgreSQL</h2><p>فایل‌ها رمزگذاری‌شده و خارج از Web Root هستند. دانلود فقط با تأیید یک‌بارمصرف و کوتاه‌مدت ممکن است؛ کلیدهای خارجی باید جداگانه نگهداری شوند.</p>
    {!capabilities.restoreEnabled && <p role="status">برای اجرای بازیابی، اپراتور باید SYSTEM_RESTORE_ENABLED را روی میزبان فعال کند.</p>}
    <div className="system-actions"><Button onClick={() => sensitive('backup.backup', { confirm: true }, 'ساخت Backup رمزگذاری‌شده از دیتابیس فعال؛ هیچ موجودی یا سفارشی تغییر نمی‌کند.', async proof => { const job = await post<Backup>('/backups', { confirm: true, proof }); setNotice(`عملیات ${job.id} ثبت شد.`); query.refetch() })}>ساخت Backup</Button><Button variant="secondary" onClick={query.refetch}>به‌روزرسانی وضعیت</Button></div>
    <label className="field"><span>بارگذاری Backup همین سامانه (.psb)</span><input type="file" accept=".psb" onChange={e => setFile(e.target.files?.[0] || null)} /></label>
    <Button variant="secondary" disabled={!file} onClick={async () => { if (!file) return; try { const caps = await get<Capabilities>('/capabilities'); if (file.size > caps.maxUploadBytes) throw new Error('فایل بیش از سقف مجاز است.'); const bytes = await file.arrayBuffer(), checksum = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))).map(b => b.toString(16).padStart(2, '0')).join(''); sensitive('backup.upload', { checksum, size: bytes.byteLength, confirm: true }, `بارگذاری ${file.name} (${file.size} بایت)؛ فقط بررسی اصالت، بدون Restore.`, async proof => { await systemBinary(base + '/backups/upload', { method: 'POST', body: bytes, headers: { 'x-system-proof': proof } }); setFile(null); query.refetch() }) } catch (e) { setNotice(errorText(e)) } }}>بررسی و بارگذاری</Button>
    <p role="status">{notice}</p>{query.error ? <p role="alert">{query.error}</p> : query.loading ? <p role="status">در حال دریافت…</p> : query.data?.map(job => <section className="system-record" key={job.id}><strong>{label(job.kind)} · {label(job.status)}</strong><p>{date(job.createdAt)} · مرحله: {label(job.stage)} · {job.size ? `${job.size.toLocaleString('fa-IR')} بایت` : ''}</p><p className="system-monospace" dir="ltr">{job.id}<br />{job.checksum}</p>{job.message ? <p role="status">{job.message}</p> : null}<div className="system-actions"><Button variant="secondary" size="sm" onClick={() => { setDetail(job); setPhrase('') }}>جزئیات / بازیابی</Button>
      {['backup', 'upload'].includes(job.kind) && job.status === 'completed' ? <><Button variant="secondary" size="sm" onClick={() => sensitive('backup.download', { id: job.id, confirm: true }, `دانلود خصوصی Backup ${job.id}؛ فایل حاوی دادهٔ حساس است و رمزگذاری‌شده می‌ماند.`, async proof => { const response = await systemBinary(`${base}/backups/${job.id}/download`, { method: 'POST', body: JSON.stringify({ confirm: true, proof }), headers: { 'Content-Type': 'application/json' } }); download(await response.blob(), `parserver-${job.id}.psb`) })}>دانلود رمزگذاری‌شده</Button><Button variant="secondary" size="sm" onClick={() => sensitive('backup.rehearsal', { sourceId: job.id, confirm: true }, `بازیابی آزمایشی ${job.id} در دیتابیس موقت؛ بدون تغییر دیتابیس فعال.`, async proof => { await post(`/backups/${job.id}/rehearse`, { confirm: true, proof }); query.refetch() })}>آزمایش بازیابی</Button><Button variant="danger" size="sm" onClick={() => sensitive('backup.delete', { id: job.id, confirm: true }, `حذف فایل رمزگذاری‌شدهٔ ${job.id}؛ نسخه‌های موردنیاز Recovery قابل حذف نیستند.`, async proof => { await post(`/backups/${job.id}/delete`, { confirm: true, proof }); query.refetch() })}>حذف فایل</Button></> : null}
      {job.kind === 'restore' && job.status === 'awaiting_approval' ? <Button variant="danger" onClick={() => { setDetail(job); setPhrase('') }}>بررسی درخواست قدیمی</Button> : null}</div></section>)}
  </Card><Modal trapFocus open={!!detail} onClose={() => setDetail(null)} title="جزئیات و کنترل بازیابی"><div className="form-stack"><p><strong>{detail ? label(detail.kind) : ''} · {detail ? label(detail.status) : ''}</strong></p><dl className="system-facts"><dt>شناسهٔ عملیات</dt><dd dir="ltr">{detail?.id}</dd><dt>نسخهٔ PostgreSQL</dt><dd>{detail?.snapshot?.pgMajor || '—'}</dd><dt>نسخهٔ Schema</dt><dd>{detail?.snapshot?.schemaHead || '—'}</dd><dt>Checksum فایل</dt><dd dir="ltr">{detail?.checksum || '—'}</dd></dl>{detail?.restored && detail.snapshot ? <><h3>خلاصهٔ تغییرات پیش از بازیابی</h3><div className="system-counts">{Object.entries(detail.snapshot.counts).map(([name, before]) => <p key={name}><bdi>{countLabel[name] || name}</bdi>: فعلی {before.toLocaleString('fa-IR')} ← پس از بازیابی {(detail.restored?.counts[name] ?? 0).toLocaleString('fa-IR')}</p>)}</div></> : null}<details><summary>جزئیات فنی عملیات</summary><pre dir="ltr" className="system-json">{JSON.stringify(detail, null, 2)}</pre></details>
    {detail && (detail.kind === 'rehearsal' && detail.status === 'completed' || detail.kind === 'restore' && detail.status === 'awaiting_approval') ? <><p className="system-error">بازیابی داده‌های جدیدتر را از بین می‌برد و نشست‌ها را می‌بندد. فقط پس از تطبیق مالی، Backup سالم پیش از عملیات و بررسی درخواست قدیمی اجرا می‌شود. اگر دفتر مالی یا سفارش‌ها تغییر کرده باشند، بازیابی آنلاین مسدود خواهد شد.</p><Input label="برای ادامه عبارت RESTORE DATABASE را وارد کنید" value={phrase} onChange={e => setPhrase(e.target.value)} />
      <Button variant="danger" disabled={phrase !== 'RESTORE DATABASE' || !capabilities.restoreEnabled} onClick={() => { const approve = detail.kind === 'restore', payload = approve ? { id: detail.id, confirm: 'RESTORE DATABASE' } : { rehearsalId: detail.id, confirm: 'RESTORE DATABASE' }; setDetail(null); sensitive(approve ? 'backup.approve' : 'backup.restore', payload, `${approve ? 'تکمیل درخواست قدیمی' : 'درخواست'} بازیابی ${detail.id}؛ داده‌های جدیدتر حذف و نشست‌ها بسته می‌شوند.`, async proof => { await post(approve ? `/restores/${detail.id}/approve` : '/restores', { ...payload, id: undefined, proof }); setDetail(null); query.refetch() }) }}>{detail.kind === 'restore' ? 'تکمیل درخواست قبلی' : 'درخواست بازیابی کنترل‌شده'}</Button></> : null}
  </div></Modal></div>
}
