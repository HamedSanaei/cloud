import { createHash } from 'node:crypto'
import { and, eq, lte } from 'drizzle-orm'
import { getConfig } from '../../config.js'
import type { DbClient, DbOrTx } from '../../db/index.js'
import { ticketReplies, ticketReplyEmails, tickets, users } from '../../db/schema.js'
import { internalEmail } from '../auth/email-address.js'
import { openSmtp } from '../outbound/client.js'
import { brandedSmtpFrom, smtpTransport } from '../outbound/smtp.js'

const hash = (email: string) => createHash('sha256').update(email).digest('hex')

export async function enqueueTicketReplyEmail(db: DbOrTx, replyId: string, userId: string) {
  const user = await db.query.users.findFirst({ where: t => eq(t.id, userId),
    columns: { status: true, email: true, emailVerifiedAt: true } })
  if (!user?.emailVerifiedAt || user.status !== 'active' || internalEmail(user.email)) return
  await db.insert(ticketReplyEmails).values({ replyId, recipientHash: hash(user.email) }).onConflictDoNothing()
}

type Delivery = 'accepted' | 'retry' | 'unknown' | 'rejected' | 'blocked_configuration' | 'skipped_recipient'

async function sendTicketReplyEmail(to: string, ticketId: string, replyId: string): Promise<Delivery> {
  const config = getConfig()
  if (config.AUTH_DELIVERY_MODE !== 'live' || !config.SMTP_HOST) return 'blocked_configuration'
  let socket: Awaited<ReturnType<typeof openSmtp>>['socket']
  try { socket = (await openSmtp(config.SMTP_HOST, config.SMTP_PORT, config.SMTP_SECURE)).socket }
  catch { return 'retry' }
  const link = new URL('/tickets', config.FRONTEND_URL)
  link.searchParams.set('ticket', ticketId)
  try {
    const response = await smtpTransport(config, socket).sendMail({
      from: brandedSmtpFrom(config.SMTP_FROM), to, subject: 'پاسخ جدید پشتیبانی پارس سرور',
      text: `پشتیبانی پارس سرور به تیکت شما پاسخ داد. پاسخ را در پنل بخوانید:\n${link}`,
      messageId: `<ticket-reply-${replyId}@${link.hostname}>`,
    })
    return response.accepted.length ? 'accepted' : 'rejected'
  } catch (error) {
    const { responseCode = 0, command = '' } = error as { responseCode?: number; command?: string }
    if (responseCode >= 400 && responseCode < 500) return 'retry'
    if (responseCode >= 500) return 'rejected'
    // A dropped DATA acknowledgement could mean SMTP already accepted the email.
    return /^(CONN|EHLO|HELO|STARTTLS|AUTH|MAIL FROM|RCPT TO)(?: |$)/.test(command) ? 'retry' : 'unknown'
  } finally { socket?.destroy() }
}

export async function dispatchTicketReplyEmails(db: DbClient, send = sendTicketReplyEmail) {
  const queue = ticketReplyEmails
  await db.update(queue).set({ status: 'unknown', updatedAt: new Date() })
    .where(and(eq(queue.status, 'sending'), lte(queue.updatedAt, new Date(Date.now() - 300_000))))
  for (let index = 0; index < 5; index++) {
    const claim = await db.transaction(async tx => {
      const [row] = await tx.select().from(queue).where(and(eq(queue.status, 'pending'), lte(queue.nextAttemptAt, new Date())))
        .orderBy(queue.nextAttemptAt).for('update', { skipLocked: true }).limit(1)
      if (!row) return null
      await tx.update(queue).set({ status: 'sending', attempts: row.attempts + 1, updatedAt: new Date() }).where(eq(queue.replyId, row.replyId))
      return row
    })
    if (!claim) return
    const [recipient] = await db.select({ email: users.email, verified: users.emailVerifiedAt, status: users.status, ticketId: tickets.id })
      .from(ticketReplies).innerJoin(tickets, eq(tickets.id, ticketReplies.ticketId)).innerJoin(users, eq(users.id, tickets.userId))
      .where(eq(ticketReplies.id, claim.replyId))
    const result = recipient?.status === 'active' && recipient.verified && hash(recipient.email) === claim.recipientHash
      ? await send(recipient.email, recipient.ticketId, claim.replyId) : 'skipped_recipient'
    const retry = result === 'retry' && claim.attempts < 3
    await db.update(queue).set({ status: retry ? 'pending' : result === 'retry' ? 'rejected' : result, updatedAt: new Date(),
      ...(retry ? { nextAttemptAt: new Date(Date.now() + 60_000 * 2 ** claim.attempts) } : {}),
    }).where(and(eq(queue.replyId, claim.replyId), eq(queue.status, 'sending')))
  }
}
