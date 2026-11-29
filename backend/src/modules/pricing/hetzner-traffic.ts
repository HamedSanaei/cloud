import { z } from 'zod'
import { isTrafficByteCount, type IndicativeTrafficTariff } from '../../contracts/home-tariffs.js'
import { ValidationError } from '../../lib/errors.js'
import { exactProviderCents } from './periods.js'
import { computePriceFromRules, type PricingRuleValues } from './service.js'

const evidence = z.object({
  source: z.literal('hetzner-server-type-location'),
  location: z.string(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  grossPerTb: z.string().regex(/^\d{1,7}(?:\.\d{1,8})?$/),
})
type TrafficProduct = { provider: string; providerCurrency: string; raw: unknown }
type TrafficData = { providerIncludedTrafficBytes?: unknown; includedTrafficBytes?: unknown; trafficTariff?: { source?: unknown; location?: unknown; currency?: unknown; includedTrafficBytes?: unknown } }
const halfTb = 500_000_000_000
const providerHalfTier = 2 ** 39

/** Hetzner catalog encodes advertised half-TB tiers in binary increments.
 *  Only reinterpret exact tiers. Keep arbitrary byte allowances exact. */
export function commercialHetznerTraffic(providerBytes: number) {
  if (providerBytes % halfTb === 0 || providerBytes % providerHalfTier !== 0) return providerBytes
  return providerBytes / providerHalfTier * halfTb
}

export function hetznerTrafficTariff(product: TrafficProduct, location: string) {
  if (product.provider !== 'hetzner') return null
  const result = evidence.safeParse((product.raw as TrafficData | null)?.trafficTariff)
  return result.success && result.data.location === location && result.data.currency === product.providerCurrency ? result.data : null
}

export function hetznerIncludedTraffic(product: TrafficProduct, location: string): number | null {
  return hetznerTrafficTerms(product, location)?.includedBytes ?? null
}

export function hetznerTrafficTerms(product: TrafficProduct, location: string) {
  if (product.provider !== 'hetzner') return null
  const raw = product.raw as TrafficData | null
  const legacy = raw?.trafficTariff
  const providerBytes = [raw?.providerIncludedTrafficBytes, raw?.includedTrafficBytes,
    legacy?.source === 'hetzner-server-type-location' && legacy.location === location && legacy.currency === product.providerCurrency
      ? legacy.includedTrafficBytes : null].find(isTrafficByteCount)
  return providerBytes === undefined ? null : {
    policy: 'hetzner-decimal-tiers-v1', providerIncludedBytes: providerBytes, includedBytes: commercialHetznerTraffic(providerBytes),
  }
}

export function quotedHetznerTraffic(snapshot: unknown): number | null {
  const terms = (snapshot as { trafficAllowance?: { policy?: string; includedBytes?: unknown } } | null)?.trafficAllowance
  return terms?.policy === 'hetzner-decimal-tiers-v1' && isTrafficByteCount(terms.includedBytes) ? terms.includedBytes : null
}

export function indicativeHetznerTraffic(
  product: TrafficProduct & { lastSyncedAt: Date },
  location: string,
  rules: PricingRuleValues & { updatedAt: Date },
  fx: { rate: string; createdAt: Date },
): IndicativeTrafficTariff | null {
  const data = hetznerTrafficTariff(product, location)
  if (!data) return null
  try {
    const price = computePriceFromRules({
      providerCurrency: data.currency,
      providerAmountCents: exactProviderCents({ billingCycle: 'per-tb', amount: data.grossPerTb }),
      fxRate: fx.rate,
      // The fixed component is a per-period server markup. The traffic
      // indication uses the configured percentages and the same IRR boundary.
      rules: { ...rules, markupFixedRial: 0 },
    })
    return { perTbRial: price.totalRial, includedBytes: hetznerIncludedTraffic(product, location), source: data.source,
      observedAt: product.lastSyncedAt.toISOString(), fxAt: fx.createdAt.toISOString(), ruleVersion: rules.updatedAt.toISOString() }
  } catch (error) {
    if (error instanceof ValidationError) return null
    throw error
  }
}
