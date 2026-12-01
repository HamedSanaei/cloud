import { maskEmail, maskMobile } from '../../backend/src/contracts/masked-contact'
import { AccountPasswordSettings } from '../components/AccountPasswordSettings'
import { Clock3, Laptop, LogOut, MapPin, Save, ShieldCheck, UserRound, UserRoundCheck } from 'lucide-react'
import { useEffect, useState, type FormEvent } from 'react'
import { Button } from '../components/ui/Button'
import { LogoutButton } from '../components/ui/LogoutButton'
import { Card, SectionHeading } from '../components/ui/Card'
import { Input, Select, Toggle } from '../components/ui/FormControls'
import { MetricCard } from '../components/ui/MetricCard'
import { PageHeader } from '../components/ui/PageHeader'
import { LoadingState, ProfileGuard, QueryError } from '../components/ui/States'
import { Badge, Table } from '../components/ui/Table'
import { useToast } from '../components/ui/Toast'
import { useApiQuery } from '../hooks/useApiQuery'
import { isApiConfigured } from '../lib/apiClient'
import { getProfile, listSessions, revokeOtherSessions, revokeSession, updateProfile, updateTimezone, verifyNationalCode } from '../lib/endpoints'
import { formatCount, formatFaDateTime, toAsciiDigits } from '../lib/format'
import type { Session } from '../lib/types'
import { useAuth } from '../auth/AuthContext'
import { EmailCode, type ActiveEmailChallenge } from '../components/EmailConfirmation'
import { Modal } from '../components/ui/Modal'
import { cancelAccountEmail, startAccountEmail, startAccountPhone, verifyAccountEmail, verifyAccountPhone } from '../lib/operationEmail'

function savedEmailCheck(key: string | undefined): { address: string; challenge: ActiveEmailChallenge } | undefined {
  if (!key) return
  try {
    const pending = JSON.parse(sessionStorage.getItem(key) ?? 'null')
    if (typeof pending?.address === 'string' && typeof pending.challenge?.token === 'string' && pending.challenge.expires > Date.now()) return pending
    sessionStorage.removeItem(key)
  } catch { /* Storage is optional. */ }
}

function ProfileContact({ label, value, kind }: { label: string; value: string; kind: 'email' | 'mobile' }) {
  const [revealed, setRevealed] = useState(false)
  const mask = kind === 'email' ? maskEmail : maskMobile
  return <div className="profile-contact">
    <Input label={label} dir="ltr" value={value && !revealed ? mask(value) : value} readOnly />
    {value && <Button type="button" size="sm" variant="secondary" aria-label={revealed ? 'پنهان کردن ' + label : 'نمایش کامل ' + label}
      onClick={() => setRevealed(open => !open)}>{revealed ? 'پنهان کردن' : 'نمایش کامل'}</Button>}
  </div>
}

export function ProfilePage() {
  const { user, refresh } = useAuth()
  const emailStorageKey = user?.id ? `account-email:${user.id}` : undefined
  const [pendingCheck, setPendingCheck] = useState(() => savedEmailCheck(emailStorageKey))
  const [firstName, setFirstName] = useState('')
  const [lastName, setLastName] = useState('')
  const [mobile, setMobile] = useState('')
  const [phoneOpen, setPhoneOpen] = useState(false)
  const [phoneDraft, setPhoneDraft] = useState(''), [phonePassword, setPhonePassword] = useState(''), [phoneTotp, setPhoneTotp] = useState('')
  const [pendingPhone, setPendingPhone] = useState<ActiveEmailChallenge>()
  const [nationalCode, setNationalCode] = useState('')
  const [email, setEmail] = useState('')
  const [emailToVerify, setEmailToVerify] = useState(() => pendingCheck?.address ?? '')
  const [changingEmail, setChangingEmail] = useState(false)
  const [currentPassword, setCurrentPassword] = useState('')
  const [emailTotp, setEmailTotp] = useState('')
  const [legal, setLegal] = useState(false)
  const [companyName, setCompanyName] = useState('')
  const [nationalId, setNationalId] = useState('')
  const [registrationNumber, setRegistrationNumber] = useState('')
  const [economicCode, setEconomicCode] = useState('')
  const [saving, setSaving] = useState(false)
  const [nameErrors, setNameErrors] = useState<{ firstName?: string; lastName?: string }>({})
  const [verifying, setVerifying] = useState(false)
  const { showToast } = useToast()
  const profile = useApiQuery(getProfile)
  const closeEmail = (cancel = true) => {
    if (cancel && pendingCheck) void cancelAccountEmail(pendingCheck.challenge.token).catch(() => undefined)
    if (emailStorageKey) try { sessionStorage.removeItem(emailStorageKey) } catch { /* Storage is optional. */ }
    setPendingCheck(undefined); setEmailToVerify(''); setCurrentPassword(''); setEmailTotp('')
  }

  useEffect(() => {
    if (profile.data) {
      setFirstName(profile.data.firstName ?? '')
      setLastName(profile.data.lastName ?? '')
      setMobile(profile.data.mobile ?? '')
      setNationalCode(profile.data.nationalCode ?? '')
      setEmail(profile.data.email ?? '')
      setLegal(profile.data.legalEnabled ?? false)
      setCompanyName(profile.data.companyName ?? '')
      setNationalId(profile.data.nationalId ?? '')
      setRegistrationNumber(profile.data.registrationNumber ?? '')
      setEconomicCode(profile.data.economicCode ?? '')
    }
  }, [profile.data])

  const save = async (event: FormEvent) => {
    event.preventDefault()
    const firstNameError = firstName.length > 100 ? 'نام حداکثر ۱۰۰ نویسه است.' : undefined
    const lastNameError = lastName.length > 100 ? 'نام خانوادگی حداکثر ۱۰۰ نویسه است.' : undefined
    setNameErrors({ firstName: firstNameError, lastName: lastNameError })
    if (firstNameError || lastNameError) return
    if (!isApiConfigured()) {
      showToast('اطلاعات پروفایل به صورت آزمایشی ذخیره شد.')
      return
    }
    setSaving(true)
    try {
      await updateProfile({ firstName, lastName, nationalCode, email, legalEnabled: legal, companyName, nationalId, registrationNumber, economicCode })
      await refresh()
      profile.refetch()
      showToast('اطلاعات پروفایل ذخیره شد.')
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'ذخیره پروفایل ناموفق بود.')
    } finally {
      setSaving(false)
    }
  }

  const verify = async () => {
    if (!isApiConfigured()) {
      showToast('در حالت نمایشی، احراز هویت انجام نمی‌شود.')
      return
    }
    if (!nationalCode || !mobile) {
      showToast('کد ملی و شماره همراه را وارد کنید.')
      return
    }
    setVerifying(true)
    try {
      await verifyNationalCode({ nationalCode, mobile })
      showToast('احراز هویت با موفقیت انجام شد.')
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'احراز هویت ناموفق بود.')
    } finally {
      setVerifying(false)
    }
  }

  return (
    <form className="page-stack" onSubmit={save}>
      <PageHeader title="پروفایل کاربری 👤" subtitle="اطلاعات شخصی و حقوقی خود را مدیریت کنید." icon={<UserRound />} />
      {profile.loading && isApiConfigured() ? (
        <Card><LoadingState label="در حال دریافت پروفایل..." /></Card>
      ) : profile.error ? (
        <Card><QueryError message={profile.error} onRetry={profile.refetch} /></Card>
      ) : (
        <>
          <Card>
            <SectionHeading title="اطلاعات شخصی" icon={<UserRoundCheck size={20} />} />
            <div className="form-grid form-grid--two">
              <Input label="نام" hint="حداکثر ۱۰۰ نویسه" maxLength={100} error={nameErrors.firstName} placeholder="نام خود را وارد کنید" value={firstName}
                onChange={event => { setFirstName(event.target.value); setNameErrors(current => ({ ...current, firstName: undefined })) }} />
              <Input label="نام خانوادگی" hint="حداکثر ۱۰۰ نویسه" maxLength={100} error={nameErrors.lastName} placeholder="نام خانوادگی خود را وارد کنید" value={lastName}
                onChange={event => { setLastName(event.target.value); setNameErrors(current => ({ ...current, lastName: undefined })) }} />
              <div className="form-stack">
                <ProfileContact key={mobile} label="شماره همراه" kind="mobile" value={mobile} />
                <p role="status">{profile.data?.mobileVerified ? 'شمارهٔ همراه تأیید شده است.' : mobile ? 'شمارهٔ همراه هنوز تأیید نشده است.' : 'شمارهٔ همراه ثبت نشده است.'}</p>
                <Button type="button" variant="secondary" disabled={!profile.data} onClick={() => {
                  if (!pendingPhone || pendingPhone.expires <= Date.now()) { setPendingPhone(undefined); setPhoneDraft(profile.data?.mobileVerified ? '' : mobile) }
                  setPhoneOpen(true)
                }}>{profile.data?.mobileVerified ? 'تغییر شمارهٔ همراه' : 'تأیید شمارهٔ همراه'}</Button>
              </div>
              <div className="identity-field">
                <Input label="کد ملی" inputMode="numeric" placeholder="کد ملی خود را وارد کنید" hint="کد ملی باید متعلق به صاحب شماره همراه باشد." value={nationalCode} onChange={(event) => setNationalCode(event.target.value)} />
                <Button variant="secondary" size="sm" type="button" disabled={verifying} onClick={verify}>{verifying ? 'در حال بررسی...' : 'احراز هویت'}</Button>
              </div>
              <div className="form-stack">
                {!changingEmail && profile.data?.email
                  ? <ProfileContact key={profile.data.email} label="ایمیل" kind="email" value={profile.data.email} />
                  : <Input label={changingEmail ? 'ایمیل جدید' : 'ایمیل'} type="email" dir="ltr" placeholder="example@email.com" value={email}
                    onChange={event => setEmail(event.target.value)} />}
                <p role="status">{pendingCheck ? 'ایمیل در انتظار تأیید است.' : profile.data?.emailVerified ? 'ایمیل تأیید شده است.' : 'ایمیل تأیید نشده است.'}</p>
                {profile.data?.email && !changingEmail && <Button type="button" variant="secondary"
                  onClick={() => { setChangingEmail(true); setEmail('') }}>تغییر ایمیل</Button>}
                {(!profile.data?.emailVerified || changingEmail) && <Button type="button" variant="secondary" disabled={!email.includes('@')}
                  onClick={() => setEmailToVerify(email.trim())}>تأیید ایمیل حساب</Button>}
              </div>
            </div>
          </Card>
          <Card>
            <SectionHeading title="اطلاعات حقوقی" />
            <div className="legal-row">
              <div><p>اطلاعات شرکت و شخصیت حقوقی خود را اضافه کنید.</p><Toggle checked={legal} onChange={setLegal} label={legal ? 'فعال' : 'غیرفعال'} /></div>
            </div>
            {legal ? (
              <div className="form-grid form-grid--two form-reveal">
                <Input label="نام شرکت" maxLength={250} placeholder="نام رسمی شرکت" value={companyName} onChange={(event) => setCompanyName(event.target.value)} />
                <Input label="شناسه ملی" maxLength={40} placeholder="شناسه ملی شرکت" value={nationalId} onChange={(event) => setNationalId(event.target.value)} />
                <Input label="شماره ثبت" maxLength={40} placeholder="شماره ثبت" value={registrationNumber} onChange={(event) => setRegistrationNumber(event.target.value)} />
                <Input label="کد اقتصادی" maxLength={40} placeholder="کد اقتصادی" value={economicCode} onChange={(event) => setEconomicCode(event.target.value)} />
              </div>
            ) : null}
          </Card>
        </>
      )}
      <div className="page-footer-actions"><Button type="submit" icon={<Save size={18} />} disabled={saving || profile.loading || !!profile.error}>{saving ? 'در حال ذخیره...' : 'ذخیره تغییرات'}</Button></div>
      <Modal open={phoneOpen && !!profile.data} title="تأیید شمارهٔ همراه" trapFocus onClose={() => {
        setPhoneOpen(false); setPhonePassword(''); setPhoneTotp('')
      }}>
        {phoneOpen && <EmailCode channel="sms" initialChallenge={pendingPhone} confirmLabel="تأیید شمارهٔ همراه"
          start={token => startAccountPhone(phoneDraft, token ? { token } : { password: phonePassword || undefined, totp: phoneTotp || undefined })}
          onChallenge={challenge => { setPendingPhone(challenge); setPhonePassword(''); setPhoneTotp('') }}
          submit={async proof => {
            await verifyAccountPhone(proof)
            setPhoneOpen(false); setPendingPhone(undefined); profile.refetch(); await refresh()
            showToast('شمارهٔ همراه حساب تأیید شد.')
          }}
          cancel={() => { setPhoneOpen(false); setPhonePassword(''); setPhoneTotp('') }}>
          <Input label="شمارهٔ همراه برای تأیید" type="tel" dir="ltr" placeholder="09xxxxxxxxx" maxLength={30} value={phoneDraft}
            onChange={event => setPhoneDraft(toAsciiDigits(event.target.value))} />
          {profile.data?.mobileVerified && <Input label="رمز فعلی حساب" type="password" autoComplete="current-password"
            value={phonePassword} onChange={event => setPhonePassword(event.target.value)} />}
          {profile.data?.emailChangeTotp && <Input label="کد برنامهٔ دومرحله‌ای" inputMode="numeric" dir="ltr" maxLength={6}
            value={phoneTotp} onChange={event => setPhoneTotp(toAsciiDigits(event.target.value).replace(/\D/g, ''))} />}
        </EmailCode>}
      </Modal>
      <Modal open={!!emailToVerify && !!profile.data} title="تأیید ایمیل حساب" trapFocus onClose={() => closeEmail()}>
        {emailToVerify && <EmailCode
          initialChallenge={pendingCheck?.address === emailToVerify ? pendingCheck.challenge : undefined}
          start={token => startAccountEmail(emailToVerify, token ? { token } : {
            ...(currentPassword ? { password: currentPassword } : {}), ...(emailTotp ? { totp: emailTotp } : {}),
          })} cancel={() => closeEmail()} onChallenge={challenge => {
            const check = { address: emailToVerify, challenge }
            if (emailStorageKey) try { sessionStorage.setItem(emailStorageKey, JSON.stringify(check)) } catch { /* Storage is optional. */ }
            setPendingCheck(check); setCurrentPassword(''); setEmailTotp('')
          }}
          submit={async proof => {
            await verifyAccountEmail(proof)
            setEmail(emailToVerify); closeEmail(false); setChangingEmail(false); profile.refetch(); await refresh(); showToast('ایمیل حساب تأیید شد.')
          }}>
          {profile.data?.emailVerified && <>
            <p>ایمیل فعلی تا تأیید آدرس جدید معتبر می‌ماند. پس از تغییر، سایر نشست‌ها پایان می‌یابند.</p>
            <Input label="رمز فعلی حساب" type="password" autoComplete="current-password" value={currentPassword} onChange={event => setCurrentPassword(event.target.value)} />
            {profile.data.emailChangeTotp && <Input label="کد برنامهٔ دومرحله‌ای" inputMode="numeric" dir="ltr" maxLength={6}
              value={emailTotp} onChange={event => setEmailTotp(toAsciiDigits(event.target.value).replace(/\D/g, ''))} />}
          </>}
        </EmailCode>}
      </Modal>
    </form>
  )
}

export function SessionsPage() {
  const { showToast } = useToast()
  const { user } = useAuth()
  const sessions = useApiQuery(listSessions)
  const [revoking, setRevoking] = useState(false)
  const [target, setTarget] = useState<Session | null>(null)
  const [revokeError, setRevokeError] = useState('')

  const items = sessions.data ?? []
  const latest = items.reduce<Session | undefined>((best, item) => !best || Date.parse(item.lastActivity) > Date.parse(best.lastActivity) ? item : best, undefined)
  const activity = (session: Session) => formatFaDateTime(session.lastActivity, user?.timezone)
  const summaryState = sessions.loading ? 'در حال دریافت…' : sessions.error ? 'دریافت نشد' : undefined

  const revoke = async (session?: Session) => {
    if (!isApiConfigured()) {
      showToast('نشست دیگری برای خروج وجود ندارد.')
      return
    }
    setRevoking(true)
    setRevokeError('')
    try {
      if (session) await revokeSession(session.id)
      else await revokeOtherSessions()
      setTarget(null)
      sessions.refetch()
      showToast(session ? 'نشست انتخاب‌شده پایان یافت.' : 'از سایر نشست‌ها خارج شدید.')
    } catch (error) {
      const message = error instanceof Error ? error.message : 'خروج از نشست ناموفق بود.'
      if (session) setRevokeError(message)
      else showToast(message)
    } finally {
      setRevoking(false)
    }
  }

  return (
    <div className="page-stack">
      <PageHeader title="نشست‌های فعال 🔐" subtitle="مدیریت دستگاه‌ها و نشست‌های فعال خود" icon={<ShieldCheck />} />
      <div className="metrics-grid metrics-grid--two metrics-grid--narrow">
        <MetricCard label="نشست فعال" value={summaryState ?? formatCount(items.length)} icon={Laptop} accent="green" />
        <MetricCard label="آخرین فعالیت" value={summaryState ?? (latest ? activity(latest) : '—')} icon={Clock3} />
      </div>
      <Card>
        <SectionHeading title="دستگاه‌های متصل" />
        {sessions.loading ? (
          <LoadingState label="در حال دریافت نشست‌ها..." />
        ) : sessions.error ? (
          <QueryError message={sessions.error} onRetry={sessions.refetch} />
        ) : !items.length ? (
          <Table headers={['دستگاه', 'موقعیت', 'وضعیت']}>
            <tr className="table-empty"><td colSpan={3}>نشستی یافت نشد</td></tr>
          </Table>
        ) : (
          items.map((session) => (
            <article className="session-card" key={session.id}>
              <span className="session-card__icon"><Laptop size={32} /></span>
              <div className="session-card__copy">
                <div><strong>{session.device}</strong>{session.current ? <Badge tone="success">نشست فعلی</Badge> : null}</div>
                <p><MapPin size={15} /> {session.location} <span>·</span> آخرین فعالیت: <time dateTime={session.lastActivity}>{activity(session)}</time></p>
              </div>
              {session.current ? (
                <LogoutButton icon={<LogOut size={17} />} disabled={revoking} onClick={() => void revoke()}>
                  {revoking && !target ? 'در حال خروج...' : 'خروج از سایر نشست‌ها'}
                </LogoutButton>
              ) : <LogoutButton disabled={revoking} onClick={() => { setRevokeError(''); setTarget(session) }}>پایان این نشست</LogoutButton>}
            </article>
          ))
        )}
      </Card>
      <Modal open={!!target} title="پایان این نشست" trapFocus onClose={() => { if (!revoking) setTarget(null) }}>
        {target && <div className="form-stack">
          <p>{target.device} · <bdi>{target.location}</bdi></p>
          <p>آخرین فعالیت: {activity(target)}</p>
          <p>شناسهٔ نشست <bdi>{target.id}</bdi></p>
          {revokeError && <p role="alert">{revokeError}</p>}
          <div className="server-inline-actions">
            <Button variant="secondary" disabled={revoking} onClick={() => setTarget(null)}>انصراف</Button>
            <Button variant="danger" disabled={revoking} onClick={() => void revoke(target)}>تأیید پایان نشست</Button>
          </div>
        </div>}
      </Modal>
    </div>
  )
}

export function SettingsPage() {
  const { user, refresh } = useAuth()
  const [timezone, setTimezone] = useState(() => {
    try {
      return user?.timezone ?? localStorage.getItem('cloud-timezone') ?? 'Asia/Tehran'
    } catch {
      return 'Asia/Tehran'
    }
  })
  const [saving, setSaving] = useState(false)
  const { showToast } = useToast()

  const saveTimezone = async () => {
    setSaving(true)
    try {
      await updateTimezone(timezone)
      await refresh()
      try {
        localStorage.setItem('cloud-timezone', timezone)
      } catch {
        // ignore
      }
      showToast(`منطقه زمانی روی ${timezone} ذخیره شد.`)
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'ذخیره منطقه زمانی ناموفق بود.')
    } finally {
      setSaving(false)
    }
  }


  return (
    <div className="page-stack">
      <PageHeader title="تنظیمات" subtitle="ترجیحات نمایش و تنظیمات حساب کاربری" />
      <AccountPasswordSettings />
      <Card className="settings-card">
        <SectionHeading title="منطقه زمانی" icon={<MapPin size={20} />} />
        <Select label="منطقه زمانی" value={timezone} onChange={(event) => setTimezone(event.target.value)} hint="تمام تاریخ‌ها و زمان‌ها بر اساس این منطقه زمانی نمایش داده می‌شوند.">
          <option value="auto">تشخیص خودکار</option><option>Asia/Tehran</option><option>Asia/Dubai</option><option>Europe/Berlin</option><option>Europe/London</option><option>Europe/Amsterdam</option><option>Europe/Istanbul</option><option>America/New_York</option><option>America/Chicago</option><option>America/Los_Angeles</option><option>Asia/Kolkata</option><option>Asia/Shanghai</option><option>Asia/Tokyo</option><option>Australia/Sydney</option><option>UTC</option>
        </Select>
        <Button icon={<Save size={18} />} disabled={saving} onClick={saveTimezone}>{saving ? 'در حال ذخیره...' : 'ذخیره'}</Button>
      </Card>

    </div>
  )
}

export function ProfileGuardPage() {
  return (
    <div className="page-stack">
      <PageHeader title="حالت محافظت‌شده" subtitle="الگوی مشترک برای بخش‌هایی که نیازمند تکمیل پروفایل هستند." />
      <div className="guard-page"><ProfileGuard /></div>
    </div>
  )
}
