import { and, eq, lt } from 'drizzle-orm'
import type { DbClient, DbOrTx } from '../../db/index.js'
import { quotes } from '../../db/schema.js'
import { getConfig } from '../../config.js'
import { AppError, NotFoundError, ValidationError } from '../../lib/errors.js'
import { getOffer } from '../catalog/service.js'
import { computePriceSnapshot, fxMaxAgeMs } from '../pricing/service.js'
import type { ProviderBillingOption, ProviderSlaOption } from '../providers/provider.interface.js'
import { nativePeriod, retailBilling, type RetailPeriod } from '../pricing/periods.js'
import { assertProviderPurchaseAllowed } from '../catalog/policy.js'
import { hetznerTrafficTerms } from '../pricing/hetzner-traffic.js'

export interface CreateQuoteInput {
  userId: string
  offerId: string
  locationCode: string
  billingOption: ProviderBillingOption
  operatingSystem?: string
  serviceLevel?: ProviderSlaOption
  billingPeriod?: RetailPeriod
  retailOnly?: boolean
}

export async function createQuote(db: DbClient, input: CreateQuoteInput) {
  const offer = await getOffer(db, input.offerId)
  if (!offer.enabled || !offer.available) throw new ValidationError('این محصول فعلاً قابل سفارش نیست')
  await assertProviderPurchaseAllowed(db, offer.provider, input.userId, input.retailOnly)
  const location = offer.locationId
    ? await db.query.providerLocations.findFirst({ where: (t) => eq(t.id, offer.locationId!) })
    : null
  if (!location?.available || location.code !== input.locationCode) throw new ValidationError('موقعیت انتخابی برای این محصول موجود نیست')
  const systems = (offer.operatingSystems ?? []) as Array<{ id: string }>
  if (input.operatingSystem && !systems.some((system) => system.id === input.operatingSystem)) {
    throw new ValidationError('سیستم عامل انتخابی برای این محصول موجود نیست')
  }

  // Catalog-freshness gate: never retail-quote severely stale provider price
  // data. Existing quotes/orders are untouched (they carry their snapshot).
  const maxAgeMin = getConfig().CATALOG_MAX_AGE_MINUTES
  if (maxAgeMin > 0 && offer.lastSyncedAt) {
    const ageMs = Date.now() - new Date(offer.lastSyncedAt).getTime()
    if (ageMs > maxAgeMin * 60_000) {
      throw new ValidationError(
        'اطلاعات قیمت سرویس‌دهنده به‌روز نیست؛ لطفاً بعداً دوباره تلاش کنید',
      )
    }
  }

  const billingOptions = (offer.billingOptions ?? []) as ProviderBillingOption[]
  const matched = billingOptions.find(
    (b) =>
      b.billingCycle === input.billingOption.billingCycle &&
      String(b.contractTerm ?? '') === String(input.billingOption.contractTerm ?? ''),
  )
  if (!matched) {
    throw new ValidationError('گزینه صورتحساب انتخابی برای این محصول موجود نیست')
  }
  const period = input.billingPeriod ?? nativePeriod(matched)
  if (!period || period === 'daily') throw new ValidationError('خرید جدید فقط ساعتی یا ماهانه امکان‌پذیر است')
  const retail = retailBilling([matched], period)

  const snapshot = await computePriceSnapshot(db, {
    provider: offer.provider === 'leaseweb' && offer.category === 'cloud' ? 'leaseweb.hourly' : offer.provider,
    providerCurrency: offer.providerCurrency,
    billingOption: retail.pricing,
  })
  const trafficAllowance = hetznerTrafficTerms(offer, location.code)

  const ttlMinutes = getConfig().QUOTE_TTL_MINUTES
  const now = Date.now()
  const fxExpiresAt = Date.parse(snapshot.fxAt ?? '') + fxMaxAgeMs(snapshot.providerCurrency)
  if (!Number.isFinite(fxExpiresAt) || fxExpiresAt <= now) throw new AppError(503, 'fx_rate_stale', 'نرخ ارز منقضی شد. برای دریافت قیمت تازه دوباره تلاش کنید.')
  const expiresAt = new Date(Math.min(now + ttlMinutes * 60 * 1000, fxExpiresAt, retail.interval === 'HOURLY' ? (Math.floor(now / 3600000) + 1) * 3600000 : Infinity))

  const [quote] = await db
    .insert(quotes)
    .values({
      userId: input.userId,
      productId: offer.id,
      locationId: offer.locationId,
      provider: offer.provider,
      providerProductId: offer.providerProductId,
      providerCurrency: snapshot.providerCurrency,
      providerAmountCents: snapshot.providerAmountCents,
      pricingSnapshot: { ...snapshot, ...(trafficAllowance ? { trafficAllowance } : {}) },
      fxRate: snapshot.fxRate,
      markupPercent: snapshot.markupPercent,
      markupFixedRial: snapshot.markupFixedRial,
      taxPercent: snapshot.taxPercent,
      subtotalRial: snapshot.subtotalRial,
      taxRial: snapshot.taxRial,
      totalRial: snapshot.totalRial,
      billingInterval: retail.interval,
      billingOption: matched as never,
      operatingSystem: input.operatingSystem ?? null,
      serviceLevel: input.serviceLevel ?? null,
      expiresAt,
    })
    .returning()
  if (!quote) throw new Error('failed to create quote')
  return quote
}

export async function getQuote(db: DbOrTx, userId: string, quoteId: string) {
  const quote = await db.query.quotes.findFirst({ where: (t) => eq(t.id, quoteId) })
  if (!quote || quote.userId !== userId) throw new NotFoundError('استعلام قیمت یافت نشد')
  return quote
}

export async function assertQuoteValid(db: DbOrTx, quote: typeof quotes.$inferSelect) {
  if (quote.status !== 'valid') throw new ValidationError('استعلام قیمت دیگر معتبر نیست')
  const now = Date.now()
  const fxAt = Date.parse((quote.pricingSnapshot as { fxAt?: string } | null)?.fxAt ?? '')
  if (quote.expiresAt.getTime() <= now || (Number.isFinite(fxAt) && fxAt + fxMaxAgeMs(quote.providerCurrency) <= now)) {
    await db.update(quotes).set({ status: 'expired' }).where(eq(quotes.id, quote.id))
    throw new ValidationError('استعلام قیمت منقضی شده است — لطفاً دوباره استعلام بگیرید')
  }
}

export async function markQuoteAccepted(db: DbOrTx, quoteId: string) {
  await db.update(quotes).set({ status: 'accepted' }).where(eq(quotes.id, quoteId))
}

/**
 * Lock a quote row (SELECT ... FOR UPDATE) inside an order transaction so two
 * concurrent orders can never consume the same quote.
 */
export async function lockQuote(db: DbOrTx, quoteId: string) {
  const rows = await db.select().from(quotes).where(eq(quotes.id, quoteId)).for('update').limit(1)
  const quote = rows[0]
  if (!quote) throw new NotFoundError('استعلام قیمت یافت نشد')
  return quote
}

/** Expire stale quotes (run by a background job or on demand). */
export async function expireStaleQuotes(db: DbClient): Promise<number> {
  const res = await db
    .update(quotes)
    .set({ status: 'expired' })
    .where(and(eq(quotes.status, 'valid'), lt(quotes.expiresAt, new Date())))
    .returning({ id: quotes.id })
  return res.length
}
