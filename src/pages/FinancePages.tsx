import {
  ArrowDownToLine,
  CircleDollarSign,
  CreditCard,
  Download,
  FileText,
  Plus,
  WalletCards,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { Button, LinkButton } from '../components/ui/Button'
import { Card, SectionHeading } from '../components/ui/Card'
import { FilterPanel } from '../components/ui/FilterPanel'
import { HistoryPagination } from '../components/ui/HistoryPagination'
import { Input, Select } from '../components/ui/FormControls'
import { Modal } from '../components/ui/Modal'
import { MetricCard } from '../components/ui/MetricCard'
import { PageHeader } from '../components/ui/PageHeader'
import { EmptyState, LoadingState, QueryError } from '../components/ui/States'
import { Badge, Table } from '../components/ui/Table'
import { useApiQuery } from '../hooks/useApiQuery'
import { ApiError } from '../lib/apiClient'
import { getInvoice, getWalletSummary, listFinancialDocuments, listTransactions } from '../lib/endpoints'
import { displayTimeZone, formatCount, formatFaDateTime, formatToman } from '../lib/format'
import { normalizeSearchText } from '../../backend/src/contracts/search-text'
import { useCustomerHistory } from '../hooks/useCustomerHistory'
import type { Invoice } from '../lib/types'
import { WalletRecharge } from '../components/ui/WalletRecharge'
import { WalletPaymentStatus } from '../components/ui/WalletPaymentStatus'
import { useAuth } from '../auth/AuthContext'
import { CopyableServerReference } from '../components/servers/FailureDetailsPanel'
import { WalletLedgerDescription } from '../components/ui/WalletLedgerCells'
import { emptyAmount, ledgerDescription, movementAmounts, transactionsCsv, transactionStatus } from '../lib/walletHistory'
import { chargeReferences } from '../lib/paymentHandoff'
import { readCheckoutDraft } from '../lib/serverCheckout'
import { formatTrafficTb, hetznerTrafficBlockBytes } from '../../backend/src/contracts/home-tariffs'

function startOfDay(value: string, timeZone: string) {
  const utc = Date.parse(value + 'T00:00:00Z')
  if (!Number.isFinite(utc)) return NaN
  const local = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
  let before = utc - 86_400_000, after = utc + 86_400_000
  while (after - before > 1) {
    const midpoint = Math.floor((before + after) / 2)
    const parts = local.formatToParts(midpoint)
    const day = ['year', 'month', 'day'].map(part => parts.find(item => item.type === part)?.value).join('-')
    if (day < value) before = midpoint
    else after = midpoint
  }
  return after
}

function FinancialDate({ date, dueAt, paidAt, timezone, label }: { date: string; dueAt?: string; paidAt?: string; timezone?: string; label?: string }) {
  return <>{label && `${label}: `}<time dateTime={date}>{formatFaDateTime(date, timezone)}</time>{dueAt && dueAt !== date && <small style={{ display: 'block' }}>سررسید: <time dateTime={dueAt}>{formatFaDateTime(dueAt, timezone)}</time></small>}{paidAt && <small style={{ display: 'block' }}>ثبت پرداخت: <time dateTime={paidAt}>{formatFaDateTime(paidAt, timezone)}</time></small>}</>
}

export function WalletPage() {
  const { user } = useAuth()
  const [searchParams] = useSearchParams()
  const chargeId = searchParams.get('charge')
  const receiptId = chargeId ?? searchParams.get('payment')
  const returnToCheckout = (searchParams.get('returnTo') === 'server-checkout' || !!receiptId) && !!readCheckoutDraft(user?.id)
  const [period, setPeriod] = useState<'24h' | '7d'>('24h')
  const [custom, setCustom] = useState(false), [start, setStart] = useState(''), [end, setEnd] = useState('')
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(0)
  const timeZone = displayTimeZone(user?.timezone)
  const timezoneLabel = timeZone === 'Asia/Tehran' ? 'به وقت ایران' : `به وقت ${timeZone}`
  const customRange = useMemo(() => {
    if (!custom || !start || !end || end < start) return null
    const nextDay = new Date(Date.parse(end + 'T00:00:00Z') + 86_400_000)
    if (!Number.isFinite(nextDay.getTime())) return null
    const since = startOfDay(start, timeZone), until = startOfDay(nextDay.toISOString().slice(0, 10), timeZone)
    return Number.isFinite(since) && since < until ? { since, until } : null
  }, [custom, start, end, timeZone])
  const range = custom ? customRange : period

  const summary = useApiQuery(getWalletSummary)
  const transactions = useApiQuery(async () => ({ range, ...(range ? await listTransactions(range) : { rows: [], complete: true }) }), [range])
  const refreshSummary = summary.refetch, refreshTransactions = transactions.refetch
  useEffect(() => {
    const refresh = () => { refreshSummary(); refreshTransactions() }
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [refreshSummary, refreshTransactions])

  const summaryData = summary.data
  const query = normalizeSearchText(search)
  const rows = (transactions.data?.range === range ? transactions.data.rows : []).filter(item =>
    normalizeSearchText([ledgerDescription(item), item.description, item.serviceName, item.invoiceNumber, item.renewal?.invoiceNumber].filter(Boolean).join(' ')).includes(query))
  const partial = transactions.data?.range === range && !transactions.data.complete
  const singleWallet = summaryData?.wallets === 1
  const walletHistoryHeaders = ['شرح', 'مبلغ تراکنش', ...(!singleWallet ? ['کیف پول'] : []), `زمان تراکنش (${timezoneLabel})`, 'وضعیت']
  const pageSize = 50, pageCount = Math.ceil(rows.length / pageSize)
  const currentPage = Math.min(page, Math.max(0, pageCount - 1))
  const visibleTransactions = rows.slice(currentPage * pageSize, (currentPage + 1) * pageSize)
  const downloadTransactions = () => {
    const url = URL.createObjectURL(new Blob([transactionsCsv(rows, user?.timezone)], { type: 'text/csv;charset=utf-8' }))
    const link = document.createElement('a'); link.href = url; link.download = 'wallet-transactions.csv'; link.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  return (
    <div className="page-stack wallet-page">
      <PageHeader title="کیف پول 💰" subtitle="موجودی و گردش حساب" icon={<WalletCards />} actions={<WalletRecharge />} />
      {returnToCheckout ? <div className="info-box checkout-return"><span>انتخاب‌های سرور شما برای بازگشت از شارژ نگه داشته شده‌اند.</span><LinkButton to="/servers/create" variant="secondary">بازگشت به سفارش سرور</LinkButton></div> : null}
      {receiptId ? <WalletPaymentStatus key={receiptId} id={receiptId} byCharge={!!chargeId}
        onVerified={() => { summary.refetch(); transactions.refetch() }} /> : null}
      {summary.error && <QueryError message={summary.error} onRetry={summary.refetch} />}
      <MetricCard label="موجودی کل" value={summary.loading ? '...' : summary.error ? 'دریافت نشد' : formatToman(summaryData?.totalBalance ?? 0)} icon={CircleDollarSign} accent="green" />

      <Card className="wallet-transactions">
        <SectionHeading title="تراکنش‌ها" action={<Button variant="secondary" size="sm" icon={<Download size={16} />} disabled={!rows.length || partial || transactions.loading || !!transactions.error} onClick={downloadTransactions}>{query ? 'دانلود نتایج جست‌وجو' : 'دانلود تراکنش‌های این بازه'}</Button>} />
        {singleWallet && <p>کیف پول: {summaryData.defaultWallet}</p>}
        <div className="segmented-filter">
          <button type="button" aria-pressed={!custom && period === '24h'} className={!custom && period === '24h' ? 'active' : ''} onClick={() => { setCustom(false); setPeriod('24h'); setPage(0) }}>۲۴ ساعت اخیر</button>
          <button type="button" aria-pressed={!custom && period === '7d'} className={!custom && period === '7d' ? 'active' : ''} onClick={() => { setCustom(false); setPeriod('7d'); setPage(0) }}>۷ روز اخیر</button>
          <button type="button" aria-pressed={custom} className={custom ? 'active' : ''} onClick={() => { setCustom(true); setPage(0) }}>بازهٔ دلخواه</button>
        </div>
        <div className="form-stack">
          {custom && <div className="wallet-range"><Input label="تاریخ شروع (میلادی)" type="date" value={start} max={end || undefined} onChange={event => { setStart(event.target.value); setPage(0) }} />
            <Input label="تاریخ پایان (میلادی)" type="date" value={end} min={start || undefined} onChange={event => { setEnd(event.target.value); setPage(0) }} /></div>}
          <Input label="جست‌وجوی نام سرویس یا شمارهٔ فاکتور" search value={search} onChange={event => { setSearch(event.target.value); setPage(0) }} />
        </div>
        {partial && !transactions.loading && !transactions.error && <p role="status">سرویس مشترک فقط ۵۰ تراکنش آخر را ارائه می‌دهد. دانلود برای بازهٔ ناقص در دسترس نیست.</p>}
        {transactions.loading ? (
          <LoadingState label="در حال دریافت تراکنش‌ها..." />
        ) : transactions.error ? (
          <QueryError message={transactions.error} onRetry={transactions.refetch} />
        ) : custom && !customRange ? <p role="status">تاریخ شروع و پایان را به ترتیب انتخاب کنید.</p> : !visibleTransactions.length ? (
          <Table headers={walletHistoryHeaders}>
            <tr className="table-empty"><td colSpan={walletHistoryHeaders.length}>هیچ تراکنشی یافت نشد</td></tr>
          </Table>
        ) : (
          <Table headers={walletHistoryHeaders}>
            {visibleTransactions.map((transaction) => {
              const { renewal, scheduledAt } = transaction
              const [credit, debit] = movementAmounts(transaction)
              return <tr key={transaction.id}>
                <td>{renewal ? <span><bdi>{ledgerDescription(transaction)}</bdi></span> : <WalletLedgerDescription transaction={transaction} />}
                  {renewal && <p><Link to={`/invoices?invoice=${encodeURIComponent(renewal.invoiceId)}`}>فاکتور <bdi>{renewal.invoiceNumber}</bdi></Link></p>}
                  {renewal?.periodStart && renewal.periodEnd && <p>دورهٔ تمدید از <time dateTime={renewal.periodStart}>{formatFaDateTime(renewal.periodStart, timeZone, false)}</time> تا <time dateTime={renewal.periodEnd}>{formatFaDateTime(renewal.periodEnd, timeZone, false)}</time></p>}
                  {(renewal || scheduledAt) && <details><summary>جزئیات تراکنش</summary>
                    {scheduledAt && <p>سررسید: <time dateTime={scheduledAt}>{formatFaDateTime(scheduledAt, timeZone, false)}</time></p>}
                    {renewal?.subscriptionId && <div>شناسهٔ اشتراک <CopyableServerReference value={renewal.subscriptionId} label="کپی شناسهٔ اشتراک" /></div>}
                  </details>}
                </td>
                <td className={`ledger-amount ledger-amount--${debit !== emptyAmount ? 'debit' : 'credit'}`}>
                  {debit !== emptyAmount ? <>برداشت <bdi>{debit}</bdi></> : credit !== emptyAmount ? <>واریز <bdi>{credit}</bdi></> : emptyAmount}
                </td>
                {!singleWallet && <td>{transaction.wallet || emptyAmount}</td>}
                <td><time dateTime={transaction.date}>{formatFaDateTime(transaction.date, timeZone, false)}</time></td>
                <td><Badge>{transactionStatus(transaction.status)}</Badge></td>
              </tr>
            })}
          </Table>
        )}
        {!transactions.loading && !transactions.error && pageCount > 1 && <div className="segmented-filter" aria-label="صفحه‌بندی تراکنش‌ها" role="group">
          <Button variant="secondary" size="sm" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>صفحهٔ قبل</Button>
          <span aria-live="polite">صفحهٔ {formatCount(currentPage + 1)} از {formatCount(pageCount)} · {formatCount(rows.length)} تراکنش</span>
          <Button variant="secondary" size="sm" disabled={currentPage + 1 === pageCount} onClick={() => setPage(currentPage + 1)}>صفحهٔ بعد</Button>
        </div>}
      </Card>
    </div>
  )
}

interface FinancialListProps {
  type: 'invoice' | 'charge'
}

const invoiceStatusLabels: Record<string, string> = { pending: 'در انتظار پرداخت', overdue: 'سررسیدگذشته', paid: 'پرداخت شده', cancelled: 'لغو شده', refunded: 'مسترد شده' }
const invoicePeriods: Record<string, string> = { HOURLY: 'ساعتی', DAILY: 'روزانه', MONTHLY: 'ماهانه' }
const invoiceDescription = (text = '') => text.replace(/^(تمدید .*?[-—–]\s*)(HOURLY|DAILY|MONTHLY)\s*$/, (_match, prefix, period) => prefix + invoicePeriods[period])
const chargeStatusLabels: Record<string, string> = {
  pending: 'در انتظار', approved: 'تایید شده', rejected: 'رد شده', processing: 'در حال پردازش',
}

function FinancialList({ type }: FinancialListProps) {
  const { user } = useAuth()
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState('all')
  const isInvoice = type === 'invoice'
  const Icon = isInvoice ? FileText : CreditCard

  const active = useCustomerHistory(async filters => {
    try { return { ...await listFinancialDocuments(type, filters), unavailable: '' } }
    catch (error) {
      if (isInvoice && error instanceof ApiError && error.status === 501) return { items: [], pagination: undefined, unavailable: error.message }
      throw error
    }
  }, { search: query, status }, type)
  const { search, loading, resetPage } = active

  const rows = useMemo(() => {
    const items = (active.data?.items ?? []) as Array<Partial<Pick<Invoice, 'description' | 'traffic' | 'dueAt' | 'paidAt'>> & {
      number: string; invoiceNumber?: string; paymentReference?: string; status: string; amount: number; formattedAmount?: string; date: string; id: string
    }>
    if (active.data?.pagination) return items
    // Older platform APIs return a single page. Preserve client-side filtering for those responses.
    return items.filter((item) => {
      const haystack = normalizeSearchText(`${item.number} ${item.description ?? ''} ${item.invoiceNumber ?? ''} ${item.paymentReference ?? ''} ${isInvoice ? invoiceDescription(item.description) : ''}`)
      const matchesQuery = !search || haystack.includes(search)
      const matchesStatus = status === 'all' || item.status === status
      return matchesQuery && matchesStatus
    })
  }, [active.data, search, status, isInvoice])

  return (
    <div className="page-stack financial-list-page">
      <PageHeader
        title={isInvoice ? 'فاکتورها 📄' : 'درخواست‌های شارژ 💳'}
        subtitle={isInvoice ? 'مشاهده و مدیریت فاکتورهای شما' : 'مشاهده وضعیت درخواست‌های واریز به کیف پول'}
        icon={<Icon />}
      />
      <FilterPanel
        query={query}
        onQueryChange={value => { setQuery(value); resetPage() }}
        placeholder={isInvoice ? 'جستجو در شماره فاکتور یا توضیحات...' : 'جستجو در شماره درخواست، پیگیری پرداخت یا فاکتور...'}
        onReset={() => { setQuery(''); setStatus('all'); resetPage() }}
      >
        <Select value={status} onChange={(event) => { setStatus(event.target.value); resetPage() }} aria-label="وضعیت">
          <option value="all">همه وضعیت‌ها</option>
          {Object.entries(isInvoice ? invoiceStatusLabels : chargeStatusLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </Select>
      </FilterPanel>
      <Card className={!loading && !active.error && !active.data?.unavailable && !rows.length ? 'resource-empty-card' : undefined}>
        <SectionHeading title={isInvoice ? 'لیست فاکتورها' : 'لیست درخواست‌ها'} />
        {loading ? (
          <LoadingState label="در حال دریافت..." />
        ) : active.error ? (
          <QueryError message={active.error} onRetry={active.refetch} />
        ) : active.data?.unavailable ? (
          <EmptyState icon={FileText} title="فاکتور رسمی در سرویس مرجع ارائه نشده است" description={active.data.unavailable} action={<><LinkButton to="/charge-requests" variant="secondary">سوابق پرداخت</LinkButton><LinkButton to="/wallet" variant="secondary">گردش حساب کیف پول</LinkButton></>} />
        ) : !rows.length ? (
          <EmptyState
            icon={isInvoice ? FileText : ArrowDownToLine}
            title={isInvoice ? 'فاکتوری یافت نشد' : 'درخواست شارژی یافت نشد'}
            description={query || status !== 'all' ? 'فیلتر یا عبارت جستجو را تغییر دهید.' : isInvoice ? 'فاکتورهای صادرشده در این بخش نمایش داده می‌شوند.' : 'پس از ثبت واریز، وضعیت درخواست اینجا نمایش داده می‌شود.'}
            action={isInvoice ? <LinkButton to="/dashboard">بازگشت به داشبورد</LinkButton> : <LinkButton to="/wallet" icon={<Plus size={18} />}>شارژ کیف پول</LinkButton>}
          />
        ) : (
          <Table headers={isInvoice ? ['شماره', 'شرح', 'مبلغ', 'تاریخ', 'وضعیت'] : ['شماره', 'شماره پیگیری پرداخت', 'فاکتور', 'مبلغ', 'تاریخ', 'وضعیت', 'پیگیری']}>
            {rows.map((row) => (
              <tr key={row.id}>
                <td>{row.number}</td>
                <td>{isInvoice ? <>{invoiceDescription(row.description)}{row.traffic?.length ? <details>
                  <summary>جزئیات ترافیک مازاد</summary>
                  <ul>{row.traffic.map(line => <li key={line.month}>
                    <bdi>{line.month}</bdi> · حجم صورتحساب <bdi>{formatTrafficTb(line.blocks * hetznerTrafficBlockBytes)}</bdi> · {formatCount(line.totalRial)} ریال (مالیات {formatCount(line.taxRial)} ریال)
                    <br />مصرف قبلی <bdi>{formatTrafficTb(line.previousOutgoingBytes)}</bdi>، مصرف فعلی <bdi>{formatTrafficTb(line.outgoingBytes)}</bdi>، سهمیه <bdi>{formatTrafficTb(line.includedBytes)}</bdi>
                    <br />هر یورو {formatCount(Number(line.fxRate))} ریال · {formatFaDateTime(line.fxAt, user?.timezone)}
                  </li>)}</ul>
                </details> : null}</> : chargeReferences(row).paymentReference ?? '—'}</td>
                {!isInvoice && <td>{chargeReferences(row).invoiceNumber ?? '—'}</td>}
                <td>{row.formattedAmount ?? formatToman(row.amount)}</td>
                <td><FinancialDate label={isInvoice ? 'صدور' : undefined} date={row.date} dueAt={isInvoice ? row.dueAt : undefined} paidAt={isInvoice ? row.paidAt : undefined} timezone={user?.timezone} /></td>
                <td><Badge tone={isInvoice && row.status === 'overdue' ? 'warning' : undefined}>{(isInvoice ? invoiceStatusLabels : chargeStatusLabels)[row.status] ?? 'نامشخص'}</Badge></td>
                {!isInvoice && <td><LinkButton to={`/wallet?charge=${encodeURIComponent(row.id)}`} variant="secondary">پیگیری درخواست</LinkButton></td>}
              </tr>
            ))}
          </Table>
        )}
        {!loading && !active.error && <HistoryPagination label="صفحه‌بندی سوابق مالی" {...active} />}
      </Card>
    </div>
  )
}

export function InvoicesPage() {
  const [search, setSearch] = useSearchParams()
  const id = search.get('invoice')
  const invoice = useApiQuery(() => id ? getInvoice(id) : Promise.resolve(null), [id])
  const data = invoice.data?.id === id ? invoice.data : null
  const { user } = useAuth()
  return <><FinancialList type="invoice" /><Modal open={!!id} title={data ? `فاکتور ${data.number}` : 'جزئیات فاکتور'} onClose={() => {
    const next = new URLSearchParams(search)
    next.delete('invoice')
    setSearch(next)
  }}>
    {invoice.loading && <LoadingState label="در حال دریافت فاکتور..." />}
    {invoice.error && <QueryError message={invoice.error} onRetry={invoice.refetch} />}
    {data && <div className="form-stack">
      <p>{invoiceDescription(data.description)}</p><strong>{formatToman(data.amount)}</strong>
      <p>{invoiceStatusLabels[data.status] || data.status}</p>
      <p><FinancialDate date={data.date} dueAt={data.dueAt} paidAt={data.paidAt} timezone={user?.timezone} /></p>
    </div>}
  </Modal></>
}

export function ChargeRequestsPage() {
  return <FinancialList type="charge" />
}
