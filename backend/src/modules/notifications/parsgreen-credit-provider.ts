import { getConfig } from '../../config.js'
import { outboundFetch } from '../outbound/client.js'

export const parsGreenSoapNamespace = 'http://ParsGreen.com/'
export type SmsCreditService = 'otp' | 'notifications' | 'monitor'

export function xmlEscape(value: string): string {
  return value.replace(/[<>&'"\"]/g, char => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[char]!)
}

function soapValue(body: string, tag: string) {
  return body.match(new RegExp(`<(?:[\\w.-]+:)?${tag}(?:\\s[^>]*)?>([^<]*)</(?:[\\w.-]+:)?${tag}>`, 'i'))?.[1]?.trim()
}

export function isInsufficientParsGreenCredit(body: string) {
  return ['retStr', 'faultstring'].some(tag => {
    const value = soapValue(body, tag)?.normalize('NFKC')
      .replace(/ي/g, 'ی').replace(/ك/g, 'ک').replace(/\p{M}/gu, '').replace(/[\s\u200c\u200d]+/g, ' ')
    return !!value && /اعتبار کافی (?:موجود نیست|وجود ندارد|نیست)|(?:^|\b)insufficient (?:sms )?credit\b/i.test(value)
  })
}

export function parseParsGreenCreditRial(body: string) {
  const value = soapValue(body, 'GetCreditResult')
  if (!value || /<(?:[\w.-]+:)?Fault(?:\s|>)/i.test(body) || !/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value)) return null
  const rial = Math.floor(Number(value))
  return Number.isSafeInteger(rial) && rial >= 0 ? rial : null
}

export async function readParsGreenCreditRial() {
  const config = getConfig()
  const endpoint = new URL('/Api/ProfileService.asmx', config.PARSGREEN_ENDPOINT)
  const response = await outboundFetch('parsgreen', endpoint, {
    method: 'POST',
    headers: { 'content-type': 'text/xml; charset=utf-8', soapaction: `"${parsGreenSoapNamespace}GetCredit"` },
    body: `<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><GetCredit xmlns="${parsGreenSoapNamespace}">
<signature>${xmlEscape(config.PARSGREEN_SIGNATURE)}</signature>
</GetCredit></soap:Body></soap:Envelope>`,
    signal: AbortSignal.timeout(config.PARSGREEN_TIMEOUT_MS),
  })
  // The profile service reports rials. Invalid or negative values are errors.
  const rial = response.ok ? parseParsGreenCreditRial(await response.text()) : null
  if (rial === null) throw new Error('invalid ParsGreen credit response')
  return rial
}

let creditSignal: ((service: SmsCreditService) => void) | undefined
export function setParsGreenCreditSignal(listener: typeof creditSignal) { creditSignal = listener }
export function signalInsufficientCredit(service: SmsCreditService) { creditSignal?.(service) }
