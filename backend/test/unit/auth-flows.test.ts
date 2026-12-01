import { beforeEach, describe, expect, it } from 'vitest'
import { loadConfig } from '../../src/config.js'
import { maskEmail, maskMobile, normalizeIranMobile, parsGreenRecipient } from '../../src/modules/auth/delivery.js'
import { buildOtpAuthUri, createRecoveryCodes, createTotpSecret, decryptTotpSecret, encryptTotpSecret, generateTotpCode, hashRecoveryCode, verifyTotp } from '../../src/modules/auth/totp.js'

// Auth helper tests must not load the operator's local provider credentials.
beforeEach(() => loadConfig({ NODE_ENV: 'test', PLATFORM_API_URL: 'http://127.0.0.1:9000', AUTH_SECRET: 'fixture-only-long-auth-encryption-key' }))

describe('authentication helpers', () => {
  it('disables login second factor site-wide by default, but supports an explicit policy override', () => {
    expect(loadConfig({ NODE_ENV: 'production' }).AUTH_LOGIN_SECOND_FACTOR_ENABLED).toBe(false)
    expect(loadConfig({ NODE_ENV: 'test', AUTH_LOGIN_SECOND_FACTOR_ENABLED: 'true' }).AUTH_LOGIN_SECOND_FACTOR_ENABLED).toBe(true)
    expect(loadConfig({ NODE_ENV: 'test', AUTH_LOGIN_SECOND_FACTOR_ENABLED: 'false' }).AUTH_LOGIN_SECOND_FACTOR_ENABLED).toBe(false)
  })

  it('brands new authenticator enrollment without changing its protocol parameters', () => {
    const uri = new URL(buildOtpAuthUri('JBSWY3DPEHPK3PXP', 'preview@example.test'))
    expect(decodeURIComponent(uri.pathname.slice(1))).toBe('پارس سرور:preview@example.test')
    expect(uri.searchParams.get('issuer')).toBe('پارس سرور')
    expect(uri.searchParams.get('secret')).toBe('JBSWY3DPEHPK3PXP')
    expect(uri.searchParams.get('algorithm')).toBe('SHA1')
    expect(uri.searchParams.get('digits')).toBe('6')
    expect(uri.searchParams.get('period')).toBe('30')
  })
  it('normalizes Iranian mobile numbers to E.164', () => {
    expect(normalizeIranMobile('0912 345 6789')).toBe('+989123456789')
    expect(normalizeIranMobile('989123456789')).toBe('+989123456789')
    expect(normalizeIranMobile('+98 (912) 345-6789')).toBe('+989123456789')
    expect(normalizeIranMobile('۰۹۱۲۳۴۵۶۷۸۹')).toBe('+989123456789')
    expect(normalizeIranMobile('08123456789')).toBeNull()
    expect(maskMobile('+989123456789')).toBe('09123***789')
    expect(parsGreenRecipient('+989123456789')).toBe('09123456789')
    expect(parsGreenRecipient('۰۹۱۲۳۴۵۶۷۸۹')).toBe('09123456789')
    expect(() => parsGreenRecipient('08123456789')).toThrow()
  })

  it('masks email destinations', () => {
    expect(maskEmail('hamedsanaei@example.com')).toBe('ha***ei@example.com')
    expect(maskEmail('abc@example.com')).toBe('a***c@example.com')
    expect(maskEmail('a@example.com')).toBe('***@example.com')
  })

  it('generates, encrypts and verifies TOTP secrets', () => {
    const secret = createTotpSecret()
    const encrypted = encryptTotpSecret(secret)
    expect(encrypted).not.toContain(secret)
    expect(decryptTotpSecret(encrypted)).toBe(secret)
    const now = 1_790_000_000_000
    expect(verifyTotp(secret, generateTotpCode(secret, now), now)).toBe(true)
    expect(verifyTotp(secret, '000000', now)).toBe(false)
  })

  it('creates unique one-time recovery codes and stable hashes', () => {
    const codes = createRecoveryCodes()
    expect(codes).toHaveLength(8)
    expect(new Set(codes).size).toBe(8)
    expect(hashRecoveryCode(codes[0]!)).toBe(hashRecoveryCode(codes[0]!))
  })
})
