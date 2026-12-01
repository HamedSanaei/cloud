import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { chromium } from 'playwright-core'
import { createServer } from 'vite'
import { detailServer, serverUxFixture } from '../server-management-fixtures.mjs'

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
  for (const width of [390, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 844 }, isMobile: width === 390, hasTouch: width === 390 })
    const profile = { firstName: 'نمونه', lastName: 'آزمایشی', mobile: '+989123456456', email: 'sample@example.test', emailVerified: true, mobileVerified: true }
    const address = '192.0.2.19'
    const newAddress = '192.0.2.20'
    const quote = { currentIp: address, feeRial: 150000, balanceRial: 200000, walletName: 'کیف پول آزمایشی', version: 'default', reason: null, needsTopUp: false }
    const id = detailServer.id
    const channels = { email: 'sa***le@example.test', sms: '09123***456' }
    let ipReads = 0
    let requests = 0
    await page.route('**/api/**', async route => {
      const { pathname } = new URL(route.request().url())
      const path = pathname.replace('/api', '')
      const fulfill = data => route.fulfill({ json: { data } })
      if (path === '/profile' && route.request().method() === 'GET') return fulfill(profile)
      if (path === '/profile') throw Error('Revealing a contact unexpectedly submitted the profile.')
      if (path === '/auth/operation-email/channels') return fulfill(channels)
      if (path === '/ips') {
        const status = !requests ? null : ++ipReads > 1 ? 'succeeded' : 'pending'
        return fulfill([{ id: id + ':IPv4', address: status === 'succeeded' ? newAddress : address, status: 'active', version: 'IPv4',
          server: detailServer.name, datacenter: 'hel1', primaryReplacement: { serverId: id, status, unavailableReason: null } }])
      }
      if (path === `/servers/${id}/management`) return fulfill({
        ...detailServer, primaryIpv4: { ...quote, currentIp: ipReads > 1 ? newAddress : address },
      })
      if (path === `/servers/${id}/primary-ipv4`) {
        requests++
        assert.equal(requests, 1)
        assert.ok(route.request().headers()['idempotency-key'])
        assert.deepEqual(route.request().postDataJSON(), { hostname: detailServer.name, currentIp: address, version: 'default', feeRial: 150000, confirm: true })
        return fulfill({ id: 'fixture-ip-change', status: 'queued', action: 'replace_primary_ipv4', updatedAt: new Date().toISOString() })
      }
      return route.fulfill({ json: serverUxFixture(path) })
    })
    await page.goto(origin + '/profile/update')
    const email = page.getByLabel('ایمیل', { exact: true })
    const phone = page.getByLabel('شماره همراه', { exact: true })
    await email.waitFor()
    await page.waitForFunction(() => document.querySelector('input[value="sa***le@example.test"]'))
    assert.equal(await email.inputValue(), channels.email)
    assert.equal(await phone.inputValue(), channels.sms)
    assert.equal(await email.getAttribute('dir'), 'ltr')
    assert.equal(await phone.getAttribute('dir'), 'ltr')
    await page.getByRole('button', { name: 'نمایش کامل شماره همراه' }).press('Enter')
    assert.equal(await phone.inputValue(), profile.mobile)
    assert.equal(await email.inputValue(), channels.email)
    await page.getByRole('button', { name: 'نمایش کامل ایمیل' }).click()
    await page.getByRole('button', { name: 'پنهان کردن شماره همراه' }).click()
    assert.equal(await phone.inputValue(), channels.sms)
    assert.equal(await email.inputValue(), profile.email)
    await page.reload()
    await page.waitForFunction(() => document.querySelector('input[value="sa***le@example.test"]'))
    assert.equal(await phone.inputValue(), channels.sms)
    await page.getByRole('button', { name: 'تغییر ایمیل' }).click()
    const draft = page.getByLabel('ایمیل جدید')
    await draft.fill('new.address@example.test')
    assert.equal(await draft.inputValue(), 'new.address@example.test')

    await page.goto(origin + `/servers/${id}?tab=settings`)
    await page.getByRole('button', { name: 'حذف دائمی سرور', exact: true }).click()
    let dialog = page.getByRole('dialog')
    await dialog.getByRole('textbox').fill(detailServer.name)
    await dialog.getByRole('checkbox').check()
    await dialog.getByRole('button', { name: 'تأیید حذف دائمی سرور' }).click()
    const channelsMenu = dialog.getByLabel('روش دریافت کد')
    await channelsMenu.waitFor()
    assert.equal(await channelsMenu.getAttribute('dir'), 'rtl')
    assert.deepEqual(await channelsMenu.locator('option').allTextContents(),
      ['ارسال کد با ایمیل · \u2066sa***le@example.test\u2069', 'ارسال کد با پیامک · \u206609123***456\u2069'])
    await channelsMenu.focus()
    await channelsMenu.press('ArrowDown')
    assert.equal(await channelsMenu.inputValue(), 'sms')
    assert.equal(await channelsMenu.evaluate(el => el.selectedOptions[0].textContent), 'ارسال کد با پیامک · \u206609123***456\u2069')
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false)

    await page.goto(origin + '/ips')
    await page.getByRole('button', { name: 'درخواست تغییر آی‌پی' }).click()
    dialog = page.getByRole('dialog')
    await dialog.getByText(/۱۵[٬,]۰۰۰ تومان/).waitFor()
    await dialog.getByText(/خاموشی موقت/).waitFor()
    await dialog.getByText(/کیف پول آزمایشی/).waitFor()
    await dialog.getByRole('textbox').fill(detailServer.name)
    await dialog.getByRole('checkbox').check()
    await dialog.getByRole('button', { name: 'تأیید تعویض IPv4 اصلی' }).click()
    await dialog.getByRole('button', { name: 'بازگشت به فهرست' }).click()
    await page.getByRole('button', { name: 'کپی آی‌پی ' + newAddress }).waitFor({ timeout: 15000 })
    await page.getByText('تعویض IPv4 تأیید شد').waitFor()
    assert.equal(requests, 1)
    await page.close()
  }
} finally {
  await browser?.close()
  await server.close()
}
