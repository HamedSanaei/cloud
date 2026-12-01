import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'

const before = process.argv.includes('--before')
const output = 'docs/qa/admin-tickets'
const server = await createServer({
  cacheDir: '.vite',
  server: { host: '127.0.0.1', port: 0, fs: { allow: [process.cwd(), realpathSync('node_modules')] } },
  define: { 'import.meta.env.VITE_API_BASE_URL': '"/api"' },
})
let browser
try {
  await server.listen()
  const origin = server.resolvedUrls.local[0].replace(/\/$/, '')
  browser = await chromium.launch({ channel: 'chrome' })
  await mkdir(output, { recursive: true })
  for (const [size, width, height] of [['desktop', 1440, 900], ['mobile', 390, 844]]) {
    const page = await browser.newPage({ viewport: { width, height }, isMobile: size === 'mobile', hasTouch: size === 'mobile' })
    const owner = { id: 'fixture-owner', email: 'sample.customer@example.test', role: 'user', status: 'active' }
    const rows = [
      { id: 'fixture-a', title: 'بررسی اتصال به سرور', status: 'pending', preview: 'سلام، لطفاً وضعیت اتصال شبکه و آی‌پی سرور را بررسی کنید. '.repeat(7), serverId: 'fixture-server', relatedServer: { id: 'fixture-server', name: 'cloud-vm-example-01', ip: '192.0.2.20' } },
      { id: 'fixture-b', title: 'پیگیری پرداخت فاکتور', status: 'answered', preview: 'پرداخت انجام شده است. لطفاً وضعیت فاکتور را بررسی کنید.' },
      { id: 'fixture-c', title: 'راهنمای تمدید سرویس', status: 'closed', preview: 'پرسش دربارهٔ تمدید و تغییر دورهٔ سرویس.' },
    ].map(row => ({ ownerId: owner.id, ownerEmail: owner.email, createdAt: '2026-11-01T12:00:00.000Z', ...row }))
    await page.addInitScript(() => localStorage.setItem('cloud-server-theme', 'light'))
    await page.route('**/api/**', async route => {
      const url = new URL(route.request().url())
      const path = url.pathname.replace('/api', '')
      if (path === '/auth/me') return route.fulfill({ json: { data: { id: 'fixture-admin', role: 'admin', status: 'active' } } })
      if (path === '/admin/console/users') return route.fulfill({ json: { data: { items: [owner], total: 1, pages: 1 } } })
      if (path === '/admin/console/tickets') {
        if (route.request().method() === 'POST') {
          const input = route.request().postDataJSON()
          assert.equal(input.userId, owner.id)
          const row = { id: 'fixture-new', ownerId: owner.id, ownerEmail: owner.email, title: input.title, preview: input.body, status: 'answered', createdAt: rows[0].createdAt }
          rows.push(row)
          return route.fulfill({ json: { data: row } })
        }
        const status = url.searchParams.get('status')
        const items = rows.filter(row => !status || row.status === status)
        return route.fulfill({ json: { data: { items, total: items.length, pages: 1 } } })
      }
      const row = rows.find(row => path === '/admin/console/tickets/' + row.id)
      if (row) return route.fulfill({ json: { data: { ...row, description: row.preview, replies: [] } } })
      return route.fulfill({ json: { data: {} } })
    })
    await page.goto(origin + '/admin/tickets')
    await page.getByRole('heading', { name: rows[0].title }).waitFor()
    await page.evaluate(() => document.fonts.ready)
    await page.screenshot({ path: `${output}/${before ? 'before' : 'after'}-${size}.png`, fullPage: true })
    if (!before) {
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)
      await page.getByLabel('وضعیت تیکت').selectOption('answered')
      await page.getByRole('heading', { name: rows[1].title }).waitFor()
      await page.getByRole('heading', { name: rows[0].title }).waitFor({ state: 'hidden' })
      await page.getByRole('button', { name: 'باز کردن تیکت' }).click()
      await page.getByRole('dialog').getByRole('heading', { name: rows[1].title }).waitFor()
      await page.getByRole('dialog').getByRole('button', { name: 'بستن', exact: true }).click()
      await page.getByRole('button', { name: 'تیکت جدید برای مشتری' }).click()
      await page.getByLabel('ایمیل دقیق مشتری').fill(owner.email)
      await page.getByRole('button', { name: 'یافتن مشتری' }).click()
      await page.getByLabel('موضوع').fill('تیکت آزمایشی جدید')
      await page.getByLabel('متن پیام').fill('متن آزمایشی')
      await page.getByRole('button', { name: 'ثبت تیکت', exact: true }).click()
      await page.getByRole('dialog').getByRole('heading', { name: 'تیکت آزمایشی جدید' }).waitFor()
    }
    await page.close()
  }
} finally {
  await browser?.close()
  await server.close()
}
