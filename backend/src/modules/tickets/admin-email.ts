import { createHash } from 'node:crypto'
import { and, eq, inArray, lte } from 'drizzle-orm'
import { z } from 'zod'
import { getConfig } from '../../config.js'
import type { DbClient, DbOrTx } from '../../db/index.js'
import { settings, ticketCreatedEmails, tickets } from '../../db/schema.js'
import { writeAudit } from '../audit/service.js'
import { internalEmail } from '../auth/email-address.js'
import { sendNotificationEmail } from '../outbound/smtp.js'

const recipientKey = 'admin.ticket.email.recipients'
export const ticketEmailRecipients = z.array(z.string().trim().toLowerCase().max(254).pipe(z.email()).refine(email => !internalEmail(email))).max(50)

export async function readTicketRecipients(db: DbOrTx) {
  const saved = await db.query.settings.findFirst({ where: t => eq(t.key, recipientKey) })
  if (saved) return ticketEmailRecipients.parse(saved.value)
  const admins = await db.query.users.findMany({ columns: { email: true, emailVerifiedAt: true },
    where: t => and(eq(t.status, 'active'), inArray(t.role, ['admin', 'super_admin'])) })
  return [...new Set(admins.flatMap(admin => admin.emailVerifiedAt && !internalEmail(admin.email) ? [admin.email.toLowerCase()] : []))].sort()
}

export async function saveTicketRecipients(db: DbClient, actorId: string, input: string[]) {
  const emails = [...new Set(input)].sort()
  await db.transaction(async tx => {
    await tx.insert(settings).values({ key: recipientKey, value: emails }).onConflictDoUpdate({
      target: settings.key, set: { value: emails, updatedAt: new Date() },
    })
    await writeAudit(tx, { actorId, action: 'ticket.admin_recipients_changed', targetType: 'setting',
      metadata: { key: recipientKey, recipients: emails.length } })
  })
  return emails
}

export async function enqueueTicketCreatedEmails(db: DbOrTx, ticketId: string) {
  const emails = await readTicketRecipients(db)
  if (emails.length) await db.insert(ticketCreatedEmails).values(emails.map(recipient => ({ ticketId, recipient }))).onConflictDoNothing()
}

async function sendTicketCreated(to: string, ticket: { id: string; title: string }) {
  const url = new URL('/admin/tickets', getConfig().FRONTEND_URL)
  url.searchParams.set('ticket', ticket.id)
  const recipientHash = createHash('sha256').update(to).digest('hex').slice(0, 16)
  return sendNotificationEmail({
    to, subject: 'تیکت جدید پارس سرور', text: ['تیکت جدید در پنل مدیریت', ticket.id, ticket.title, url.toString()].join('\n'),
    messageId: `<ticket-created-${ticket.id}-${recipientHash}@${url.hostname}>`,
  })
}

export async function dispatchTicketCreatedEmails(db: DbClient, send = sendTicketCreated) {
  const queue = ticketCreatedEmails
  const deadline = new Date(Date.now() - 300_000)
  await db.update(queue).set({ status: 'unknown', updatedAt: new Date() })
    .where(and(eq(queue.status, 'sending'), lte(queue.updatedAt, deadline)))
  for (let index = 0; index < 5; index++) {
    const match = (row: { ticketId: string; recipient: string }) => and(eq(queue.ticketId, row.ticketId), eq(queue.recipient, row.recipient))
    const claim = await db.transaction(async tx => {
      const [row] = await tx.select().from(queue).where(and(eq(queue.status, 'pending'), lte(queue.nextAttemptAt, new Date())))
        .orderBy(queue.nextAttemptAt).for('update', { skipLocked: true }).limit(1)
      if (!row) return
      await tx.update(queue).set({ status: 'sending', attempts: row.attempts + 1, updatedAt: new Date() }).where(match(row))
      return row
    })
    if (!claim) return
    const ticket = await db.query.tickets.findFirst({ where: eq(tickets.id, claim.ticketId), columns: { id: true, title: true } })
    const result = ticket ? await send(claim.recipient, ticket) : 'skipped_recipient'
    const retry = result === 'retry' && claim.attempts < 3
    await db.update(queue).set({ status: retry ? 'pending' : result === 'retry' ? 'rejected' : result, updatedAt: new Date(),
      ...(retry ? { nextAttemptAt: new Date(Date.now() + 60_000 * 2 ** claim.attempts) } : {}),
    }).where(and(match(claim), eq(queue.status, 'sending')))
  }
}
