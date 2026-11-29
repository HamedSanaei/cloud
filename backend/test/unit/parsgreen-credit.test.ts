import { describe, expect, it } from 'vitest'
import { isInsufficientParsGreenCredit, parseParsGreenCreditRial } from '../../src/modules/notifications/parsgreen-credit-provider.js'

describe('ParsGreen ProfileService SOAP', () => {
  const xml = (value: string) => `<m:GetCreditResponse xmlns:m="http://ParsGreen.com/"><m:GetCreditResult>${value}</m:GetCreditResult></m:GetCreditResponse>`
  it('parses the provider result in rials, distinguishing zero from failure', () => {
    expect(parseParsGreenCreditRial(xml('99990'))).toBe(99990)
    expect(parseParsGreenCreditRial(xml('100000.00'))).toBe(100000)
    expect(parseParsGreenCreditRial(xml('0'))).toBe(0)
    expect(parseParsGreenCreditRial(xml('9.999E4'))).toBe(99990)
    for (const raw of ['', '-1', 'NaN', 'Infinity', '99999 toman']) expect(parseParsGreenCreditRial(xml(raw))).toBeNull()
    expect(parseParsGreenCreditRial('<soap:Fault>' + xml('0') + '</soap:Fault>')).toBeNull()
  })
  it('recognizes the normalized provider credit error only in SOAP diagnostic fields', () => {
    expect(isInsufficientParsGreenCredit('<retStr>اعتبار  كافي موجود نیست</retStr>')).toBe(true)
    expect(isInsufficientParsGreenCredit('<m:retStr><m:string>اعتبار کافی موجود نیست</m:string></m:retStr>')).toBe(true)
    expect(isInsufficientParsGreenCredit('<soap:Fault><faultstring>Insufficient credit</faultstring></soap:Fault>')).toBe(true)
    expect(isInsufficientParsGreenCredit('<text>اعتبار کافی موجود نیست</text>')).toBe(false)
    expect(isInsufficientParsGreenCredit('<retStr>فرستنده نامعتبر است</retStr>')).toBe(false)
  })
})
