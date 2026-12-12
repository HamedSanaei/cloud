import { useState } from 'react'
import { useApiQuery } from '../../hooks/useApiQuery'
import { getServerIsos, type ManagementAction, type ServerDetail } from '../../lib/serverManagement'
import { Button } from '../ui/Button'
import { Select } from '../ui/FormControls'

interface Props {
  server: ServerDetail
  disabled: boolean
  ask: (action: ManagementAction, input?: Record<string, unknown>) => void
}

export function ServerIso({ server, disabled, ask }: Props) {
  const [open, setOpen] = useState(false)
  const attached = server.facts?.isoId
  return <section>
    <h3>دیسک مجازی (ISO)</h3>
    {attached ? <>
      <p>شناسهٔ ISO متصل <bdi>{attached}</bdi></p>
      <Button variant="secondary" disabled={disabled} onClick={() => ask('detach_iso')}>قطع ISO متصل</Button>
    </> : !server.capabilities.iso ? <p>اتصال ISO در وضعیت فعلی سرور در دسترس نیست.</p>
      : open ? <IsoOptions server={server} disabled={disabled} ask={ask} />
        : <Button variant="secondary" disabled={disabled} onClick={() => setOpen(true)}>نمایش ISOهای سازگار</Button>}
  </section>
}

function IsoOptions({ server, disabled, ask }: Props) {
  const options = useApiQuery(() => getServerIsos(server.id), [server.id])
  const [id, setId] = useState('')
  if (options.loading) return <p role="status">در حال دریافت فهرست ISO…</p>
  if (options.error || !options.data?.length) return <>
    <p role="status">{options.error ? 'دریافت فهرست ISO ناموفق بود.' : 'ISO عمومی سازگاری برای این سرور پیدا نشد.'}</p>
    <Button variant="secondary" disabled={disabled} onClick={options.refetch}>دریافت دوبارهٔ فهرست ISO</Button>
  </>
  const selected = options.data.find(item => item.id === id)
  return <div className="server-rebuild-form">
    <Select label="ISO عمومی سازگار" value={selected?.id ?? ''} disabled={disabled} onChange={event => setId(event.target.value)}>
      <option value="">انتخاب ISO</option>
      {options.data.map(item => <option key={item.id} value={item.id} dir="ltr">{item.name} (#{item.id})</option>)}
    </Select>
    <p>اتصال ISO سرور را راه‌اندازی مجدد نمی‌کند. محاسبهٔ هزینهٔ سرور طبق اشتراک ادامه دارد.</p>
    <div className="server-inline-actions">
      <Button disabled={disabled || !selected} onClick={() => selected && ask('attach_iso', { iso: selected.id, imageLabel: selected.name })}>اتصال ISO</Button>
      <Button variant="secondary" disabled={disabled} onClick={() => { setId(''); options.refetch() }}>به‌روزرسانی فهرست</Button>
    </div>
  </div>
}
