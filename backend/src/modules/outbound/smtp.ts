import nodemailer from 'nodemailer'
import type { Socket } from 'node:net'
import { getConfig, isProduction } from '../../config.js'
import { openSmtp } from './client.js'

export function brandedSmtpFrom(value: string) {
  return { name: 'پارس سرور', address: value.trim().match(/<([^<>]+)>$/)?.[1]?.trim() ?? value.trim() }
}

export function smtpTransport(config: ReturnType<typeof getConfig>, connection?: Socket, authenticate = true) {
  return nodemailer.createTransport({
    host: config.SMTP_HOST,
    port: config.SMTP_PORT,
    secure: config.SMTP_SECURE,
    requireTLS: !config.SMTP_SECURE && (!!connection || isProduction()),
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
    ...(connection ? { connection, tls: { servername: config.SMTP_HOST, rejectUnauthorized: true } } : {}),
    auth: authenticate && config.SMTP_USER ? { user: config.SMTP_USER, pass: config.SMTP_PASSWORD } : undefined,
  })
}

export type NotificationDelivery = 'accepted' | 'retry' | 'unknown' | 'rejected' | 'blocked_configuration' | 'skipped_recipient'

export async function sendNotificationEmail(mail: {
  to: string; subject: string; text: string; html?: string; messageId: string
}): Promise<NotificationDelivery> {
  const config = getConfig()
  if (config.AUTH_DELIVERY_MODE !== 'live' || !config.SMTP_HOST) return 'blocked_configuration'
  let socket: Socket | undefined
  try { socket = (await openSmtp(config.SMTP_HOST, config.SMTP_PORT, config.SMTP_SECURE)).socket }
  catch { return 'retry' }
  try {
    const response = await smtpTransport(config, socket).sendMail({ ...mail, from: brandedSmtpFrom(config.SMTP_FROM) })
    return response.accepted.length ? 'accepted' : 'rejected'
  } catch (error) {
    const { responseCode = 0, command = '' } = error as { responseCode?: number; command?: string }
    if (responseCode >= 400 && responseCode < 500) return 'retry'
    if (responseCode >= 500) return 'rejected'
    // Once DATA starts, a lost acknowledgement does not prove rejection.
    return /^(CONN|EHLO|HELO|STARTTLS|AUTH|MAIL FROM|RCPT TO)(?: |$)/.test(command) ? 'retry' : 'unknown'
  } finally { socket?.destroy() }
}
