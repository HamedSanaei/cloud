import { useRef, useState } from 'react'
import { useApiQuery } from '../../hooks/useApiQuery'
import { getServerDetail, submitPrimaryIpv4, type ServerOperation } from '../../lib/serverManagement'
import type { IpAddress } from '../../lib/types'
import { Button, LinkButton } from '../ui/Button'
import { Modal } from '../ui/Modal'
import { LoadingState, QueryError } from '../ui/States'
import { DestructiveConfirmation, PrimaryIpv4Summary, PrimaryIpv4Warning, ServerOperationStatus } from './ServerManagementControls'

export const ipReplacementLabels: Record<string, string> = {
  pending: 'درخواست تعویض ثبت شد', running: 'تعویض در حال انجام است',
  unknown: 'نتیجهٔ تعویض در انتظار تأیید است', needs_reconciliation: 'تعویض نیازمند بررسی است',
  succeeded: 'تعویض IPv4 تأیید شد', failed: 'تعویض IPv4 انجام نشد',
}

export function PrimaryIpv4ListDialog({ row, serverId, onClose, onSubmitted }: {
  row: IpAddress; serverId: string; onClose: () => void; onSubmitted: () => void
}) {
  const detail = useApiQuery(() => getServerDetail(serverId), [serverId, row.primaryReplacement?.status])
  const [submitted, setSubmitted] = useState<ServerOperation>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const key = useRef<{ scope: string; value: string } | null>(null)
  const lock = useRef(false)
  const server = detail.data?.id === serverId ? detail.data : null
  const quote = server?.primaryIpv4
  const latest = server?.operations.find(item => item.action === 'replace_primary_ipv4')
  const operation = submitted ? server?.operations.find(item => item.id === submitted.id) ?? submitted
    : latest && !['confirmed', 'failed'].includes(latest.status) ? latest : null
  const blockingReason = quote?.reason || (!quote?.currentIp ? 'آدرس اصلی قابل تأیید نیست.'
    : quote.currentIp !== row.address ? 'آدرس فعلی تغییر کرده است. فهرست آی‌پی‌ها را تازه کنید.' : null)
  if (server && quote && !operation && !blockingReason && !detail.error) {
    return <DestructiveConfirmation server={server} action="replace_primary_ipv4" busy={busy || detail.loading} error={error} onClose={onClose}
      onConfirm={async () => {
        if (lock.current || detail.loading) return
        const scope = JSON.stringify([quote.currentIp, quote.version, quote.feeRial])
        if (key.current?.scope !== scope) key.current = { scope, value: crypto.randomUUID() }
        lock.current = true
        setBusy(true); setError('')
        try {
          setSubmitted(await submitPrimaryIpv4(serverId, server.name, quote, key.current.value))
          onSubmitted()
          detail.refetch()
        } catch (failure) {
          setError(failure instanceof Error ? failure.message : 'درخواست تعویض ثبت نشد.')
        } finally {
          lock.current = false
          setBusy(false)
        }
      }}><PrimaryIpv4Summary quote={quote} /><PrimaryIpv4Warning /></DestructiveConfirmation>
  }
  return <Modal open trapFocus title="تعویض IPv4 اصلی" onClose={onClose}>
    <div className="form-stack">
      <p>سرور <bdi>{row.server}</bdi></p>
      {detail.error && <QueryError message={detail.error} onRetry={detail.refetch} />}
      {operation ? <>
        <ServerOperationStatus operation={operation} />
        <LinkButton variant="secondary" to={`/servers/${encodeURIComponent(serverId)}?tab=operations`}>پیگیری در عملیات سرور</LinkButton>
      </> : detail.loading ? <LoadingState label="در حال بررسی امکان تعویض…" />
        : !detail.error && <>
          {quote && <PrimaryIpv4Summary quote={quote} />}
          <p role="status">{blockingReason}</p>
          {quote?.needsTopUp && <LinkButton variant="secondary" to="/wallet">افزایش موجودی</LinkButton>}
        </>}
      <Button variant="secondary" onClick={onClose}>بازگشت به فهرست</Button>
    </div>
  </Modal>
}
