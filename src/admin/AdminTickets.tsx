import { ArrowDown } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { adminApi, adminInboxChanged, type AdminTicketDetail } from './api'
import { useApiQuery } from '../hooks/useApiQuery'
import { Button } from '../components/ui/Button'
import { Modal } from '../components/ui/Modal'
import { Input, Select } from '../components/ui/FormControls'
import { Badge } from '../components/ui/Table'
import { Card } from '../components/ui/Card'
import { formatFaDateTime } from '../lib/format'
import { isTicketWaiting, ticketStatusLabel } from '../lib/tickets'

function requestKey(attempt: { current: { key: string; id: string } | null }, data: object) {
  const key = JSON.stringify(data)
  if (attempt.current?.key !== key) attempt.current = { key, id: crypto.randomUUID() }
  return attempt.current.id
}

export function AdminTickets() {
  const attempt = useRef<{ key: string; id: string } | null>(null)
  const lock = useRef(false)
  const [reply, setReply] = useState(''), [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const [page, setPage] = useState(1), [status, setStatus] = useState('')
  const [params, setParams] = useSearchParams()
  const selectedId = params.get('ticket')
  const setSelected = (ticket: { id: string } | null) => setParams(current => {
    const next = new URLSearchParams(current)
    if (ticket) next.set('ticket', ticket.id); else next.delete('ticket')
    return next
  })
  const [creating, setCreating] = useState(false)
  const tickets = useApiQuery(() => adminApi.tickets({ page, status, search: '' }), [page, status])
  const detail = useApiQuery(() => selectedId ? adminApi.ticket(selectedId) : Promise.resolve(null), [selectedId])
  const current = detail.data?.id === selectedId ? detail.data : null
  const refreshDetail = detail.refetch
  useEffect(() => {
    if (!selectedId) return
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') refreshDetail()
    }, 15_000)
    return () => window.clearInterval(timer)
  }, [selectedId, refreshDetail])
  async function act(close = false) {
    if (!current || lock.current) return
    lock.current = true
    setBusy(true); setError('')
    const input = close ? { close: true as const } : { reply: reply.trim() }
    try {
      await adminApi.actOnTicket(current.id, { ...input, requestId: requestKey(attempt, { id: current.id, ...input }) })
      setReply(''); attempt.current = null; tickets.refetch(); detail.refetch()
      window.dispatchEvent(new Event(adminInboxChanged))
    } catch (e) { setError(e instanceof Error ? e.message : 'عملیات تیکت ثبت نشد.') }
    finally { lock.current = false; setBusy(false) }
  }

  return <div className="page-stack"><h1>تیکت‌های پشتیبانی</h1>
    <div className="admin-ticket-toolbar">
      <Button onClick={() => setCreating(true)}>تیکت جدید برای مشتری</Button>
      <Select label="وضعیت تیکت" value={status} onChange={event => { setStatus(event.target.value); setPage(1) }}>
        <option value="">همه</option><option value="pending">در انتظار پاسخ</option><option value="review">در حال بررسی</option>
        <option value="answered">پاسخ داده شده</option><option value="closed">بسته شده</option>
      </Select>
    </div>
    {tickets.loading ? <p role="status">در حال دریافت…</p> : tickets.error ? <p role="alert">دریافت تیکت‌ها ناموفق بود.</p> : <div className="admin-ticket-list">
      {tickets.data?.items.map(ticket => {
        const waiting = isTicketWaiting(ticket.status)
        return <Card className="admin-ticket-row" key={ticket.id}>
          <div className="admin-ticket-row__body">
            <div className="admin-ticket-row__heading">
              <h2><bdi>{ticket.title}</bdi></h2>
              <Badge tone={waiting ? 'warning' : ticket.status === 'answered' ? 'success' : 'neutral'}>
                {waiting ? 'منتظر پاسخ پشتیبانی' : ticketStatusLabel(ticket.status)}
              </Badge>
            </div>
            <dl className="admin-ticket-row__meta">
              <div><dt>مشتری</dt><dd>{ticket.ownerEmail ? <bdi dir="ltr">{ticket.ownerEmail}</bdi> : <bdi>{ticket.ownerId}</bdi>}</dd></div>
              <div><dt>سرور</dt><dd><bdi>{ticket.relatedServer?.name ?? 'بدون سرور مرتبط'}</bdi></dd></div>
            </dl>
            {ticket.preview && <p className="admin-ticket-row__preview" dir="auto">{ticket.preview}</p>}
          </div>
          <Button className="admin-ticket-row__open" variant="secondary" onClick={() => { setSelected(ticket); setReply(''); setError('') }}>باز کردن تیکت</Button>
        </Card>
      })}
    </div>}
    {!tickets.loading && tickets.data?.total === 0 && <p>تیکتی یافت نشد.</p>}
    <div className="wizard-card__footer"><Button disabled={page <= 1} onClick={() => setPage(p => p - 1)}>قبلی</Button><Button disabled={!tickets.data || page >= tickets.data.pages} onClick={() => setPage(p => p + 1)}>بعدی</Button></div>
    <Modal open={!!selectedId} className="admin-ticket-dialog" trapFocus title={current?.title || 'جزئیات تیکت'} onClose={() => { if (!busy) setSelected(null) }}>
      {detail.loading && !current && <p role="status">در حال دریافت گفتگو…</p>}
      {detail.error && <><p role="alert">دریافت گفتگو ناموفق بود.</p><Button onClick={detail.refetch}>تلاش دوباره</Button></>}
      {current && <>
        <section className="admin-ticket-meta" aria-label="اطلاعات تیکت">
          <p>مشتری <Link to={`/admin/users/${current.ownerId}`}><bdi>{current.ownerEmail || 'مشاهده پروفایل'}</bdi></Link></p>
          <p>{current.serverId ? <Link to={`/admin/servers/${current.serverId}`}>{current.relatedServer?.name ?? 'مشاهده سرور مرتبط'}</Link> : current.relatedServer?.name ?? 'بدون سرور مرتبط'}</p>
          {current.relatedServer && <bdi>{current.relatedServer.id} · {current.relatedServer.ip}</bdi>}
        </section>
        <TicketConversation key={current.id} ticket={current} />
        {current.status !== 'closed' ? <div className="admin-ticket-compose">
          <label htmlFor="admin-ticket-reply">پاسخ پشتیبانی</label>
          <textarea id="admin-ticket-reply" value={reply} dir="auto" maxLength={10000} disabled={busy} onChange={e => setReply(e.target.value)} />
          <div className="admin-ticket-actions">
            <Button disabled={!!detail.error || busy || !reply.trim()} onClick={() => act()}>ثبت پاسخ و اطلاع‌رسانی</Button>
            <Button variant="secondary" disabled={!!detail.error || busy} onClick={() => act(true)}>بستن تیکت</Button>
          </div>
        </div> : <p>تیکت بسته است.</p>}
        {error && <p role="alert">{error}</p>}
      </>}
    </Modal>
    {creating && <CreateTicket close={() => setCreating(false)} onCreated={ticket => {
      setCreating(false); setStatus(''); setPage(1); tickets.refetch(); setReply(''); setError(''); setSelected(ticket)
    }} />}
  </div>
}

function TicketConversation({ ticket }: { ticket: AdminTicketDetail }) {
  const messages = useRef<HTMLDivElement>(null)
  const atEnd = useRef(true)
  const [scrolledUp, setScrolledUp] = useState(false)
  const latest = ticket.replies.at(-1)?.id
  useLayoutEffect(() => {
    const list = messages.current
    if (list && atEnd.current) list.scrollTop = list.scrollHeight
  }, [latest])

  return <div className="admin-ticket-thread">
    <div className="admin-ticket-messages" ref={messages} tabIndex={0} role="region" aria-label="گفت‌وگوی تیکت"
      onScroll={({ currentTarget: list }) => {
        atEnd.current = list.scrollHeight - list.clientHeight - list.scrollTop < 16
        setScrolledUp(!atEnd.current)
      }}>
      {ticket.description && <TicketMessage customer sender={ticket.ownerEmail} date={ticket.createdAt} body={ticket.description} />}
      {ticket.replies.map(message => <TicketMessage key={message.id} customer={message.fromCustomer} sender={message.sender} date={message.createdAt} body={message.body} />)}
    </div>
    {scrolledUp && <button type="button" className="admin-ticket-jump icon-button" aria-label="رفتن به آخرین پیام" onClick={() => {
      const list = messages.current
      if (!list) return
      list.scrollTop = list.scrollHeight
      list.focus({ preventScroll: true })
    }}><ArrowDown size={20} /></button>}
  </div>
}

function TicketMessage({ customer, sender, date, body }: { customer: boolean; sender: string; date: string; body: string }) {
  return <article className={`admin-ticket-message${customer ? ' admin-ticket-message--customer' : ''}`}>
    <header><strong>{customer ? 'پیام مشتری' : 'پیام پشتیبانی'}</strong><bdi>{sender}</bdi><time dateTime={date}>{formatFaDateTime(date)}</time></header>
    <p dir="auto">{body}</p>
  </article>
}

function CreateTicket({ close, onCreated }: { close: () => void; onCreated: (ticket: { id: string; title: string }) => void }) {
  const attempt = useRef<{ key: string; id: string } | null>(null), lock = useRef(false)
  const [email, setEmail] = useState(''), [lookup, setLookup] = useState(''), [title, setTitle] = useState(''), [body, setBody] = useState('')
  const [department, setDepartment] = useState('technical'), [busy, setBusy] = useState(false), [error, setError] = useState('')
  const customers = useApiQuery(() => lookup ? adminApi.users({ page: 1, search: lookup, status: 'active' }) : Promise.resolve(null), [lookup])
  const customer = lookup === email.trim().toLowerCase() && !customers.loading && !customers.error ?
    customers.data?.items.find(item => item.role === 'user' && item.email?.toLowerCase() === lookup) : undefined
  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!customer || !body.trim() || title.trim().length < 3 || lock.current) return
    lock.current = true
    setBusy(true); setError('')
    const input = { userId: customer.id, department, title: title.trim(), body: body.trim() }
    try { onCreated((await adminApi.createTicket({ ...input, requestId: requestKey(attempt, input) })).data) }
    catch (e) { setError(e instanceof Error ? e.message : 'تیکت جدید ثبت نشد.') }
    finally { lock.current = false; setBusy(false) }
  }
  return <Modal open title="تیکت جدید برای مشتری" onClose={() => { if (!busy) close() }}><form onSubmit={submit} className="form-stack">
    <Input label="ایمیل دقیق مشتری" type="email" dir="ltr" required value={email} disabled={busy} onChange={event => setEmail(event.target.value)} />
    <Button type="button" variant="secondary" disabled={busy || !email.trim()} onClick={() => {
      const value = email.trim().toLowerCase()
      if (value === lookup) customers.refetch()
      else setLookup(value)
    }}>یافتن مشتری</Button>
    {lookup && !customers.loading && (customers.error ? <p role="alert">جستجوی مشتری ناموفق بود.</p> : customer ?
      <p role="status">گیرنده <bdi>{customer.email}</bdi></p> : email.trim().toLowerCase() === lookup && <p role="status">حساب فعال با این ایمیل پیدا نشد.</p>)}
    <Input label="موضوع" value={title} minLength={3} maxLength={200} required disabled={busy} onChange={event => setTitle(event.target.value)} />
    <Select label="بخش" value={department} disabled={busy} onChange={event => setDepartment(event.target.value)}>
      <option value="technical">فنی</option><option value="finance">مالی</option><option value="sales">فروش</option>
    </Select>
    <label>متن پیام<textarea value={body} maxLength={10000} required disabled={busy} onChange={event => setBody(event.target.value)} /></label>
    <Button type="submit" disabled={busy || !customer || title.trim().length < 3 || !body.trim()}>ثبت تیکت</Button>
    {error && <p role="alert">{error}</p>}
  </form></Modal>
}
