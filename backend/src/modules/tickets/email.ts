import { createHash } from 'node:crypto'
import { and, eq, lte } from 'drizzle-orm'
import { getConfig } from '../../config.js'
import type { DbClient, DbOrTx } from '../../db/index.js'
import { ticketReplies, ticketReplyEmails, tickets, users } from '../../db/schema.js'
import { internalEmail } from '../auth/email-address.js'
import { sendNotificationEmail } from '../outbound/smtp.js'

const hash = (email: string) => createHash('sha256').update(email).digest('hex')

export async function enqueueTicketReplyEmail(db: DbOrTx, replyId: string, userId: string) {
  const user = await db.query.users.findFirst({ where: t => eq(t.id, userId),
    columns: { status: true, email: true, emailVerifiedAt: true } })
  if (!user?.emailVerifiedAt || user.status !== 'active' || internalEmail(user.email)) return
  await db.insert(ticketReplyEmails).values({ replyId, recipientHash: hash(user.email) }).onConflictDoNothing()
}

export function ticketReplyMessage(frontendUrl: string, ticketId: string, replyId: string) {
  const link = new URL('/tickets', frontendUrl)
  link.searchParams.set('ticket', ticketId)
  const href = link.href.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  const title = 'پاسخ جدید پشتیبانی'
  const body = 'پشتیبانی پارس‌سرور به تیکت شما پاسخ داد.'
  return {
    subject: `${title} پارس‌سرور`,
    text: `${body}\n\nمشاهدهٔ پاسخ در پنل\n${link.href}`,
    html: `<table role="presentation" dir="rtl" lang="fa" width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5fb;font-family:Tahoma,Arial,sans-serif;color:#172842">
      <tr><td align="center" style="padding:24px 12px">
        <table role="presentation" dir="rtl" width="100%" cellpadding="0" cellspacing="0" style="max-width:440px;background:#fff;border:1px solid #d9e3f0;border-radius:16px">
          <tr><td align="right" style="padding:24px 18px;line-height:1.8">
            <p style="margin:0;color:#1751a0;font-size:15px;font-weight:bold">پارس‌سرور</p>
            <h1 style="margin:8px 0 4px;font-size:21px">${title}</h1>
            <p style="margin:0;font-size:15px">${body}</p>
            <p style="margin:20px 0 12px"><a href="${href}" style="display:inline-block;background:#1f5bd0;color:#fff;text-decoration:none;font-size:15px;font-weight:bold;padding:10px 16px;border-radius:8px">مشاهدهٔ پاسخ در پنل</a></p>
            <p style="margin:0"><a href="${href}" style="color:#1751a0;font-size:14px;text-decoration:underline">باز کردن تیکت</a></p>
          </td></tr>
        </table>
      </td></tr>
    </table>`,
    messageId: `<ticket-reply-${replyId}@${link.hostname}>`,
  }
}

async function sendTicketReplyEmail(to: string, ticketId: string, replyId: string) {
  return sendNotificationEmail({ to, ...ticketReplyMessage(getConfig().FRONTEND_URL, ticketId, replyId) })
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
