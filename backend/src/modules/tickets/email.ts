import { createHash } from 'node:crypto'
import { and, eq, lte } from 'drizzle-orm'
import { getConfig } from '../../config.js'
import type { DbClient, DbOrTx } from '../../db/index.js'
import { ticketReplies, ticketReplyEmails, tickets, users } from '../../db/schema.js'
import { internalEmail } from '../auth/email-address.js'
import { sendNotificationEmail } from '../outbound/smtp.js'

const hash = (email: string) => createHash('sha256').update(email).digest('hex')
// Gmail can remove web fonts. Use local families with Persian glyphs on desktop and mobile.
const replyFont = "font-family:'Vazirmatn','Noto Sans Arabic','Segoe UI','Geeza Pro',Arial,sans-serif"

export async function enqueueTicketReplyEmail(db: DbOrTx, replyId: string, userId: string) {
  const user = await db.query.users.findFirst({ where: t => eq(t.id, userId),
    columns: { status: true, email: true, emailVerifiedAt: true } })
  if (!user?.emailVerifiedAt || user.status !== 'active' || internalEmail(user.email)) return
  await db.insert(ticketReplyEmails).values({ replyId, recipientHash: hash(user.email) }).onConflictDoNothing()
}

// Identical notifications can be collapsed as quoted text in Gmail. Use the
// saved reply time so a retry renders the same subject and card.
const replyTime = new Intl.DateTimeFormat('fa-IR', {
  timeZone: 'Asia/Tehran', calendar: 'persian', dateStyle: 'medium', timeStyle: 'medium', hourCycle: 'h23',
})

export function ticketReplyMessage(frontendUrl: string, ticketId: string, replyId: string, createdAt: Date) {
  const link = new URL('/tickets', frontendUrl)
  link.searchParams.set('ticket', ticketId)
  const href = link.href.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  const title = 'پاسخ جدید پشتیبانی'
  const body = 'پشتیبانی پارس‌سرور به تیکت شما پاسخ داد.'
  const stamp = replyTime.format(createdAt)
  return {
    subject: `${title} پارس‌سرور · ${stamp}`,
    text: `${body}\n${stamp} به وقت تهران\n\nمشاهدهٔ پاسخ در پنل\n${link.href}`,
    html: `<!doctype html>
<html lang="fa" dir="rtl">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
  </head>
  <body style="margin:0;padding:0;background-color:#f1f5fb">
    <table role="presentation" lang="fa" dir="rtl" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f1f5fb" style="width:100%;background-color:#f1f5fb;${replyFont};color:#172842">
      <tr><td align="center" style="padding:24px 12px">
        <table role="presentation" dir="rtl" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#ffffff" style="width:100%;max-width:440px;background-color:#ffffff;border:1px solid #d9e3f0;border-radius:16px">
          <tr><td align="right" dir="rtl" style="padding:24px 22px;text-align:right">
            <p style="margin:0 0 12px;${replyFont};color:#1751a0;font-size:14px;line-height:23px;font-weight:600">پارس‌سرور</p>
            <h1 style="margin:0 0 6px;${replyFont};color:#172842;font-size:21px;line-height:33px;font-weight:600">${title}</h1>
            <p style="margin:0 0 4px;${replyFont};color:#36475e;font-size:16px;line-height:28px;font-weight:400">${body}</p>
            <p style="margin:0 0 18px;${replyFont};color:#52647e;font-size:14px;line-height:24px">${stamp} به وقت تهران</p>
            <table role="presentation" dir="rtl" cellpadding="0" cellspacing="0" border="0">
              <tr><td align="center" bgcolor="#1f5bd0" style="background-color:#1f5bd0;border-radius:8px">
                <a href="${href}" style="display:block;padding:10px 16px;border-radius:8px;background-color:#1f5bd0;${replyFont};color:#ffffff;font-size:15px;line-height:24px;font-weight:600;text-decoration:none">مشاهدهٔ پاسخ در پنل</a>
              </td></tr>
            </table>
            <p style="margin:12px 0 0;"><a href="${href}" style="${replyFont};color:#1751a0;font-size:14px;line-height:24px;font-weight:400;text-decoration:underline">باز کردن تیکت</a></p>
          </td></tr>
        </table>
      </td></tr>
    </table>
  </body>
</html>`,
    messageId: `<ticket-reply-${replyId}@${link.hostname}>`,
  }
}

async function sendTicketReplyEmail(to: string, ticketId: string, replyId: string, createdAt: Date) {
  return sendNotificationEmail({ to, ...ticketReplyMessage(getConfig().FRONTEND_URL, ticketId, replyId, createdAt) })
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
    const [recipient] = await db.select({ email: users.email, verified: users.emailVerifiedAt, status: users.status,
      ticketId: tickets.id, createdAt: ticketReplies.createdAt })
      .from(ticketReplies).innerJoin(tickets, eq(tickets.id, ticketReplies.ticketId)).innerJoin(users, eq(users.id, tickets.userId))
      .where(eq(ticketReplies.id, claim.replyId))
    const result = recipient?.status === 'active' && recipient.verified && hash(recipient.email) === claim.recipientHash
      ? await send(recipient.email, recipient.ticketId, claim.replyId, recipient.createdAt) : 'skipped_recipient'
    const retry = result === 'retry' && claim.attempts < 3
    await db.update(queue).set({ status: retry ? 'pending' : result === 'retry' ? 'rejected' : result, updatedAt: new Date(),
      ...(retry ? { nextAttemptAt: new Date(Date.now() + 60_000 * 2 ** claim.attempts) } : {}),
    }).where(and(eq(queue.replyId, claim.replyId), eq(queue.status, 'sending')))
  }
}
