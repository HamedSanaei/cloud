import nodemailer from 'nodemailer'
import { expect, it } from 'vitest'
import { ticketReplyMessage } from '../../src/modules/tickets/email.js'

it('builds the same ticket URL in both MIME alternatives without requiring images or attachments', async () => {
  const ticketId = 'd2f36f19-b103-482d-90ee-187c72df579f'
  const replyId = 'f124f397-2624-4dae-8f41-b513647cad3b'
  const destination = `https://example.test/tickets?ticket=${ticketId}`
  const message = ticketReplyMessage('https://example.test', ticketId, replyId)

  expect(message.subject).toBe('پاسخ جدید پشتیبانی پارس‌سرور')
  expect(message.text.split('\n').at(-1)).toBe(destination)
  expect([...message.html.matchAll(/href="([^"]*)"/g)].map(link => link[1])).toEqual([destination, destination])
  expect(message.html).toContain('<html lang="fa" dir="rtl">')
  expect(message.html).toContain('مشاهدهٔ پاسخ در پنل')
  expect(message.html).toContain('باز کردن تیکت')
  expect(message.html).toMatch(/<h1 style="[^"]*font-family:[^;]*'Segoe UI'[^;]*;[^"]*font-weight:600"/)
  expect(message.html).not.toMatch(/<(?:img|script|link)\b|@(?:font-face|import)\b|url\(/i)

  const transport = nodemailer.createTransport({ streamTransport: true, buffer: true })
  const result = await transport.sendMail({ from: 'support@example.test', to: 'customer@example.test', ...message })
  if (!Buffer.isBuffer(result.message)) throw new Error('Expected a buffered MIME message')
  const mime = result.message.toString('utf8')
  expect(mime).toMatch(/^Content-Type: multipart\/alternative;/im)
  expect(mime).toMatch(/^Content-Type: text\/plain; charset=utf-8/im)
  expect(mime).toMatch(/^Content-Type: text\/html; charset=utf-8/im)
  const headers = mime.split('\r\n\r\n', 1)[0]!.replace(/\r\n[ \t]+/g, ' ')
  expect(headers).toContain(`Message-ID: <ticket-reply-${replyId}@example.test>`)
  expect(mime).not.toMatch(/^Content-Disposition: attachment/im)
})
