import { sql } from 'drizzle-orm'
import type { DbClient } from '../../db/index.js'
import { ProviderRetryableError } from '../../lib/errors.js'
import type { CustomerProvider } from '../providers/customer.interface.js'
import { HetznerApiError } from '../providers/hetzner/client.js'

type EvidenceReader = Pick<CustomerProvider, 'inspect' | 'actionHistory' | 'metrics'>
const hour = 3_600_000

function failure(error: unknown) {
  if (error instanceof HetznerApiError) return { unavailable: true, httpStatus: error.httpStatus }
  const details = error instanceof ProviderRetryableError ? error.details as { httpStatus?: number; failure?: string } : undefined
  if (Number.isInteger(details?.httpStatus)) return { unavailable: true, httpStatus: details!.httpStatus }
  const category = details?.failure
  return { unavailable: true, reason: category && ['timeout', 'network', 'dns', 'tls', 'configuration', 'proxy'].includes(category) ? category : 'unverified' }
}

async function evidence(reader: EvidenceReader, id: string, since: Date, end: Date, due: Date) {
  const view = await reader.inspect(id, 8000).then(server => server.providerServerId === id
    ? { state: server.state } : { unavailable: true, reason: 'identity_mismatch' }).catch(failure)
  if ('reason' in view && view.reason === 'identity_mismatch') return { view }
  const actions = await reader.actionHistory(id).then(history => history
    .filter(item => Date.parse(item.startedAt) >= +since && Date.parse(item.startedAt) <= +end &&
      ['reset_password', 'poweron', 'start_server', 'poweroff', 'stop_server', 'shutdown', 'shutdown_server', 'reboot_server', 'reset_server', 'delete_server'].includes(item.command))
    .map(({ command, status, startedAt, finishedAt }) => ({ command, status, startedAt, finishedAt }))).catch(failure)
  const start = new Date(Math.max(+due, +since))
  if (start >= end) return { view, actions }
  const cpu = await reader.metrics(id, start, end, 900).then(({ series }) => {
    const result = Array.from({ length: Math.ceil((+end - +start) / hour) }, () => 'missing')
    for (const [seconds, value] of series.cpu ?? []) {
      if (seconds * 1000 < +start || seconds * 1000 >= +end || value === null || value < 0) continue
      const index = Math.floor((seconds * 1000 - +start) / hour)
      if (value > 0) result[index] = 'positive'
      else if (result[index] === 'missing') result[index] = 'zero'
    }
    return { start, end, hourlySamples: result }
  }).catch(failure)
  return { view, actions, cpu }
}

export async function hourlyReview(db: DbClient, since: Date, provider?: { key: string; reader: EvidenceReader }) {
  const end = new Date()
  if (!Number.isFinite(+since) || since >= end || +end - +since > 24 * 24 * hour) throw new Error('Review requires a start within the past 24 days')
  const rows = await db.transaction(async tx => {
    await tx.execute(sql`set local statement_timeout = '15s'`)
    const result = await tx.execute<{
      key: string; target: string | null; bound: boolean | null; due: string; last_sync: string | null
      server_state: string; subscription_state: string; blocked_at: string | null; reset_state: string | null
      reset_at: string | null; stop_state: string | null; stop_at: string | null; alert: string | null
      paid: number; outstanding: number; mismatches: number; duplicates: number; last_paid: string | null
      orphan_debits: number
    }>(sql`
      with cases as (
        select s.id, s.user_id, left(md5(s.id::text),10) as key, s.current_period_end as due,
          s.status as subscription_state, v.status as server_state, v.last_synced_at as last_sync,
          v.billing_power_blocked_at as blocked_at, v.provider_server_id as target,
          r.status as reset_state, r.created_at as reset_at, r.request_metadata->>'providerServerId'=v.provider_server_id as bound,
          p.status as stop_state, p.completed_at as stop_at, a.value->>'status' as alert
        from subscriptions s join servers v on v.subscription_id=s.id and v.user_id=s.user_id
        left join settings a on a.key='billing.renewal-alert.'||s.id::text||'.hourly_shutdown_unconfirmed'
        left join lateral (
          select o.* from provider_operations o where o.reference_type='server' and o.reference_id=v.id
          and o.kind='server_management' and o.provider=v.provider and o.action='reset_password'
          and (o.completed_at is null or (o.completed_at >= ${since} and (o.response_metadata->'recoveryEvidence' is not null
            or exists (select 1 from subscription_events e where e.subscription_id=s.id and e.event='external_deletion_confirmed'
              and e.metadata->>'resetOperationId'=o.id::text))))
          order by (o.completed_at is null) desc, o.created_at desc limit 1
        ) r on true
        left join lateral (
          select status,completed_at from provider_operations where reference_type='server' and reference_id=v.id
            and provider=v.provider and action='power_off' and request_metadata->>'reason'='low_balance'
            and created_at >= ${since} order by created_at desc limit 1
        ) p on true
        where s.billing_interval='HOURLY' and v.provider='hetzner'
          and ((r.id is not null and (r.completed_at is not null or v.billing_power_blocked or s.current_period_end<=${end}))
            or (a.key is not null and (a.updated_at>=${since} or a.value->>'status'<>'resolved'))
            or (v.status='active' and (v.billing_power_blocked or s.current_period_end<=${end})
              and exists (select 1 from provider_operations o where o.reference_type='server' and o.reference_id=v.id
                and o.kind in ('server_management','server_action') and o.completed_at is null
                and o.status in ('pending','unknown','running','needs_reconciliation'))))
      )
      select c.key,c.target,c.bound,c.due,c.last_sync,c.server_state,c.subscription_state,c.blocked_at,
        c.reset_state,c.reset_at,c.stop_state,c.stop_at,c.alert,bills.*,
        (select count(*)::int from wallet_transactions w where w.user_id=c.user_id and w.reference_id=c.id
          and w.type='renewal' and w.created_at>=${since} and not exists (select 1 from invoices i
            where i.subscription_id=c.id and i.user_id=c.user_id and w.idempotency_key='renewal:'||i.id::text)) as orphan_debits
      from cases c cross join lateral (
        select count(*) filter(where i.status='paid')::int paid,
          count(*) filter(where i.status in ('draft','open','overdue'))::int outstanding,
          max(i.paid_at) filter(where i.status='paid') last_paid,
          (count(*) filter(where i.status='paid')-count(distinct i.due_at) filter(where i.status='paid'))::int duplicates,
          count(*) filter(where (i.status='paid' and (d.amount is distinct from i.total_rial or d.renewals<>1))
            or (i.status<>'paid' and d.amount is not null))::int mismatches
        from invoices i cross join lateral (
          select -sum(w.amount_rial) amount, count(*) filter(where w.type='renewal') renewals
          from wallet_transactions w where w.user_id=c.user_id and
            ((w.type='renewal' and w.reference_id=c.id and w.idempotency_key='renewal:'||i.id::text)
             or (w.type='traffic_overage' and w.reference_id=i.id))
        ) d where i.subscription_id=c.id and i.user_id=c.user_id and (i.created_at>=${since} or i.due_at>=${since})
      ) bills order by c.due,c.key
    `)
    // Raw Drizzle queries return timestamptz as PostgreSQL strings.
    const date = (value: string | null) => value === null ? null : new Date(value)
    return result.rows.map(row => ({
      ...row, due: new Date(row.due), last_sync: date(row.last_sync), blocked_at: date(row.blocked_at),
      reset_at: date(row.reset_at), stop_at: date(row.stop_at), last_paid: date(row.last_paid),
    }))
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' })
  const reports = rows.map(({ target, bound, ...row }) => ({ ...row, providerBound: !!target && bound === true }))
  if (!provider) return { since, end, reports }
  const selected = rows.filter(row => row.key === provider.key)
  const row = selected[0]
  if (selected.length !== 1 || !row?.bound || !row.target || !/^[a-z0-9][a-z0-9_-]{0,62}:[1-9]\d*$/.test(row.target)) {
    throw new Error('No unique, verified original project for this incident')
  }
  return { since, end, reports, key: row.key, evidence: await evidence(provider.reader, row.target, since, end, row.due) }
}
