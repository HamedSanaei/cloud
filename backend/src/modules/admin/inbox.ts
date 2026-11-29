import { sql } from 'drizzle-orm'
import type { DbClient } from '../../db/index.js'
import { adminInboxReads, orders, servers, settings, tickets, users } from '../../db/schema.js'

type InboxKind = 'orders' | 'servers' | 'users'
const baseline = sql`coalesce((select updated_at from ${settings} where key = 'admin.inbox.started'), '-infinity'::timestamptz)`

export async function adminInboxCounts(db: DbClient, adminId: string) {
  const count = (kind: InboxKind, table: typeof orders | typeof servers | typeof users, activity = sql`${table.createdAt}`) =>
    sql`(select count(*)::int from ${table}
      left join ${adminInboxReads} r on r.admin_id = ${adminId} and r.kind = ${kind} and r.item_id = ${table.id}
      where date_trunc('milliseconds', ${activity}) > greatest(date_trunc('milliseconds', ${baseline}), r.seen_through))`
  const { rows } = await db.execute<{ tickets: number; orders: number; servers: number; users: number }>(sql`
    select (select count(*)::int from ${tickets} where ${tickets.status} in ('pending', 'review')) as tickets,
      ${count('orders', orders)} as orders,
      ${count('servers', servers, sql`${servers.activatedAt}`)} as servers,
      ${count('users', users, sql`case when ${users.role} = 'user' then ${users.createdAt} end`)} as users`)
  return rows[0]!
}

export async function markAdminInboxSeen(db: DbClient, adminId: string, kind: InboxKind, itemId: string, seenThrough: Date | null) {
  if (!seenThrough) return
  await db.insert(adminInboxReads).values({ adminId, kind, itemId, seenThrough }).onConflictDoUpdate({
    target: [adminInboxReads.adminId, adminInboxReads.kind, adminInboxReads.itemId],
    set: { seenThrough: sql`greatest(${adminInboxReads.seenThrough}, excluded.seen_through)` },
  })
}
