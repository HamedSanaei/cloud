import { createHash } from 'node:crypto'
import { and, eq, inArray, lte } from 'drizzle-orm'
import { getConfig } from '../../config.js'
import type { DbClient, DbOrTx } from '../../db/index.js'
import { orders, serverActivationEmails, servers, users } from '../../db/schema.js'
import { formatTrafficTb, isTrafficByteCount, tariffTime } from '../../contracts/home-tariffs.js'
import { ConflictError } from '../../lib/errors.js'
import { internalEmail } from '../auth/email-address.js'
import { sendNotificationEmail } from '../outbound/smtp.js'
import type { ProviderServerView } from '../providers/provider.interface.js'

const queue = serverActivationEmails
const retryableStatuses = ['rejected', 'blocked_configuration', 'skipped_recipient']
const recipientHash = (email: string) => createHash('sha256').update(email).digest('hex')
const safe = (value: unknown) => typeof value === 'string' && value.trim().length ? value.trim().slice(0, 250) : undefined
const positive = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
type Facts = {
  hostname?: string; ipv4?: string; ipv6?: string; image?: string; plan?: string; location?: string;
  username?: string; access?: 'ssh_key' | 'initial_password'; vcpu?: number; memoryMb?: number; diskGb?: number;
  readyAt: string; period?: string; allowance?: number;
}
const verifiedRecipient = (recipient: { email: string; emailVerifiedAt: Date | null; status: string } | undefined) =>
  recipient?.status === 'active' && recipient.emailVerifiedAt && !internalEmail(recipient.email) ? recipient.email : null

export async function enqueueServerActivationEmail(tx: DbOrTx, server: typeof servers.$inferSelect,
  order: typeof orders.$inferSelect, view: ProviderServerView, readyAt: Date, allowance: number | null, initialPassword: boolean) {
  if (server.provider !== 'hetzner' || view.state !== 'active' || view.providerServerId !== server.providerServerId || order.userId !== server.userId) return
  const email = verifiedRecipient(await tx.query.users.findFirst({ where: t => eq(t.id, server.userId),
    columns: { email: true, emailVerifiedAt: true, status: true } }))
  const meta = view.metadata
  const access = initialPassword ? 'initial_password' : meta?.accessMethod === 'ssh_key' ? 'ssh_key' : undefined
  const details: Facts = {
    hostname: safe(view.hostname ?? server.hostname), ipv4: safe(view.ipv4), ipv6: safe(view.ipv6),
    image: safe(meta?.operatingSystem), plan: safe(meta?.serverType ?? server.providerProductId.split(':')[0]),
    location: safe(meta?.location ?? server.providerLocation), access, username: initialPassword ? 'root' : safe(meta?.loginUsername),
    vcpu: positive(view.vcpu), memoryMb: positive(view.memoryMb), diskGb: positive(view.diskGb),
    readyAt: readyAt.toISOString(), period: order.billingInterval, allowance: allowance ?? undefined,
  }
  await tx.insert(queue).values({ serverId: server.id, recipientHash: email ? recipientHash(email) : '',
    status: email ? 'pending' : 'skipped_recipient', details }).onConflictDoNothing()
}

export function activationEmail(facts: Facts, serverId: string, origin: string) {
  const link = new URL(`/servers/${encodeURIComponent(serverId)}`, origin)
  link.searchParams.set('tab', 'access')
  const logo = new URL('/favicon.png', origin)
  const ready = new Date(facts.readyAt)
  const periods: Record<string, string> = { HOURLY: 'ساعتی', DAILY: 'روزانه', MONTHLY: 'ماهانه' }
  const rows = [
    ['نام سرور', facts.hostname], ['IPv4', facts.ipv4], ['IPv6', facts.ipv6], ['نام کاربری', facts.username],
    ['سیستم‌عامل', facts.image], ['نوع سرور', facts.plan], ['دیتاسنتر', facts.location],
    ['پردازنده', facts.vcpu ? `${facts.vcpu} vCPU` : undefined],
    ['حافظه', facts.memoryMb ? `${facts.memoryMb / 1024} GB` : undefined],
    ['دیسک', facts.diskGb ? `${facts.diskGb} GB` : undefined],
    ['زمان آماده‌شدن (تهران)', Number.isFinite(ready.getTime()) ? tariffTime.format(ready) : undefined],
    ['دورهٔ خرید', facts.period && Object.hasOwn(periods, facts.period) ? periods[facts.period] : undefined],
    ['سهمیهٔ ترافیک ماهانه', isTrafficByteCount(facts.allowance) ? formatTrafficTb(facts.allowance) : undefined],
  ].filter(([label, value]) => label && value) as Array<[string, string]>
  const guidance = facts.access === 'ssh_key' ? 'با کلید SSH خودتان متصل شوید. کلید خصوصی را در جایی امن نگه دارید.'
    : facts.access === 'initial_password' ? 'رمز اولیه در همان نشست ثبت سفارش، به‌طور موقت و یک‌بار از پنل قابل دریافت است.'
      : 'روش ورود و نشانی فعلی را در بخش «سیستم‌عامل و دسترسی» پنل بررسی کنید.'
  const subject = 'سرور شما آماده است | پارس سرور'
  const text = [subject, '', ...rows.map(([label, value]) => `${label}: ${value}`), '', guidance, `مشاهدهٔ اطلاعات ورود: ${link.href}`].join('\n')
  const table = rows.map(([label, value]) => `<tr><th scope="row" style="padding:9px;border-bottom:1px solid #e2e8f0;text-align:right;color:#334155">${escapeHtml(label)}</th><td style="padding:9px;border-bottom:1px solid #e2e8f0;overflow-wrap:anywhere"><span dir="auto">${escapeHtml(value)}</span></td></tr>`).join('')
  const html = `<!doctype html><html lang="fa" dir="rtl"><body style="margin:0;background:#eef3fb;color:#0f172a;font-family:Tahoma,Arial,sans-serif">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td align="center" style="padding:20px 8px">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="width:100%;max-width:560px;background:#fff;border:1px solid #d3deed"><tr><td dir="rtl" style="padding:22px;text-align:right">
      <p style="margin:0 0 14px;color:#174ea6"><img src="${escapeHtml(logo.href)}" width="28" height="28" alt="" style="vertical-align:middle"> <strong>پارس سرور</strong></p>
      <h1 style="font-size:22px;margin:0 0 10px">سرور شما آماده است</h1>
      <p style="line-height:1.8">ساخت سرور شما تأیید شده و مشخصات اتصال در پنل کاربری در دسترس است.</p>
      <table width="100%" cellspacing="0" cellpadding="0" style="font-size:14px;line-height:1.55;table-layout:fixed">${table}</table>
      <p style="line-height:1.8">${escapeHtml(guidance)}</p><p><a href="${escapeHtml(link.href)}" style="display:inline-block;padding:12px 20px;background:#1d4ed8;color:#fff;border-radius:8px;text-decoration:none">مشاهدهٔ اطلاعات ورود</a></p>
    </td></tr></table></td></tr></table></body></html>`
  return { subject, text, html, messageId: `<server-activation-${serverId}@${link.hostname}>` }
}

export async function serverActivationEmailStatus(db: DbOrTx, serverId: string) {
  const row = await db.query.serverActivationEmails.findFirst({ where: t => eq(t.serverId, serverId),
    columns: { status: true, updatedAt: true, attempts: true, nextAttemptAt: true } })
  return row ? { ...row, canRetry: retryableStatuses.includes(row.status) } : null
}

export async function retryServerActivationEmail(db: DbClient, server: typeof servers.$inferSelect) {
  const recipient = verifiedRecipient(await db.query.users.findFirst({ where: t => eq(t.id, server.userId),
    columns: { email: true, emailVerifiedAt: true, status: true } }))
  if (!recipient || server.status !== 'active' || !server.activatedAt || server.terminatedAt) throw new ConflictError('برای ارسال، ایمیل تأییدشده و سرور فعال لازم است.')
  const now = new Date()
  const [row] = await db.update(queue).set({ recipientHash: recipientHash(recipient), status: 'pending',
    attempts: 0, nextAttemptAt: now, updatedAt: now })
    .where(and(eq(queue.serverId, server.id), inArray(queue.status, retryableStatuses))).returning({ serverId: queue.serverId })
  if (!row) throw new ConflictError('وضعیت فعلی ایمیل اجازهٔ درخواست دوباره نمی‌دهد.')
}

export async function dispatchServerActivationEmails(db: DbClient, send = sendNotificationEmail) {
  await db.update(queue).set({ status: 'unknown', updatedAt: new Date() })
    .where(and(eq(queue.status, 'sending'), lte(queue.updatedAt, new Date(Date.now() - 300_000))))
  for (let i = 0; i < 5; i++) {
    const claim = await db.transaction(async tx => {
      const [row] = await tx.select().from(queue).where(and(eq(queue.status, 'pending'), lte(queue.nextAttemptAt, new Date())))
        .orderBy(queue.nextAttemptAt).for('update', { skipLocked: true }).limit(1)
      if (!row) return null
      await tx.update(queue).set({ status: 'sending', attempts: row.attempts + 1, updatedAt: new Date() }).where(eq(queue.serverId, row.serverId))
      return row
    })
    if (!claim) return
    const [owner] = await db.select({ email: users.email, emailVerifiedAt: users.emailVerifiedAt, status: users.status,
      serverStatus: servers.status, terminatedAt: servers.terminatedAt, orderStatus: orders.status })
      .from(servers).innerJoin(orders, and(eq(orders.id, servers.orderId), eq(orders.userId, servers.userId)))
      .innerJoin(users, eq(users.id, servers.userId)).where(eq(servers.id, claim.serverId))
    const email = verifiedRecipient(owner)
    const result = email && owner?.serverStatus === 'active' && !owner.terminatedAt && owner.orderStatus === 'active' && recipientHash(email) === claim.recipientHash
      ? await send({ to: email, ...activationEmail(claim.details as Facts, claim.serverId, getConfig().FRONTEND_URL) }) : 'skipped_recipient'
    const retry = result === 'retry' && claim.attempts < 3
    await db.update(queue).set({ status: retry ? 'pending' : result === 'retry' ? 'rejected' : result, updatedAt: new Date(),
      ...(retry ? { nextAttemptAt: new Date(Date.now() + 60_000 * 2 ** claim.attempts) } : {}),
    }).where(and(eq(queue.serverId, claim.serverId), eq(queue.status, 'sending')))
  }
}
