import { useId, useState } from 'react'
import { Card } from '../ui/Card'
import { displayTimeZone, formatFaDateTime, formatFaNumber } from '../../lib/format'
import type { ServerMetrics } from '../../lib/serverManagement'

const colors = ['var(--brand-500)', 'var(--success)', 'var(--danger-ink)', 'var(--ink)']
const dashes = ['', '8 4', '2 3', '10 3 2 3']
function seriesLabel(name: string) {
  if (name === 'cpu') return 'مصرف پردازنده'
  const network = name.match(/^network\.(.+)\.(?:bandwidth|pps)\.(in|out)$/)
  if (network) return `${network[2] === 'in' ? 'ورودی' : 'خروجی'} شبکه — رابط ${network[1]}`
  const disk = name.match(/^disk\.(.+)\.(?:bandwidth|iops)\.(read|write)$/)
  return disk ? `${disk[2] === 'read' ? 'خواندن' : 'نوشتن'} دیسک — ${disk[1]}` : name
}

export function MetricChart({ title, unit, series, metrics, timezone }: {
  title: string; unit: string; series: ServerMetrics['series']; metrics?: Pick<ServerMetrics, 'start' | 'end' | 'step'> | null; timezone?: string
}) {
  const descriptionId = useId(), zone = displayTimeZone(timezone)
  const [detail, setDetail] = useState(true)
  const [hidden, setHidden] = useState<string[]>([])
  const [hover, setHover] = useState<number | null>(null)
  const entries = Object.entries(series).map(([name, values], index) => ({ name, label: seriesLabel(name), color: colors[index % colors.length], dash: dashes[index % dashes.length],
    values: values.filter(([time]) => Number.isFinite(time) && Number.isFinite(new Date(time * 1000).getTime()))
      .map(([time, value]) => [time, value !== null && Number.isFinite(value) ? value : null] as [number, number | null]).sort((a, b) => a[0] - b[0]),
  }))
  const visible = entries.filter(entry => !hidden.includes(entry.name))
  const points = entries.flatMap(entry => entry.values), valid = visible.flatMap(entry => entry.values).filter((point): point is [number, number] => point[1] !== null)
  const timestamps = points.map(point => point[0]), values = valid.map(point => point[1])
  const bySeries = entries.map(entry => new Map(entry.values))
  const sampleTimes = [...new Set(timestamps)].sort((a, b) => a - b)
  const start = Date.parse(metrics?.start ?? '') / 1000, end = Date.parse(metrics?.end ?? '') / 1000
  const x0 = Number.isFinite(start) ? start : Math.min(...timestamps), x1 = Number.isFinite(end) ? end : Math.max(...timestamps)
  const minimum = Math.min(...values), maximum = Math.max(...values)
  const cpu = unit === '%'
  const zoom = cpu && detail && valid.length > 0
  const padding = Math.max((maximum - minimum) * 0.12, 0.001)
  const low = zoom ? Math.min(minimum, Math.max(0, minimum - padding)) : Math.min(0, ...values)
  const high = zoom ? Math.max(maximum, Math.min(100, maximum + padding)) : Math.max(cpu ? 100 : 1, ...values)
  const stepBase = (high - low) / 3
  const magnitude = 10 ** Math.floor(Math.log10(stepBase || 1))
  const step = ([1, 2, 2.5, 5, 10].find(value => value * magnitude >= stepBase) ?? 10) * magnitude
  const y0 = Math.floor(low / step) * step, y1 = Math.ceil(high / step) * step
  const ticks = Array.from({ length: Math.round((y1 - y0) / step) + 1 }, (_, index) => y0 + index * step)
  const byteUnit = unit === 'bytes/s'
  const scale = byteUnit ? high >= 1e9 ? [1e9, 'گیگابایت/ث'] as const
    : high >= 1e6 ? [1e6, 'مگابایت/ث'] as const
      : high >= 1e3 ? [1e3, 'کیلوبایت/ث'] as const : [1, 'بایت/ث'] as const : null
  const unitLabel = unit === '%' ? 'درصد' : unit === 'packets/s' ? 'بسته/ثانیه' : unit === 'operations/s' ? 'عملیات/ثانیه' : 'بایت/ثانیه'
  const x = (time: number) => 96 + (time - x0) / (x1 - x0 || 1) * 478
  const y = (value: number) => 176 - (value - y0) / (y1 - y0 || 1) * 154
  const axisValue = new Intl.NumberFormat('fa-IR', { maximumFractionDigits: Math.max(0, Math.min(12, 1 - Math.floor(Math.log10(step / (scale?.[0] ?? 1))))) })
  const exactValue = new Intl.NumberFormat('fa-IR', { maximumFractionDigits: 20 })
  const clock = new Intl.DateTimeFormat('fa-IR', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  const date = (time: number) => formatFaDateTime(new Date(time * 1000).toISOString(), zone)
  const zoneLabel = zone === 'Asia/Tehran' ? 'به وقت ایران (Asia/Tehran)' : `به وقت ${zone}`
  return <Card className="server-chart"><header className="server-chart-header"><h3>{title}</h3>
    <p className="server-chart-context" id={descriptionId}>واحد محور: <bdi>{scale?.[1] ?? unitLabel}</bdi></p>
    <div>{cpu && <label className="server-chart-scale"><input type="checkbox" checked={detail} onChange={event => setDetail(event.target.checked)} />نمای جزئی پردازنده</label>}</div>
    </header>
    {valid.length === 0 ? <p>{visible.length ? 'دادهٔ ثبت‌شده در دسترس نیست.' : 'برای نمایش نمودار یک سری را انتخاب کنید.'}</p> : <>
      <div className="server-chart-plot" onPointerLeave={() => setHover(null)} role="region" aria-label={`ناحیهٔ نمودار ${title}`} tabIndex={0}><svg role="img" aria-label={`نمودار ${title}، ${formatFaNumber(valid.length)} نمونه واقعی، ${zoneLabel}؛ مقادیر دقیق در جدول نمونه‌ها`} aria-describedby={descriptionId} viewBox="0 0 600 230" style={{ direction: 'ltr' }} onPointerMove={event => {
        const bounds = event.currentTarget.getBoundingClientRect()
        const ratio = ((event.clientX - bounds.left) / bounds.width * 600 - 96) / 478
        if (ratio < 0 || ratio > 1) { setHover(null); return }
        const target = x0 + ratio * (x1 - x0)
        setHover(sampleTimes.reduce((best, time) => Math.abs(time - target) < Math.abs(best - target) ? time : best))
      }}>
        {ticks.map((value, i) => <g key={i}><line className="server-chart-gridline" x1="96" x2="574" y1={y(value)} y2={y(value)} /><text className="server-chart-axis" x="86" y={y(value) + 4} textAnchor="end">{axisValue.format(value / (scale?.[0] ?? 1))}</text></g>)}
        {(x0 === x1 ? [x0] : [x0, (x0 + x1) / 2, x1]).map((time, i) => <text className="server-chart-axis" key={i} x={x(time)} y="202" textAnchor={i === 0 ? 'start' : i === 2 ? 'end' : 'middle'}>{clock.format(time * 1000)}</text>)}
        {visible.map(entry => {
          const paths: string[] = []; let current = '', previous: number | null = null
          entry.values.forEach(([time, value]) => {
            const gap = previous !== null && !!metrics?.step && time - previous > metrics.step * 1.5
            if (value === null || gap) { if (current) paths.push(current); current = '' }
            if (value !== null) current += `${current ? 'L' : 'M'}${x(time)},${y(value)} `
            previous = time
          })
          if (current) paths.push(current)
          return <g key={entry.name} data-series={entry.name} stroke={entry.color} strokeDasharray={entry.dash} fill="none">
            {paths.map((path, i) => <path key={i} d={path} strokeWidth="2" />)}
            {entry.values.filter((point): point is [number, number] => point[1] !== null).map(([time, value], i) => <circle key={i} cx={x(time)} cy={y(value)} r="2" />)}
          </g>
        })}
        {hover != null && <line x1={x(hover)} x2={x(hover)} y1="22" y2="176" stroke="var(--ink)" strokeDasharray="4 4" />}
      </svg>{hover != null && <div className="server-chart-tooltip" role="tooltip" dir="rtl">
        <time>{formatFaDateTime(new Date(hover * 1000).toISOString(), 'Asia/Tehran', false)} · به وقت ایران</time>
        {visible.map(entry => {
          const value = entry.values.find(([time]) => time === hover)?.[1]
          return <div key={entry.name}>{entry.label} · {value == null ? 'داده موجود نیست' : <bdi>{exactValue.format(value)} {unitLabel}</bdi>}</div>
        })}
      </div>}</div>
    </>}
    <ul className="server-chart-legend" aria-label={`راهنمای سری‌های ${title}`}>{entries.map(entry => {
      const samples = entry.values.flatMap(([, value]) => value === null ? [] : [value])
      const shown = !hidden.includes(entry.name)
      return <li key={entry.name}><button type="button" aria-pressed={shown} onClick={() => {
        setHover(null)
        setHidden(current => shown ? [...current, entry.name] : current.filter(name => name !== entry.name))
      }}>
        <svg aria-hidden="true" viewBox="0 0 32 12"><line x1="0" x2="32" y1="6" y2="6" stroke={entry.color} strokeWidth="3" strokeDasharray={entry.dash} /></svg>
        {entry.label}
      </button>{samples.length > 0 && shown && <small>کمینه {exactValue.format(Math.min(...samples))} · بیشینه {exactValue.format(Math.max(...samples))} {unitLabel}</small>}</li>
    })}</ul>
    {points.length > 0 && <details className="server-chart-samples"><summary>جدول زمان و مقدار نمونه‌ها ({formatFaNumber(sampleTimes.length)})</summary>
      <div className="table-scroll" role="region" aria-label={`جدول نمونه‌های ${title}`} tabIndex={0}><table className="server-chart-table"><caption>{title} — {zoneLabel}</caption>
        <thead><tr><th scope="col">زمان نمونه</th>{entries.map(entry => <th scope="col" key={entry.name}>{entry.label} ({unitLabel})<small><bdi dir="ltr">{entry.name}</bdi></small></th>)}</tr></thead>
        <tbody>{sampleTimes.map(time => <tr key={time}>
          <th scope="row"><time dateTime={new Date(time * 1000).toISOString()}>{date(time)}</time></th>
          {entries.map((entry, index) => {
            const value = bySeries[index]?.get(time)
            return <td key={entry.name}>{value == null ? 'داده موجود نیست' : exactValue.format(value)}</td>
          })}
        </tr>)}</tbody>
      </table></div></details>}
  </Card>
}
