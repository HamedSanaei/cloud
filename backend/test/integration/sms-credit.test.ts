import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as config from '../../src/config.js'
import { createDb } from '../../src/db/index.js'
import { settings, smsCreditEmails } from '../../src/db/schema.js'
import { dispatchSmsCreditEmails, monitorSmsCredit, observeSmsCredit, smsCreditRecipients } from '../../src/modules/notifications/sms-credit.js'
import type { sendNotificationEmail } from '../../src/modules/outbound/smtp.js'
import { dbAvailable, getTestContext, truncateAll, type TestContext } from '../helpers.js'

describe.skipIf(!dbAvailable)('durable ParsGreen credit alerts', () => {
  let ctx: TestContext
  const start = new Date('2026-11-29T12:00:00Z').getTime()
  beforeAll(async () => {
    ctx = await getTestContext()
    vi.spyOn(config, 'getConfig').mockReturnValue({
      ...config.getConfig(), AUTH_DELIVERY_MODE: 'live', PARSGREEN_SIGNATURE: 'fixture',
      PARSGREEN_CREDIT_CHECK_SECONDS: 300, PARSGREEN_CREDIT_REMINDER_SECONDS: 600,
    })
  })
  beforeEach(async () => {
    await truncateAll(ctx.db)
    await ctx.db.delete(settings).where(eq(settings.key, 'notifications.parsgreen.credit'))
  })
  afterAll(async () => { await ctx?.close(); vi.restoreAllMocks() })

  const balance = (rial: number, now = start) => observeSmsCredit(ctx.db, { type: 'balance', rial, startedAt: now }, now)
  const rows = () => ctx.db.select().from(smsCreditEmails)

  it('uses a strict 100,000-rial threshold, escalates zero and begins a fresh incident after recovery', async () => {
    await balance(100000)
    expect(await rows()).toEqual([])
    await balance(99990, start + 1)
    expect(await rows()).toEqual(expect.arrayContaining(smsCreditRecipients.map(recipient => expect.objectContaining({ recipient, severity: 'low', balanceRial: 99990 }))))
    await balance(0, start + 2)
    expect((await rows()).filter(row => row.severity === 'urgent')).toHaveLength(2)
    await balance(100001, start + 3)
    await balance(99990, start + 4)
    expect(await rows()).toHaveLength(6)
  })

  it('does not treat failed credit queries as zero and reserves the periodic check across concurrent workers', async () => {
    const failed = vi.fn(async () => { throw Error('fixture failure') })
    await Promise.all([monitorSmsCredit(ctx.db, failed, start), monitorSmsCredit(ctx.db, failed, start)])
    expect(failed).toHaveBeenCalledTimes(1)
    expect(await rows()).toEqual([])
    const check = vi.fn(async () => 0)
    await monitorSmsCredit(ctx.db, check, start + 299000)
    expect(check).not.toHaveBeenCalled()
    await monitorSmsCredit(ctx.db, check, start + 300000)
    expect((await rows()).every(row => row.balanceRial === 0 && row.severity === 'urgent')).toBe(true)
    expect(await rows()).toHaveLength(2)
  })

  it('handles rejection immediately after healthy credit, persists deduplication and rejects stale healthy samples', async () => {
    await balance(200000)
    const failure = { type: 'rejected', service: 'otp' } as const
    await Promise.all(Array.from({ length: 5 }, () => observeSmsCredit(ctx.db, failure, start + 20)))
    expect(await rows()).toHaveLength(2)
    expect((await rows()).every(row => row.severity === 'urgent' && row.balanceRial === null && row.service === 'otp')).toBe(true)
    const freshConnection = createDb()
    try {
      await observeSmsCredit(freshConnection.db, { type: 'balance', rial: 200000, startedAt: start + 15 }, start + 21)
      await observeSmsCredit(freshConnection.db, failure, start + 22)
      expect(await rows()).toHaveLength(2)
      await observeSmsCredit(freshConnection.db, failure, start + 600020)
      expect(await rows()).toHaveLength(4)
      const state = await ctx.db.query.settings.findFirst({ where: eq(settings.key, 'notifications.parsgreen.credit') })
      expect(state?.value).toMatchObject({ severity: 'urgent' })
    } finally { await freshConnection.pool.end() }
  })

  it('retries only the failed recipient and prevents two workers from claiming the same message', async () => {
    await balance(99990)
    let retryAttempt = 0
    const sender = vi.fn<typeof sendNotificationEmail>(async mail =>
      mail.to === smsCreditRecipients[0] && ++retryAttempt === 1 ? 'retry' : 'accepted')
    await Promise.all([dispatchSmsCreditEmails(ctx.db, sender, start), dispatchSmsCreditEmails(ctx.db, sender, start)])
    expect(sender).toHaveBeenCalledTimes(2)
    await dispatchSmsCreditEmails(ctx.db, sender, start + 59999)
    expect(sender).toHaveBeenCalledTimes(2)
    await dispatchSmsCreditEmails(ctx.db, sender, start + 60000)
    expect(sender.mock.calls.map(([mail]) => mail.to).filter(to => to === smsCreditRecipients[1])).toHaveLength(1)
    expect(sender).toHaveBeenCalledTimes(3)
    expect((await rows()).every(row => row.status === 'accepted')).toBe(true)
    expect(sender.mock.calls[0]?.[0].text).toMatch(/۹٬۹۹۹ تومان[\s\S]*۱۰٬۰۰۰ تومان[\s\S]*به وقت تهران/)
  })
})
