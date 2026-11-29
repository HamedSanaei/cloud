import {
  ArrowLeft,
  CheckCircle2,
  Cpu,
  Database,
  HardDrive,
  Network,
  Search,
  Server,
  WalletCards,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { Button, LinkButton } from '../components/ui/Button'
import { Card, SectionHeading } from '../components/ui/Card'
import { Input, Select } from '../components/ui/FormControls'
import { PageHeader } from '../components/ui/PageHeader'
import { Stepper } from '../components/ui/Stepper'
import { useToast } from '../components/ui/Toast'
import { ApiError, isApiConfigured } from '../lib/apiClient'
import { formatTrafficTb } from '../../backend/src/contracts/home-tariffs'
import { isCreationCoverageDays, minimumCreationPeriods } from '../../backend/src/contracts/creation-funding'
import { formatPanelTrafficTb, HetznerTraffic } from '../components/servers/HetznerTraffic'
import { checkDomainAvailability, createServer, findCheckoutOrder, getOfferImages, getStorefrontCatalog, listWallets, registerDomain, serverCreateIntent } from '../lib/endpoints'
import { OperationEmail } from '../components/EmailConfirmation'
import type { EmailProof } from '../lib/operationEmail'
import { claimLifecycleNotice, rememberAcceptedServer } from '../lib/serverLifecycle'
import { formatFaNumber } from '../lib/format'
import { useApiQuery } from '../hooks/useApiQuery'
import type { BillingPeriod, CreateServerPayload, DomainAvailability } from '../lib/types'
import { useAuth } from '../auth/AuthContext'
import { LocationCards } from '../components/ui/LocationCards'
import { checkoutFailure, clearCheckoutDraft, readCheckoutDraft, saveCheckoutDraft } from '../lib/serverCheckout'

const serverSteps = ['دیتاسنتر و موقعیت', 'دوره پرداخت', 'نوع و منابع سرور', 'سیستم عامل', 'کیف پول', 'تایید نهایی']
const periodLabels: Record<BillingPeriod, string> = { hourly: 'ساعتی', monthly: 'ماهانه' }
const periodOrder: BillingPeriod[] = ['hourly', 'monthly']
const priceLabel = (totalRial: number) => `${formatFaNumber(totalRial / 10)} تومان`

export function CreateServerPage() {
  const { user } = useAuth()
  const [params] = useSearchParams()
  const linkedOffer = params.get('offer'), linkedPeriod = params.get('period'), linkedLocation = params.get('location')
  const appliedLink = useRef(false)
  const [linkUnavailable, setLinkUnavailable] = useState(false)
  const [changedLocation, setChangedLocation] = useState<{ requested: string; current: string } | null>(null)
  const [draft] = useState(() => readCheckoutDraft(user?.id))
  const [pendingKey, setPendingKey] = useState(draft?.submitted ? draft.purchaseKey : null)
  const handledReceipt = useRef<string | null>(null)
  const [step, setStep] = useState(draft?.step ?? 0)
  const [providerId, setProviderId] = useState(draft?.providerId ?? '')
  const [location, setLocation] = useState(draft?.location ?? '')
  const [offerId, setOfferId] = useState(draft?.offerId ?? '')
  const [os, setOs] = useState(draft?.os ?? '')
  const [name, setName] = useState(draft?.name ?? '')
  const [billingPeriod, setBillingPeriod] = useState<BillingPeriod | ''>(draft?.billingPeriod ?? '')
  const [submitting, setSubmitting] = useState(false)
  const [emailOrder, setEmailOrder] = useState<(CreateServerPayload & { idempotencyKey: string; expectedTotalRial: number }) | null>(null)
  const [submitError, setSubmitError] = useState<ReturnType<typeof checkoutFailure> | null>(null)
  const purchaseKey = useRef(draft?.purchaseKey || crypto.randomUUID())
  const stepTitle = useRef<HTMLHeadingElement>(null)
  const previousStep = useRef(step)
  useEffect(() => {
    if (previousStep.current === step) return
    previousStep.current = step
    stepTitle.current?.focus({ preventScroll: true })
    stepTitle.current?.scrollIntoView?.({ block: 'start' })
  }, [step])
  const submitLock = useRef(false)
  const navigate = useNavigate()
  const { showToast } = useToast()
  const recovery = useApiQuery(() => pendingKey ? findCheckoutOrder(pendingKey) : Promise.resolve(null), [pendingKey])
  const recovered = recovery.data
  const userId = user?.id
  useEffect(() => {
    if (!pendingKey || !recovered?.id || handledReceipt.current === pendingKey) return
    handledReceipt.current = pendingKey
    clearCheckoutDraft(userId)
    rememberAcceptedServer(userId ?? '', recovered)
    showToast('درخواست قبلی پیدا شد. وضعیت آن در فهرست سرورها نمایش داده می‌شود.', 'info', `accepted:${recovered.tracking?.reference ?? recovered.id}`)
    navigate('/servers', { replace: true })
  }, [navigate, pendingKey, recovered, showToast, userId])
  const catalog = useApiQuery(getStorefrontCatalog)
  const refreshCatalog = catalog.refetch
  const catalogExpiry = Date.parse(catalog.data?.freshness?.validUntil ?? '')
  useEffect(() => {
    if (!Number.isFinite(catalogExpiry) || catalog.error || catalog.loading) return
    const timer = window.setTimeout(refreshCatalog, Math.max(1_000, catalogExpiry - Date.now()))
    return () => window.clearTimeout(timer)
  }, [catalogExpiry, catalog.error, catalog.loading, refreshCatalog])
  useEffect(() => {
    window.addEventListener('focus', refreshCatalog)
    return () => window.removeEventListener('focus', refreshCatalog)
  }, [refreshCatalog])
  useEffect(() => {
    if (pendingKey || !linkedOffer || appliedLink.current || catalog.loading || !catalog.data || catalog.error) return
    appliedLink.current = true
    const selected = catalog.data.offers.find(item => item.id === linkedOffer && item.provider === 'hetzner')
    const mismatch = selected && linkedLocation !== null && selected.location !== linkedLocation
    if (mismatch || !selected || (linkedPeriod !== 'hourly' && linkedPeriod !== 'monthly') || !selected.prices.some(price => price.period === linkedPeriod)) {
      if (mismatch) {
        const locations = catalog.data.datacenters.find(item => item.id === selected.provider)?.locations
        const describeLocation = (code: string) => {
          const item = locations?.find(candidate => candidate.code === code)
          return item ? [item.city, item.country, item.code].filter(Boolean).join(' · ') : code
        }
        setChangedLocation({ requested: describeLocation(linkedLocation), current: describeLocation(selected.location) })
      }
      else setLinkUnavailable(true)
      if (draft?.offerId === linkedOffer) clearCheckoutDraft(userId)
      purchaseKey.current = crypto.randomUUID()
      setStep(0); setProviderId(''); setLocation(''); setBillingPeriod(''); setOfferId(''); setOs('')
      return
    }
    if (draft?.offerId === linkedOffer && draft.billingPeriod === linkedPeriod && draft.location === selected.location) return
    setProviderId(selected.provider); setLocation(selected.location); setBillingPeriod(linkedPeriod); setOfferId(selected.id)
    setOs(''); purchaseKey.current = crypto.randomUUID(); setStep(3)
  }, [catalog.data, catalog.error, catalog.loading, draft, linkedOffer, linkedLocation, linkedPeriod, pendingKey, userId])
  const wallets = useApiQuery(listWallets)
  const datacenters = catalog.data?.datacenters ?? []
  const provider = datacenters.find((item) => item.id === providerId)
  const selectedLocation = provider?.locations.find((item) => item.code === location)
  const locationOffers = (catalog.data?.offers ?? []).filter((item) => item.provider === providerId && item.location === location)
  const periods = periodOrder.filter((period) => provider?.billingPeriods.includes(period) && locationOffers.some((item) => item.prices.some((price) => price.period === period)))
  const visibleOffers = locationOffers.filter((item) => item.prices.some((price) => price.period === billingPeriod))
    .sort((a, b) => a.prices.find(p => p.period === billingPeriod)!.totalRial - b.prices.find(p => p.period === billingPeriod)!.totalRial || a.name.localeCompare(b.name))
  const offer = visibleOffers.find((item) => item.id === offerId)
  const shared = catalog.data?.source === 'platform'
  const loadImages = useCallback(() => shared && offerId ? getOfferImages(offerId) : Promise.resolve([]), [shared, offerId])
  const images = useApiQuery(loadImages, [shared, offerId])
  const operatingSystems = shared ? images.loading || images.error ? [] : images.data ?? [] : offer?.operatingSystems ?? []
  const selectedOs = operatingSystems.find((item) => item.id === os)
  const price = offer?.prices.find((item) => item.period === billingPeriod)
  const wallet = wallets.data?.[0]
  const catalogReady = isApiConfigured() && !catalog.loading && !catalog.error && !!catalog.data &&
    (!Number.isFinite(catalogExpiry) || catalogExpiry > Date.now())
  const locationValid = !!provider && !!selectedLocation
  const periodValid = billingPeriod !== '' && periods.includes(billingPeriod)
  const offerValid = !!offer && !!price
  const walletValid = !wallets.loading && !wallets.error && !!wallet
  const coverage = catalog.data?.minimumCoverageDays
  const coverageDays = isCreationCoverageDays(coverage) ? coverage : null
  const monthly = billingPeriod === 'monthly'
  const periodsToCover = shared ? 1 : coverageDays !== null ? minimumCreationPeriods(billingPeriod.toUpperCase(), coverageDays) : NaN
  const minimum = price ? price.totalRial * periodsToCover : NaN
  const requiredBalanceRial = Number.isSafeInteger(minimum) && minimum > 0 ? minimum : null
  const walletBalanceRial = wallet?.balanceRial ?? (wallet?.balance ?? 0) * 10
  const shortfall = submitError?.funding ?? (wallet && price && requiredBalanceRial !== null && walletBalanceRial < requiredBalanceRial ? {
    balanceRial: walletBalanceRial, requiredBalanceRial, orderTotalRial: price.totalRial, shortfallRial: requiredBalanceRial - walletBalanceRial,
  } : undefined)
  const coverageLabel = coverageDays === null ? '' : `${formatFaNumber(coverageDays)} روز`
  const fundingLabel = monthly ? 'پیش‌پرداخت دورهٔ ماهانه' : shared ? 'مبلغ قابل پرداخت' : `حداقل اعتبار برای ${coverageLabel}`
  const nameValid = shared || /^[a-zA-Z0-9][a-zA-Z0-9-]{1,61}[a-zA-Z0-9]$/.test(name.trim())
  const funded = walletValid && requiredBalanceRial !== null && !shortfall
  const allValid = catalogReady && locationValid && periodValid && offerValid && !!selectedOs && funded && nameValid
  const canContinue = catalogReady && [
    locationValid,
    locationValid && periodValid,
    locationValid && periodValid && offerValid,
    locationValid && periodValid && offerValid && !!selectedOs,
    locationValid && periodValid && offerValid && !!selectedOs && funded,
    allValid,
  ][step]
  const resetOffer = useCallback(() => { setOfferId(''); setOs(''); setSubmitError(null); purchaseKey.current = crypto.randomUUID() }, [])
  const [selectionUnavailable, setSelectionUnavailable] = useState(false)
  const invalidateProvider = useCallback(() => {
    clearCheckoutDraft(userId)
    setSelectionUnavailable(true); setEmailOrder(null); setStep(0); setProviderId(''); setLocation(''); setBillingPeriod(''); resetOffer()
  }, [userId, resetOffer])
  useEffect(() => {
    if (pendingKey || submitting || !catalogReady || !providerId || provider || catalog.data?.saleProviderIds?.includes(providerId)) return
    invalidateProvider()
  }, [pendingKey, submitting, catalogReady, providerId, provider, catalog.data?.saleProviderIds, invalidateProvider])
  const preserveOrder = (submitted = false) => saveCheckoutDraft(userId, { step, providerId, location, offerId, os, name, billingPeriod, purchaseKey: purchaseKey.current, ...(submitted ? { submitted } : {}) })
  const refreshWallets = wallets.refetch
  useEffect(() => {
    const refresh = () => { refreshWallets(); setSubmitError(null) }
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [refreshWallets])
  const reloadCatalog = () => {
    setProviderId(''); setLocation(''); setBillingPeriod(''); resetOffer(); setStep(0); catalog.refetch()
  }
  const next = () => {
    if (Number.isFinite(catalogExpiry) && catalogExpiry <= Date.now()) { refreshCatalog(); return }
    if (submitLock.current || emailOrder || !canContinue) return
    if (step < serverSteps.length - 1) { setStep((value) => value + 1); return }
    if (!allValid || !billingPeriod || !offer || !selectedOs || !wallet || !price) return
    setEmailOrder({ name: name.trim(), offerId: offer.id, os: selectedOs.id, billingPeriod, pricing: offer.canonicalPricing,
      expectedTotalRial: price.totalRial, ...(coverageDays === null || monthly ? {} : { expectedCoverageDays: coverageDays }),
      idempotencyKey: purchaseKey.current })
  }
  const submitOrder = async (proof: EmailProof) => {
    if (submitLock.current || !emailOrder) return
    setSubmitting(true)
    submitLock.current = true
    setSubmitError(null)
    if (!emailOrder.pricing) preserveOrder(true)
    try {
      const result = await createServer(emailOrder, proof)
      setEmailOrder(null)
      const accepted = { ...result, name: result.name || emailOrder.name, datacenter: result.datacenter || location, os: result.os || selectedOs?.label || emailOrder.os, serverType: result.serverType || offer?.name || '' }
      rememberAcceptedServer(user?.id ?? '', accepted)
      if (accepted.tracking?.source === 'platform') {
        await claimLifecycleNotice(user?.id ?? '', { ...accepted, tracking: { ...accepted.tracking, state: 'queued' } })
      }
      showToast('درخواست ساخت سرور ثبت شد؛ سرور در حال آماده‌سازی است.', 'info', `accepted:${result.tracking?.reference ?? result.id}`)
      clearCheckoutDraft(user?.id)
      navigate('/servers')
    } catch (error) {
      const code = error instanceof ApiError ? (error.body as { error?: string } | null)?.error : undefined
      const fxUnavailable = code === 'eur_rate_unavailable' || code === 'usdt_rate_unavailable' || code === 'fx_rate_stale'
      if (!emailOrder.pricing) {
        if (!fxUnavailable && code !== 'funding_policy_unavailable' && (!(error instanceof ApiError) || error.status === 0 || error.status >= 500)) {
          setEmailOrder(null)
          setPendingKey(emailOrder.idempotencyKey)
          return
        }
        preserveOrder()
      }
      if (fxUnavailable) {
        setSubmitError({ message: 'قیمت معتبر موقتاً در دسترس نیست. پس از به‌روزرسانی نرخ دوباره قیمت را تأیید کنید.' })
        setEmailOrder(null)
        refreshCatalog()
        return
      }
      if (code === 'provider_sales_unavailable') {
        invalidateProvider()
        refreshCatalog()
        return
      }
      const problem = checkoutFailure(error)
      const changed = code === 'server_price_changed' || code === 'funding_policy_changed' || code === 'funding_policy_unavailable'
      if (!changed && !problem.funding) throw error
      setSubmitError(problem)
      setEmailOrder(null)
      if (changed || problem.funding) catalog.refetch()
      if (changed) wallets.refetch()
    } finally {
      setSubmitting(false)
      submitLock.current = false
    }
  }
  const locationLabel = selectedLocation ? [selectedLocation.city, selectedLocation.country, selectedLocation.code].filter(Boolean).join(' · ') : 'انتخاب نشده'
  const catalogState = catalog.loading ? 'در حال به‌روزرسانی نرخ و دریافت قیمت‌های معتبر…' :
    catalog.error ? (step === 0 ? catalog.error : 'کاتالوگ در دسترس نیست. برای ادامه دوباره تلاش کنید.') :
      !datacenters.length ? 'در حال حاضر دیتاسنتر فعالی برای سفارش موجود نیست.' : ''
  const pricingWarnings = step === 0 ? (catalog.data?.pricingUnavailable ?? []).filter(item => !providerId || item.id === providerId) : []

  if (pendingKey) return <div className="page-stack wizard-page" dir="rtl">
    <PageHeader title="پیگیری درخواست ساخت سرور" icon={<Server />} />
    <Card>
      <p role="status">{recovery.loading ? 'در حال بررسی نتیجهٔ درخواست قبلی…' : recovery.error ? 'بررسی نتیجهٔ درخواست انجام نشد.' : 'هنوز سفارشی برای این درخواست پیدا نشده است.'}</p>
      <div className="server-inline-actions">
        <Button disabled={recovery.loading} onClick={recovery.refetch}>بررسی دوبارهٔ درخواست</Button>
        {!recovery.loading && !recovery.error && !recovered && <Button variant="secondary" onClick={() => { setPendingKey(null); catalog.refetch(); wallets.refetch() }}>ادامه با همان درخواست</Button>}
        <LinkButton to="/servers" variant="secondary">مشاهدهٔ سرورها</LinkButton>
      </div>
    </Card>
  </div>

  return (
    <div className="page-stack wizard-page server-storefront" dir="rtl">
      {emailOrder && <OperationEmail intent={serverCreateIntent(emailOrder)} execute={submitOrder} close={() => setEmailOrder(null)} dismissOnBackdrop={false}>
        <div className="review-list">
          <ReviewRow label="نام سرور" value={emailOrder.name || offer?.name || '—'} />
          <ReviewRow label="پلن" value={offer?.name || '—'} />
          <ReviewRow label="موقعیت" value={locationLabel} />
          <ReviewRow label="سیستم‌عامل" value={selectedOs?.label || emailOrder.os} />
          <ReviewRow label="مبلغ سفارش" value={`${priceLabel(emailOrder.expectedTotalRial)} · ${periodLabels[emailOrder.billingPeriod]}`} />
        </div>
      </OperationEmail>}
      {linkUnavailable && <p className="info-box" role="status">پلن لینک‌شده دیگر برای این دوره در دسترس نیست. از فهرست فعلی انتخاب کنید.</p>}
      {selectionUnavailable && <p className="info-box" role="status">دیتاسنتر انتخاب‌شده دیگر برای سفارش در دسترس نیست. دیتاسنتر دیگری انتخاب کنید.</p>}
      {changedLocation && <p className="info-box" role="status">موقعیت درخواستی <bdi>{changedLocation.requested || 'نامشخص'}</bdi> است. این پلن اکنون در <bdi>{changedLocation.current}</bdi> عرضه می‌شود. موقعیت را از فهرست انتخاب کنید.</p>}
      <PageHeader title="ایجاد سرور جدید" subtitle="دیتاسنتر، دوره پرداخت و منابع را از کاتالوگ زنده انتخاب کنید." icon={<Server />}
        actions={<LinkButton to="/servers" variant="secondary" icon={<ArrowLeft size={18} />}>بازگشت</LinkButton>} />
      <Card padding="none" className="wizard-card">
        <div className="wizard-card__header">
          <div className="section-heading"><div className="section-heading__title">
            <h2 ref={stepTitle} tabIndex={-1} style={{ scrollMarginTop: '6rem' }}>{serverSteps[step]}</h2>
          </div></div>
          <p>{['دیتاسنتر فعال و سپس موقعیت واقعی سرور را انتخاب کنید.', 'دوره پرداخت را پیش از انتخاب منابع مشخص کنید.', 'فقط محصولات قابل سفارش در موقعیت و دوره انتخاب‌شده نمایش داده می‌شوند.', 'سیستم عامل قابل نصب روی محصول انتخابی را مشخص کنید.', 'موجودی کیف پول را برای پرداخت بررسی کنید.', 'نام سرور و جزئیات سفارش را بررسی و تایید کنید.'][step]}</p>
        </div>
        <Stepper steps={serverSteps} current={step} />
        <div className="wizard-card__content" aria-busy={catalog.loading || submitting}>
          {catalogState ? (
            <div className="storefront-state" role={catalog.error ? 'alert' : 'status'}>
              <Server size={30} /><p>{catalogState}</p>
              {!catalog.loading ? <Button variant="secondary" onClick={refreshCatalog}>تلاش دوباره</Button> : null}
            </div>
          ) : <>
            {!!pricingWarnings.length && <div className="info-box" role="status">
              قیمت برخی پلن‌های {pricingWarnings.map(item => item.name).join('، ')} موقتاً در دسترس نیست.
              <Button variant="secondary" onClick={refreshCatalog}>بررسی دوبارهٔ قیمت‌ها</Button>
            </div>}
            {step === 0 ? <div className="storefront-stack">
              <div className="choice-grid storefront-grid">
                {datacenters.map((item) => (
                  <button type="button" aria-pressed={providerId === item.id} className={`choice-card provider-card ${providerId === item.id ? 'choice-card--selected' : ''}`} key={item.id}
                    onClick={() => { if (providerId !== item.id) { setSelectionUnavailable(false); setProviderId(item.id); setLocation(''); setBillingPeriod(''); resetOffer() } }}>
                    <span className="provider-card__logo"><img src={item.logo} alt={item.name} /></span>
                    <strong>{item.name}</strong><span>{formatFaNumber(item.locations.length)} موقعیت قابل سفارش</span>
                  </button>
                ))}
              </div>
              {provider ? <LocationCards locations={provider.locations} selected={location} onSelect={code => { if (code !== location) { setLocation(code); setBillingPeriod(''); resetOffer() } }} /> : <p className="storefront-hint">برای مشاهده موقعیت‌ها، ابتدا یک دیتاسنتر انتخاب کنید.</p>}
              {provider && !provider.locations.length ? <div className="storefront-state"><p>موقعیت قابل سفارشی برای این دیتاسنتر موجود نیست.</p><Button variant="secondary" onClick={reloadCatalog}>دریافت دوباره کاتالوگ</Button></div> : null}
            </div> : null}
            {step === 1 ? <div className="storefront-stack">
              <div className="choice-grid storefront-grid">{periods.map((period) => (
                <button type="button" key={period} aria-pressed={billingPeriod === period} className={`choice-card ${billingPeriod === period ? 'choice-card--selected' : ''}`}
                  onClick={() => { if (billingPeriod !== period) { setBillingPeriod(period); resetOffer() } }}>
                  <WalletCards size={26} /><strong>{periodLabels[period]}</strong>
                  <span>{period === 'hourly' ? 'پرداخت برای هر ساعت' : 'محصول با دوره ماهانه واقعی'}</span>
                </button>
              ))}</div>
              {billingPeriod && <p className="info-box billing-period-explanation">{periodExplanation[billingPeriod]}</p>}
              {billingPeriod && <div role="table" aria-label="مقایسهٔ قیمت پلن‌ها" className="storefront-price-table">
                <div role="row" className="storefront-price-head"><strong role="columnheader">پلن</strong><strong role="columnheader">قیمت ساعتی</strong><strong role="columnheader">قیمت ماهانه</strong></div>
                {locationOffers.map(item => <div key={item.id} role="row" className="storefront-price-row info-box">
                  <strong role="rowheader"><bdi>{item.name}</bdi></strong>
                  {periodOrder.map(period => {
                    const quote = item.prices.find(item => item.period === period)
                    return <span role="cell" key={period} className={billingPeriod === period ? 'storefront-price-selected' : undefined}>
                      <small className="storefront-mobile-price-label">{periodLabels[period]}</small>
                      {quote ? priceLabel(quote.totalRial) : 'در دسترس نیست'}
                      {billingPeriod === period && <small>دورهٔ انتخابی</small>}
                    </span>
                  })}
                </div>)}
              </div>}
              {!periods.length ? <div className="storefront-state"><p>برای این موقعیت، دوره پرداخت قابل سفارشی موجود نیست.</p><Button variant="secondary" onClick={reloadCatalog}>دریافت دوباره کاتالوگ</Button></div> : null}
            </div> : null}
            {step === 2 ? <div className="storefront-stack">
              <div className="choice-grid storefront-grid">{visibleOffers.map((item) => {
                return <button type="button" key={item.id} aria-pressed={offerId === item.id} className={`choice-card plan-card ${offerId === item.id ? 'choice-card--selected' : ''}`}
                  onClick={() => { if (offerId !== item.id) { resetOffer(); setOfferId(item.id) } }}>
                  <Cpu size={26} /><strong dir="auto">{item.name}</strong><span>{item.category === 'cloud' ? 'سرور ابری' : item.category === 'vps' ? 'سرور مجازی' : item.category}</span>
                  <span>{formatFaNumber(item.vcpu)} هسته · {formatFaNumber(item.memoryMb / 1024)} گیگابایت حافظه</span>
                  <span><Database size={14} />{formatFaNumber(item.diskGb)} گیگابایت دیسک</span>
                  {item.provider === 'hetzner' ? <span>ترافیک ماهانهٔ پلن: {formatPanelTrafficTb(item.includedTrafficBytes ?? item.trafficOverage?.includedBytes)}</span>
                    : item.includedTrafficBytes != null ? <span><bdi>{formatTrafficTb(item.includedTrafficBytes)}</bdi> ترافیک</span>
                      : item.includedTrafficBytes === undefined && item.trafficGb != null ? <span><bdi>{formatTrafficTb(item.trafficGb * 1_000_000_000)}</bdi> ترافیک</span> : null}
                  <DualPrices prices={item.prices} selected={billingPeriod} />
                </button>
              })}</div>
              {!visibleOffers.length ? <div className="storefront-state"><p>محصول قابل سفارشی با این انتخاب‌ها موجود نیست.</p><Button variant="secondary" onClick={reloadCatalog}>دریافت دوباره کاتالوگ</Button></div> : null}
            </div> : null}
            {step === 3 ? <div className="storefront-stack">
              {shared && images.loading ? <p role="status">در حال دریافت سیستم‌عامل‌های قابل نصب…</p> : images.error ? <div role="alert"><p>{images.error}</p><Button variant="secondary" onClick={images.refetch}>تلاش دوباره</Button></div> : null}
              <div className="choice-grid storefront-grid">{operatingSystems.map((item) => (
                <button type="button" key={item.id} aria-pressed={os === item.id} className={`choice-card os-card ${os === item.id ? 'choice-card--selected' : ''}`} onClick={() => { if (os !== item.id) purchaseKey.current = crypto.randomUUID(); setOs(item.id); setSubmitError(null) }}>
                  <HardDrive size={26} /><strong dir="auto">{item.label || item.id}</strong>{item.family ? <span dir="auto">{item.family}</span> : null}
                </button>
              ))}</div>
              {!images.loading && !images.error && !operatingSystems.length ? <div className="storefront-state"><p>سیستم عامل قابل نصبی برای این محصول موجود نیست؛ محصول دیگری انتخاب کنید.</p><Button variant="secondary" onClick={reloadCatalog}>دریافت دوباره کاتالوگ</Button></div> : null}
            </div> : null}
            {step === 4 ? <div className="storefront-stack">
              {wallets.loading ? <div className="storefront-state" role="status">در حال دریافت کیف پول…</div> : wallet && !wallets.error
                ? <ReviewRow label="موجودی کیف پول" value={`${formatFaNumber(wallet.balance)} تومان`} />
                : <div className="storefront-state" role="alert"><p>{wallets.error || 'کیف پول در دسترس نیست.'}</p><Button variant="secondary" onClick={wallets.refetch}>تلاش دوباره</Button></div>}
              <div className="info-box"><WalletCards size={20} />{price && billingPeriod && requiredBalanceRial !== null ?
                <div className="review-list">
                  <ReviewRow label="مبلغ خودِ دوره" value={`${priceLabel(price.totalRial)} · ${periodLabels[billingPeriod]}`} />
                  <ReviewRow label={fundingLabel} value={priceLabel(requiredBalanceRial)} />
                  {!shared && !monthly && <p>حداقل اعتبار، شرط ساخت است. هنگام ثبت سفارش، تعهد سرورهای فعال دیگر هم بررسی می‌شود.</p>}
                </div> : <span>حداقل موجودی فعلاً مشخص نیست. برای ادامه کاتالوگ را به‌روزرسانی کنید.</span>}
                {price && requiredBalanceRial === null && <Button variant="secondary" onClick={refreshCatalog}>بررسی دوبارهٔ کاتالوگ</Button>}</div>
              {billingPeriod && <p className="info-box billing-period-explanation">{periodExplanation[billingPeriod]}</p>}
            </div> : null}
            {step === 5 ? <div className="review-grid">
              {billingPeriod && <p className="info-box billing-period-explanation">{periodExplanation[billingPeriod]}</p>}
              {offer && <DualPrices prices={offer.prices} selected={billingPeriod} />}
              {!shared && offer?.provider === 'hetzner' && <HetznerTraffic className="info-box" includedBytes={offer.includedTrafficBytes} overage={offer.trafficOverage} />}
              {!shared && offer?.provider === 'hetzner' && <p className="info-box">پس از آماده‌شدن سرور، نشانی اتصال و روش ورود اولیه را در «جزئیات سرور ← سیستم‌عامل و دسترسی» ببینید. اگر هتزنر رمز اولیه صادر کند، آن را در همین نشست سفارش به‌صورت یک‌بارمصرف دریافت کنید.</p>}
              {shared ? <p className="info-box">نام اولیه سرور توسط سرویس مرجع تعیین می‌شود. مبلغ تومانی برآورد نرخ جاری است؛ تسویه با تعرفه و نرخ معتبر هنگام ثبت سفارش انجام می‌شود.</p> : <Input label="نام سرور" value={name} disabled={submitting} maxLength={63} dir="ltr" placeholder="my-server" onChange={(event) => { setName(event.target.value); setSubmitError(null) }}
                hint="۳ تا ۶۳ نویسه انگلیسی، عدد یا خط تیره؛ ابتدا و انتها حرف یا عدد باشد." error={name && !nameValid ? 'نام سرور معتبر نیست.' : undefined} />
              }
              <div className="review-list">
                <ReviewRow label="دیتاسنتر" value={provider?.name ?? 'انتخاب نشده'} />
                <ReviewRow label="موقعیت" value={locationLabel} />
                <ReviewRow label="دوره پرداخت" value={billingPeriod ? periodLabels[billingPeriod] : 'انتخاب نشده'} />
                <ReviewRow label="محصول" value={offer?.name ?? 'انتخاب نشده'} />
                <ReviewRow label="منابع" value={offer ? `${formatFaNumber(offer.vcpu)} هسته / ${formatFaNumber(offer.memoryMb / 1024)} GB حافظه / ${formatFaNumber(offer.diskGb)} GB دیسک` : 'انتخاب نشده'} />
                <ReviewRow label="سیستم عامل" value={selectedOs?.label || selectedOs?.id || 'انتخاب نشده'} />
                <ReviewRow label="کیف پول" value={wallet?.name ?? 'انتخاب نشده'} />
                <ReviewRow label="مبلغ پرداخت" value={price ? priceLabel(price.totalRial) : 'انتخاب نشده'} />
                <ReviewRow label={fundingLabel} value={requiredBalanceRial === null ? 'در دسترس نیست' : priceLabel(requiredBalanceRial)} />
              </div>
              {!locationValid || !periodValid || !offerValid || !selectedOs || !walletValid ? <div className="storefront-state" role="alert"><p>انتخاب‌های سفارش معتبر نیست؛ کاتالوگ را دوباره دریافت و مراحل را تکمیل کنید.</p><Button variant="secondary" onClick={reloadCatalog}>انتخاب دوباره</Button></div> : null}
              {submitError && !shortfall ? <div className="storefront-state" role="alert"><p>{submitError.message}</p><LinkButton to="/servers" variant="secondary">بررسی سرورهای من</LinkButton><Button variant="secondary" onClick={() => setStep(0)}>بررسی انتخاب‌های سفارش</Button></div> : null}
            </div> : null}
            {step >= 4 && !shared && offer?.provider === 'hetzner' && <div className="info-box">
              <p>در «جزئیات سرور ← شبکه ← تعویض IPv4 اصلی» هزینه را پیش از تأیید می‌بینید. آدرس فعلی باید قابل آزادسازی و بدون حفاظت حذف یا DNS معکوس سفارشی باشد. نتیجهٔ عملیات قبلی باید مشخص و موجودی کیف پول کافی باشد.</p>
              <p>تعویض ممکن است اتصال را موقتاً قطع کند. برای بررسی اختلال از <LinkButton to="/tickets" variant="secondary" size="sm">پشتیبانی</LinkButton> کمک بگیرید.</p>
            </div>}
            {step >= 4 && shortfall ? <div className="checkout-funding" role="alert">
              <strong>موجودی کیف پول شما کافی نیست.</strong>
              <p>{monthly ? 'برای ساخت سرور، پیش‌پرداخت دورهٔ ماهانه لازم است.' : shared ? 'اعتبار کیف پول را برای ثبت سفارش افزایش دهید.' : `برای ساخت سرور، اعتبار ${coverageLabel} آینده لازم است.`}</p>
              <div className="review-list"><ReviewRow label="موجودی کیف پول" value={priceLabel(shortfall.balanceRial)} /><ReviewRow label="مبلغ پرداخت سفارش" value={priceLabel(shortfall.orderTotalRial)} /><ReviewRow label="حداقل موجودی موردنیاز" value={priceLabel(shortfall.requiredBalanceRial)} /><ReviewRow label="مبلغ افزایش موجودی" value={priceLabel(shortfall.shortfallRial)} /></div>
              <LinkButton to="/wallet?returnTo=server-checkout" onClick={() => preserveOrder()}>افزایش موجودی کیف پول</LinkButton>
              <Button variant="secondary" onClick={() => { setSubmitError(null); wallets.refetch() }}>بررسی دوباره موجودی</Button>
            </div> : null}
          </>}
        </div>
      </Card>
        <div className="wizard-card__footer storefront-footer">
          <Button variant="secondary" disabled={submitting} onClick={() => {
            if (step === 0) { clearCheckoutDraft(user?.id); navigate('/servers') }
            else setStep(value => value - 1)
          }}>{step === 0 ? 'انصراف' : 'مرحله قبل'}</Button>
          <Button icon={step === serverSteps.length - 1 ? <CheckCircle2 size={18} /> : undefined} disabled={submitting || !canContinue} onClick={next}>{submitting ? 'در حال ایجاد...' : step === serverSteps.length - 1 ? 'تایید و ایجاد سرور' : 'مرحله بعد'}</Button>
        </div>
    </div>
  )
}

function ReviewRow({ label, value }: { label: string; value: string }) {
  return <div><span>{label}</span><strong>{value}</strong></div>
}

const domainSteps = ['انتخاب دامنه', 'مالی', 'تایید نهایی']

export function RegisterDomainPage() {
  const [step, setStep] = useState(0)
  const [domain, setDomain] = useState('')
  const [availability, setAvailability] = useState<DomainAvailability | null>(null)
  const availabilityRequest = useRef(0)
  const [checking, setChecking] = useState(false)
  const [period, setPeriod] = useState('1')
  const [submitting, setSubmitting] = useState(false)
  const navigate = useNavigate()
  const { showToast } = useToast()
  const normalizedDomain = useMemo(() => domain.trim().replace(/^https?:\/\//, '').replace(/\/$/, ''), [domain])
  const searched = availability?.domain === normalizedDomain
  const available = searched && availability?.available === true
  const canContinue = available && !checking && !submitting
  const price = availability && availability.pricePerYear > 0 ? `${formatFaNumber(availability.pricePerYear)} تومان / سال` : 'در دسترس نیست'

  useEffect(() => () => { availabilityRequest.current++ }, [])

  const changeDomain = (value: string) => {
    availabilityRequest.current++
    setDomain(value)
    setAvailability(null)
    setChecking(false)
  }

  const checkAvailability = async () => {
    const request = ++availabilityRequest.current
    const requestedDomain = normalizedDomain
    setAvailability(null)
    setChecking(true)
    try {
      const result = await checkDomainAvailability(requestedDomain)
      if (request !== availabilityRequest.current) return
      if (result.domain !== requestedDomain) throw new Error('پاسخ بررسی با دامنهٔ درخواستی مطابقت ندارد؛ دوباره بررسی کنید.')
      setAvailability(result)
      if (!result.available) showToast('این دامنه برای ثبت در دسترس نیست.')
    } catch (error) {
      if (request !== availabilityRequest.current) return
      showToast(error instanceof Error ? error.message : 'بررسی دامنه ناموفق بود.')
    } finally {
      if (request === availabilityRequest.current) setChecking(false)
    }
  }

  const finish = async () => {
    if (!canContinue) return
    if (step < 2) {
      setStep((value) => value + 1)
      return
    }
    setSubmitting(true)
    try {
      await registerDomain({ domain: normalizedDomain, periodYears: Number(period) })
      showToast('سفارش دامنه با موفقیت ثبت شد.')
      navigate('/domains')
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'ثبت دامنه ناموفق بود.')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="page-stack wizard-page">
      <PageHeader title="ثبت دامنه جدید" subtitle="دامنه مورد نظر خود را جستجو و ثبت کنید." icon={<Network />} actions={<LinkButton to="/domains" variant="secondary" icon={<ArrowLeft size={18} />}>بازگشت به دامنه‌ها</LinkButton>} />
      <Card padding="none" className="wizard-card">
        <div className="wizard-card__header"><SectionHeading title={domainSteps[step]} /><p>{step === 0 ? 'نام دامنه را جستجو و دوره ثبت را انتخاب کنید.' : step === 1 ? 'روش پرداخت و دوره ثبت را بررسی کنید.' : 'جزئیات سفارش دامنه را تایید کنید.'}</p></div>
        <Stepper steps={domainSteps} current={step} />
        <div className="wizard-card__content">
          {step === 0 ? (
            <div className="domain-search-step">
              <div className="domain-search-row">
                <Input label="جستجوی دامنه" value={domain} onChange={(event) => changeDomain(event.target.value)} placeholder="example.com" />
                <Button icon={<Search size={18} />} disabled={!normalizedDomain.includes('.') || checking} onClick={checkAvailability}>{checking ? 'در حال بررسی...' : 'بررسی'}</Button>
              </div>
              {searched ? (
                available ? (
                  <div className="domain-result"><CheckCircle2 size={24} /><div><strong>{normalizedDomain}</strong><span>این دامنه برای ثبت در دسترس است.</span></div><strong>{price}</strong></div>
                ) : (
                  <p className="muted-copy">این دامنه در دسترس نیست؛ نام دیگری را امتحان کنید.</p>
                )
              ) : <p className="muted-copy">پسوند دامنه را نیز وارد کنید؛ برای نمونه example.com</p>}
            </div>
          ) : null}
          {step === 1 ? (
            <div className="wizard-form">
              <Select label="دوره ثبت" value={period} onChange={(event) => setPeriod(event.target.value)}><option value="1">یک سال</option><option value="2">دو سال</option><option value="5">پنج سال</option></Select>
              <div className="info-box"><WalletCards size={20} /><span>مبلغ سفارش از کیف پول حساب کسر می‌شود.</span></div>
            </div>
          ) : null}
          {step === 2 ? (
            <div className="review-list review-list--centered">
              <ReviewRow label="دامنه" value={normalizedDomain || 'example.com'} />
              <ReviewRow label="دوره ثبت" value={`${period} سال`} />
              <ReviewRow label="هزینه نهایی" value={price} />
              <ReviewRow label="پرداخت" value="کیف پول" />
            </div>
          ) : null}
        </div>
        <div className="wizard-card__footer"><Button variant="secondary" disabled={step === 0 || submitting} onClick={() => setStep((value) => Math.max(0, value - 1))}>مرحله قبل</Button><Button onClick={finish} disabled={!canContinue}>{submitting ? 'در حال ثبت...' : step === 2 ? 'تایید و ثبت دامنه' : 'مرحله بعد'}</Button></div>
      </Card>
    </div>
  )
}

const periodExplanation: Record<BillingPeriod, string> = {
  monthly: 'با پرداخت ماهانه، قیمت سرور برای کل یک ماه پرداخت‌شده ثابت می‌ماند و تغییر نرخ دلار در طول این دوره مبلغ شما را افزایش نمی‌دهد. مبلغ دوره بعد هنگام تمدید بر اساس تعرفه معتبر آن زمان تعیین می‌شود.',
  hourly: 'سرور ساعتی را می‌توانید کمتر از یک روز نگه دارید. هزینهٔ هر ساعت با نرخ معتبر همان ساعت محاسبه می‌شود و ممکن است تغییر کند. خاموش‌کردن سرور هزینه را متوقف نمی‌کند. پس از تأیید حذف توسط ارائه‌دهنده، برداشت‌های بعدی متوقف می‌شوند.',
}
function DualPrices({ prices, selected }: { prices: Array<{ period: BillingPeriod; totalRial: number }>; selected: BillingPeriod | '' }) {
  return <span className="storefront-dual-prices">{periodOrder.map(period => {
    const price = prices.find(p => p.period === period)
    return <span key={period}><strong>قیمت {periodLabels[period]}: </strong>{price ? priceLabel(price.totalRial) : 'در دسترس نیست'} / {period === 'hourly' ? 'ساعت' : 'ماه'}{selected === period ? ' (دوره انتخابی)' : ' (مقایسه)'}</span>
  })}</span>
}
