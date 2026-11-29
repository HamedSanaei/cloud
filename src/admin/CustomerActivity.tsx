import { useState } from 'react'
import { Link } from 'react-router-dom'
import { Select } from '../components/ui/FormControls'
import { Button } from '../components/ui/Button'
import { useApiQuery } from '../hooks/useApiQuery'
import { formatCount, formatFaDateTime } from '../lib/format'
import { adminApi, type ActivityResult } from './api'

const actionLabels: Record<string, string> = {
  register: 'ثبت‌نام', login: 'ورود', logout: 'خروج', session_refresh: 'تمدید نشست',
  session_list: 'مشاهده نشست‌ها', session_end: 'پایان دادن به نشست', profile_view: 'مشاهده پروفایل', profile_update: 'تغییر تنظیمات حساب',
  order_view: 'مشاهده سفارش', order_create: 'ثبت سفارش', order_pay: 'پرداخت سفارش', order_cancel: 'لغو سفارش',
  wallet_view: 'مشاهده سوابق کیف پول', payment_create: 'درخواست پرداخت تاباپی', payment_verify: 'استعلام پرداخت تاباپی',
  invoice_view: 'مشاهده فاکتور', ticket_view: 'مشاهده تیکت', ticket_create: 'ایجاد تیکت', ticket_read: 'ثبت خواندن پیام تیکت',
  ticket_reply: 'ارسال پیام تیکت', server_view: 'مشاهده سرور', server_create: 'درخواست ساخت سرور',
  server_action: 'درخواست عملیات سرور', server_action_check: 'استعلام وضعیت عملیات سرور',
  'page.dashboard': 'مشاهده داشبورد', 'page.servers': 'مشاهده فهرست سرورها', 'page.server_detail': 'مشاهده صفحه مدیریت سرور',
  'page.server_create': 'مشاهده فرم ساخت سرور', 'page.orders': 'مشاهده صفحه سفارش‌ها', 'page.tickets': 'مشاهده صفحه تیکت‌ها',
  'page.wallet': 'مشاهده صفحه کیف پول', 'page.invoices': 'مشاهده صفحه فاکتورها', 'page.invoice_detail': 'مشاهده جزئیات فاکتور',
  'page.charge_requests': 'مشاهده صفحه درخواست‌های شارژ', 'page.profile': 'مشاهده صفحه پروفایل', 'page.sessions': 'مشاهده صفحه نشست‌ها',
  'page.settings': 'مشاهده صفحه تنظیمات', 'page.ips': 'مشاهده صفحه IP', 'page.traffic': 'مشاهده صفحه بسته‌های ترافیک',
  'page.domains': 'مشاهده صفحه دامنه‌ها', 'page.platform': 'مشاهده صفحه اتصال تلگرام',
}
const resultLabels: Record<ActivityResult, string> = { success: 'پاسخ موفق', accepted: 'درخواست پذیرفته شد', failed: 'درخواست ناموفق' }
const operationLabels: Record<string, string> = {
  creating: 'در حال ایجاد', awaiting_payment: 'در انتظار پرداخت', pending: 'در انتظار', succeeded: 'تأیید شده',
  failed: 'ناموفق', unknown: 'نامشخص', queued: 'در صف', running: 'در حال اجرا', provisioning: 'در حال ساخت',
  paid: 'پرداخت شده', active: 'تحویل شده', cancelled: 'لغو شده', refunded: 'بازپرداخت شده', requires_review: 'نیازمند بررسی',
}
const operationUrl = { order: '/admin/orders/', server: '/admin/servers/', payment: '/admin/settings/tabapay?paymentId=' }

export function CustomerActivityPanel({ userId, canReadFinance }: { userId: string; canReadFinance: boolean }) {
  const [opened, setOpened] = useState(false)
  return <details className="admin-panel admin-activity-panel" onToggle={event => setOpened(event.currentTarget.open)}>
    <summary>لاگ فعالیت</summary>
    {opened && <ActivityTimeline userId={userId} canReadFinance={canReadFinance} />}
  </details>
}

function ActivityTimeline({ userId, canReadFinance }: { userId: string; canReadFinance: boolean }) {
  const [result, setResult] = useState<ActivityResult | ''>('')
  const [pages, setPages] = useState<Array<string | null>>([null])
  const cursor = pages.at(-1) ?? null
  const timeline = useApiQuery(() => adminApi.userActivity(userId, result, cursor), [userId, result, cursor])
  return <>
    <p className="admin-muted">از زمان فعال‌سازی ثبت فعالیت. مشاهدهٔ صفحه از مرورگر گزارش می‌شود. نتیجهٔ درخواست HTTP و وضعیت فعلی سفارش، پرداخت یا عملیات جداگانه نمایش داده می‌شوند. تلاش‌های ورود بدون هویت قابل انتساب در خط زمانی حساب ثبت نمی‌شوند.</p>
    <Select label="نتیجهٔ درخواست" value={result} onChange={event => { setResult(event.target.value as ActivityResult | ''); setPages([null]) }}>
      <option value="">همه</option>
      {Object.entries(resultLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
    </Select>
    {timeline.loading ? <p role="status">در حال دریافت فعالیت‌ها…</p> : timeline.error ?
      <div role="alert">{timeline.error} <Button variant="secondary" onClick={timeline.refetch}>تلاش دوباره</Button></div> :
      <ol className="admin-timeline admin-activity-list">
        {timeline.data?.items.map(event => <li key={event.id}>
          <div><strong>{actionLabels[event.action] ?? 'فعالیت حساب'}</strong> <span>{resultLabels[event.result]} ({formatCount(event.httpStatus)})</span></div>
          <time dateTime={event.occurredAt}>{formatFaDateTime(event.occurredAt, 'Asia/Tehran', true, true)}</time>
          <div>شناسهٔ پیگیری <bdi>{event.id}</bdi></div>
          {event.referenceId && <div>شناسهٔ مرجع <bdi>{event.referenceId}</bdi></div>}
          {event.operation && <div>وضعیت فعلی: {operationLabels[event.operation.status] ?? 'در سوابق عملیات'}
            {(event.operation.kind !== 'payment' || canReadFinance) && <> · <Link to={operationUrl[event.operation.kind] + event.operation.id}>مشاهده سابقه</Link></>}
          </div>}
        </li>)}
      </ol>}
    {!timeline.loading && !timeline.error && !timeline.data?.items.length && <p>فعالیتی برای نمایش وجود ندارد.</p>}
    <div className="admin-pager">
      <Button variant="secondary" disabled={pages.length <= 1 || timeline.loading} onClick={() => setPages(previous => previous.slice(0, -1))}>صفحه قبل</Button>
      <Button variant="secondary" disabled={!timeline.data?.nextCursor || !!timeline.error || timeline.loading} onClick={() => {
        const next = timeline.data?.nextCursor
        if (next) setPages(previous => [...previous, next])
      }}>صفحه بعد</Button>
    </div>
  </>
}
