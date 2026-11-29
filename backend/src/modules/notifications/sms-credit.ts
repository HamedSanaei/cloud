import { and, eq, lte, sql } from 'drizzle-orm'
import { getConfig } from '../../config.js'
import type { DbClient, DbOrTx } from '../../db/index.js'
import { settings, smsCreditEmails } from '../../db/schema.js'
import { createLogger } from '../../logger.js'
import { sendNotificationEmail } from '../outbound/smtp.js'
import { readParsGreenCreditRial, setParsGreenCreditSignal, type SmsCreditService } from './parsgreen-credit-provider.js'
import { JOB_NAMES, type CloudQueues } from '../../jobs/queue.js'
import { writeWithAvailableGate } from '../system/writer-gate.js'

const log = createLogger('parsgreen-credit')
const creditStateKey = 'notifications.parsgreen.credit'
export const smsCreditThresholdRial = 100_000
export const smsCreditRecipients = ['amirhosseinsan78@gmail.com', 'hamedsan76@gmail.com'] as const
type Severity = 'low' | 'urgent'
type CreditState = {
  severity: Severity | null
  checkedAt: number
  failureAt: number
  alertAt: number
  balanceRial: number | null
}
const emptyState: CreditState = { severity: null, checkedAt: 0, failureAt: 0, alertAt: 0, balanceRial: null }

async function lockCredit(tx: DbOrTx) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${creditStateKey}))`)
  const row = await tx.query.settings.findFirst({ where: t => eq(t.key, creditStateKey) })
  return row ? row.value as CreditState : { ...emptyState }
}

async function saveCredit(tx: DbOrTx, state: CreditState) {
  await tx.insert(settings).values({ key: creditStateKey, value: state }).onConflictDoUpdate({
    target: settings.key, set: { value: state, updatedAt: new Date() },
  })
}

type CreditObservation =
  | { type: 'balance'; rial: number; startedAt: number }
  | { type: 'rejected'; service: SmsCreditService }

export async function observeSmsCredit(db: DbClient, observation: CreditObservation, now = Date.now()) {
  const reminder = getConfig().PARSGREEN_CREDIT_REMINDER_SECONDS * 1000
  return (await writeWithAvailableGate(db, async tx => {
    const state = await lockCredit(tx)
    if (observation.type === 'balance') {
      if (!Number.isSafeInteger(observation.rial) || observation.rial < 0 ||
        observation.startedAt < state.checkedAt || observation.startedAt <= state.failureAt) return false
      state.balanceRial = observation.rial
      if (observation.rial >= smsCreditThresholdRial) {
        await saveCredit(tx, { ...state, severity: null, alertAt: 0 })
        return false
      }
    } else {
      state.failureAt = Math.max(state.failureAt, now)
      // A newer rejection cannot be explained by an old healthy balance.
      state.balanceRial = null
    }

    const severity: Severity = state.severity === 'urgent' || observation.type === 'rejected' || state.balanceRial === 0 ? 'urgent' : 'low'
    const notify = severity !== state.severity || (reminder > 0 && now - state.alertAt >= reminder)
    const service = observation.type === 'rejected' ? observation.service : 'monitor'
    if (notify) await tx.insert(smsCreditEmails).values(smsCreditRecipients.map(recipient => ({
      recipient, severity, service, balanceRial: state.balanceRial, createdAt: new Date(now), nextAttemptAt: new Date(now),
    })))
    await saveCredit(tx, { ...state, severity, alertAt: notify ? now : state.alertAt })
    return notify
  })) ?? false
}

export async function monitorSmsCredit(db: DbClient, read = readParsGreenCreditRial, now = Date.now()) {
  const config = getConfig()
  if (config.AUTH_DELIVERY_MODE !== 'live' || !config.PARSGREEN_SIGNATURE) return
  const reserved = await db.transaction(async tx => {
    const state = await lockCredit(tx)
    if (now - state.checkedAt < config.PARSGREEN_CREDIT_CHECK_SECONDS * 1000) return false
    await saveCredit(tx, { ...state, checkedAt: now })
    return true
  })
  if (!reserved) return
  let rial: number
  try { rial = await read() }
  catch {
    log.warn({ event: 'sms_credit_check_unavailable' }, 'could not read ParsGreen balance')
    return
  }
  await observeSmsCredit(db, { type: 'balance', rial, startedAt: now })
}

export function installSmsCreditAlerts(db: DbClient, queues: CloudQueues) {
  setParsGreenCreditSignal(service => {
    void observeSmsCredit(db, { type: 'rejected', service }).then(async queued => {
      if (queued) await queues.queue(JOB_NAMES.SERVER_SYNC).add('sms-credit-delivery', { smsCreditDelivery: true }, {
        removeOnComplete: true, removeOnFail: 50,
      })
    }).catch(() => log.warn({ event: 'sms_credit_signal_failed', service }, 'could not queue immediate ParsGreen alert'))
  })
}

const serviceLabels: Record<string, string> = { otp: 'ورود و تأیید پیامکی', notifications: 'اعلان‌های پیامکی', monitor: 'ورود، تأیید و اعلان‌های پیامکی' }
function creditEmail(row: typeof smsCreditEmails.$inferSelect) {
  const urgent = row.severity === 'urgent'
  const time = new Intl.DateTimeFormat('fa-IR', { timeZone: 'Asia/Tehran', dateStyle: 'full', timeStyle: 'medium' }).format(row.createdAt)
  const balance = row.balanceRial === null ? 'نامشخص' : `${new Intl.NumberFormat('fa-IR').format(row.balanceRial / 10)} تومان`
  return {
    to: row.recipient,
    messageId: `<parsgreen-credit-${row.id}@${new URL(getConfig().FRONTEND_URL).hostname}>`,
    subject: urgent ? 'هشدار فوری پارس سرور | اعتبار پیامک به پایان رسیده یا کافی نیست' : 'هشدار پارس سرور | ماندهٔ پیامک کمتر از ۱۰٬۰۰۰ تومان است',
    text: [
      'ارائه‌دهنده: پارس‌گرین',
      `نوع هشدار: ${urgent ? 'کمبود فوری اعتبار' : 'مانده زیر آستانه'}`,
      `اعتبار: ${balance}`,
      'آستانه: ۱۰٬۰۰۰ تومان',
      `زمان: ${time} به وقت تهران`,
      `سرویس: ${serviceLabels[row.service]}`,
      'لطفاً در پنل پارس‌گرین اعتبار پیامک را افزایش دهید و گزارش صف ارسال را بررسی کنید.',
    ].join('\n'),
  }
}

export async function dispatchSmsCreditEmails(db: DbClient, send = sendNotificationEmail, now = Date.now()) {
  const queue = smsCreditEmails
  await db.update(queue).set({ status: 'unknown', updatedAt: new Date(now) })
    .where(and(eq(queue.status, 'sending'), lte(queue.updatedAt, new Date(now - 300_000))))
  for (let i = 0; i < 6; i++) {
    const claim = await db.transaction(async tx => {
      const [row] = await tx.select().from(queue).where(and(eq(queue.status, 'pending'), lte(queue.nextAttemptAt, new Date(now))))
        .orderBy(queue.nextAttemptAt, queue.id).for('update', { skipLocked: true }).limit(1)
      if (row) await tx.update(queue).set({ status: 'sending', attempts: row.attempts + 1, updatedAt: new Date(now) }).where(eq(queue.id, row.id))
      return row
    })
    if (!claim) return
    const outcome = await send(creditEmail(claim)).catch(() => 'unknown' as const)
    const retry = outcome === 'retry' && claim.attempts < 3
    const status = retry ? 'pending' : outcome === 'retry' ? 'rejected' : outcome
    await db.update(queue).set({ status, updatedAt: new Date(now),
      ...(retry ? { nextAttemptAt: new Date(now + 60_000 * 2 ** claim.attempts) } : {}),
    }).where(and(eq(queue.id, claim.id), eq(queue.status, 'sending')))
    if (outcome !== 'accepted') log.warn({ event: 'sms_credit_email_failure', id: claim.id, status }, 'ParsGreen credit alert delivery failed')
  }
}
