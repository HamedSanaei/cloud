import { createHash } from 'node:crypto'
import { and, eq, like, lte, notInArray } from 'drizzle-orm'
import { getConfig } from '../../config.js'
import type { DbClient, DbOrTx } from '../../db/index.js'
import { billingNotificationEmails } from '../../db/schema.js'
import { internalEmail } from '../auth/email-address.js'
import { sendNotificationEmail } from '../outbound/smtp.js'

const hash = (value: string) => createHash('sha256').update(value).digest('hex')

export async function enqueueBillingEmail(db: DbOrTx, userId: string, eventKey: string, subject: string, body: string) {
  const user = await db.query.users.findFirst({ where: (t, { eq }) => eq(t.id, userId),
    columns: { email: true, emailVerifiedAt: true, status: true } })
  if (!user?.emailVerifiedAt || user.status !== 'active' || internalEmail(user.email)) return
  const queue = billingNotificationEmails
  const recipientHash = hash(user.email)
  await db.insert(queue).values({ userId, eventKey, recipientHash, subject, body })
    .onConflictDoUpdate({
      target: queue.eventKey,
      set: { status: 'pending', subject, body, updatedAt: new Date() },
      setWhere: and(eq(queue.status, 'superseded'), eq(queue.userId, userId), eq(queue.recipientHash, recipientHash)),
    })
}

export async function supersedeBalanceWarnings(db: DbOrTx, userId: string, currentWarnings: string[]) {
  const queue = billingNotificationEmails
  await db.update(queue).set({ status: 'superseded', updatedAt: new Date() }).where(and(
    eq(queue.userId, userId), eq(queue.status, 'pending'), like(queue.eventKey, 'low-balance:%'),
    currentWarnings.length ? notInArray(queue.eventKey, currentWarnings) : undefined,
  ))
}

export async function dispatchBillingEmails(db: DbClient, send = sendNotificationEmail) {
  const queue = billingNotificationEmails
  const walletUrl = new URL('/wallet', getConfig().FRONTEND_URL)
  await db.update(queue).set({ status: 'unknown', updatedAt: new Date() })
    .where(and(eq(queue.status, 'sending'), lte(queue.updatedAt, new Date(Date.now() - 300_000))))

  for (let index = 0; index < 10; index++) {
    const claim = await db.transaction(async tx => {
      const [row] = await tx.select().from(queue).where(and(eq(queue.status, 'pending'), lte(queue.nextAttemptAt, new Date())))
        .orderBy(queue.nextAttemptAt, queue.eventKey).for('update', { skipLocked: true }).limit(1)
      if (!row) return
      await tx.update(queue).set({ status: 'sending', attempts: row.attempts + 1, updatedAt: new Date() })
        .where(eq(queue.eventKey, row.eventKey))
      return row
    })
    if (!claim) return

    const user = await db.query.users.findFirst({ where: (t, { eq }) => eq(t.id, claim.userId),
      columns: { email: true, emailVerifiedAt: true, status: true } })
    const status = user?.status === 'active' && user.emailVerifiedAt && hash(user.email) === claim.recipientHash
      ? await send({
        to: user.email, subject: claim.subject, text: `${claim.body}\n\nشارژ کیف پول در پنل\n${walletUrl.href}`,
        messageId: `<billing-${hash(claim.eventKey)}@${walletUrl.hostname}>`,
      })
      : 'skipped_recipient'
    const retry = status === 'retry' && claim.attempts < 3
    await db.update(queue).set({
      status: retry ? 'pending' : status === 'retry' ? 'rejected' : status, updatedAt: new Date(),
      ...(retry ? { nextAttemptAt: new Date(Date.now() + 60_000 * 2 ** claim.attempts) } : {}),
    }).where(and(eq(queue.eventKey, claim.eventKey), eq(queue.status, 'sending')))
  }
}
