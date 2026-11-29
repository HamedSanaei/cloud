import { isTrafficByteCount, tariffTime, type IndicativeTrafficTariff } from '../../../backend/src/contracts/home-tariffs'
import { formatToman } from '../../lib/format'

const trafficFormat = new Intl.NumberFormat('fa-IR', { maximumFractionDigits: 2 })
export const formatPanelTrafficTb = (bytes: number | null | undefined) =>
  isTrafficByteCount(bytes) ? `${trafficFormat.format(bytes / 1_000_000_000_000)} ترابایت` : 'اعلام نشده'

export function HetznerTraffic({ includedBytes, overage, className }: {
  includedBytes?: number | null; overage?: IndicativeTrafficTariff | null; className?: string
}) {
  return <div className={className}>
    <div>
      <div>ترافیک ماهانهٔ پلن: {formatPanelTrafficTb(includedBytes ?? overage?.includedBytes)}</div>
      <div>ترافیک مازاد: {overage ? <>{formatToman(overage.perTbRial / 10)} به‌ازای هر ترابایت</> : 'نرخ معتبر در دسترس نیست'}</div>
      <small>هر ترابایت برابر ۱٬۰۰۰٬۰۰۰٬۰۰۰٬۰۰۰ بایت است. هزینهٔ مازاد بر اساس مصرف ثبت‌شده در کیف پول و فاکتور درج می‌شود.{overage && <>
        {' تعرفهٔ کاتالوگ: '}<time dateTime={overage.observedAt}>{tariffTime.format(new Date(overage.observedAt))}</time>.
        {' نرخ ارز: '}<time dateTime={overage.fxAt}>{tariffTime.format(new Date(overage.fxAt))}</time>.
      </>}</small>
    </div>
  </div>
}
