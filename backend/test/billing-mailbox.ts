import { once } from 'node:events'
import { createServer } from 'node:net'
import { createInterface } from 'node:readline'
import { getConfig } from '../src/config.js'
import { smtpTransport, type sendNotificationEmail } from '../src/modules/outbound/smtp.js'

export async function billingMailbox() {
  const messages: string[] = []
  const server = createServer(socket => {
    const lines = createInterface({ input: socket, crlfDelay: Infinity })
    let data: string[] | undefined
    socket.write('220 fixture.test ESMTP\r\n')
    lines.on('line', line => {
      if (data) {
        if (line !== '.') {
          data.push(line.replace(/^\.\./, '.'))
          return
        }
        messages.push(data.join('\n'))
        data = undefined
        socket.write('250 queued\r\n')
      } else if (line === 'DATA') {
        data = []
        socket.write('354 enter message\r\n')
      } else if (line === 'QUIT') {
        socket.end('221 bye\r\n')
      } else if (/^(EHLO |HELO |MAIL FROM:|RCPT TO:)/.test(line)) {
        socket.write('250 OK\r\n')
      } else socket.write('502 unsupported\r\n')
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Fixture SMTP port unavailable')
  const transport = smtpTransport({ ...getConfig(), SMTP_HOST: '127.0.0.1', SMTP_PORT: address.port, SMTP_SECURE: false }, undefined, false)
  const send: typeof sendNotificationEmail = async mail => {
    const response = await transport.sendMail({ ...mail, from: 'billing@fixture.test' })
    return response.accepted.length ? 'accepted' : 'rejected'
  }
  return {
    messages,
    send,
    async close() {
      transport.close()
      server.close()
      await once(server, 'close')
    },
  }
}
