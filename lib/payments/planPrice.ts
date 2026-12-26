/**
 * Shared per-country plan-price resolver (Nigeria pricing build, requirements B1/F1).
 *
 * The plan price lives in the `countries.pricing[tier]` row by default. M691 adds an optional
 * `country_plan_price` key to the versioned commercial config that can override, per subscription
 * tier, the monthly price AND — because Paystack takes the charge amount from the plan code, not the
 * `amount` field — the matching provider plan refs, globally (`default`) and/or per country
 * (`by_country`).
 *
 * Resolution: for (country, tier) take the per-country entry if set, else the global `default` entry
 * if set, else null. Null means "no override — use today's `countries.pricing[tier]` price and plan
 * refs exactly", so every path is inert until an authorized config save sets a value. A resolved
 * entry's `price` replaces the countries-table price for that tier; its `provider_plan_refs`, when
 * given, replace the countries-table refs (so the Paystack plan code matches the overridden amount).
 *
 * The three readers are the only ones that need it: the checkout route, the server-side renewal
 * price authority (`resolveExpectedPlanPrice`) and the public pricing page. No SQL function computes
 * the plan price, so this resolver has no SQL twin (unlike `resolveCountryFee`).
 *
 * M707 (F18/S12 slice 3) adds an optional `provider_plan_refs_by_interval` to each entry so a tier can
 * carry a provider plan code per billing interval — quarterly/annual checkout needs its own code
 * because Paystack (and Stripe) take the charge amount AND the cadence from the plan code. The flat
 * `provider_plan_refs` stays the monthly code set; `resolveProviderPlanRef` prefers the per-interval
 * code and falls back to the flat map for 'month'. Inert until a config save sets per-interval codes.
 */

import type { BillingInterval } from '@/lib/payments/billingInterval';

export interface ProviderRefs {
  paystack?: string;
  stripe?: string;
  flutterwave?: string;
}

export interface CountryPlanPriceEntry {
  /** Monthly plan price in major currency units (e.g. naira). Positive. */
  price: number;
  /** Optional provider plan codes matching the overridden price (Paystack takes amount from here). */
  provider_plan_refs?: ProviderRefs;
  /** Optional provider plan codes per billing interval (M707). Per-interval wins; month falls back to the flat refs. */
  provider_plan_refs_by_interval?: Partial<Record<BillingInterval, ProviderRefs>>;
}

export interface CountryPlanPriceConfig {
  default?: Record<string, CountryPlanPriceEntry | undefined>;
  by_country?: Record<string, Record<string, CountryPlanPriceEntry | undefined> | undefined>;
}

function validEntry(e: CountryPlanPriceEntry | undefined): e is CountryPlanPriceEntry {
  return !!e && typeof e === 'object' && typeof e.price === 'number' && e.price > 0;
}

export function resolveCountryPlanPrice(
  config: CountryPlanPriceConfig | null | undefined,
  country: string | null | undefined,
  tier: string,
): CountryPlanPriceEntry | null {
  if (!config || typeof config !== 'object') return null;
  if (country) {
    const perCountry = config.by_country?.[country]?.[tier];
    if (validEntry(perCountry)) return perCountry;
  }
  const dflt = config.default?.[tier];
  if (validEntry(dflt)) return dflt;
  return null;
}

/**
 * The provider plan code to charge for a (tier entry, interval, provider), or null if none is set.
 *
 * Prefers the per-interval code (`provider_plan_refs_by_interval[interval][provider]`). For 'month'
 * only, falls back to the flat `provider_plan_refs[provider]` (the legacy monthly code set). A
 * non-month interval with no per-interval code returns null — the caller refuses the charge, which is
 * what keeps quarterly/annual off until per-interval codes are configured (F18/S12 slice 3/4).
 */
export function resolveProviderPlanRef(
  entry: CountryPlanPriceEntry | null | undefined,
  interval: BillingInterval,
  provider: 'paystack' | 'stripe' | 'flutterwave',
): string | null {
  if (!entry) return null;
  const perInterval = entry.provider_plan_refs_by_interval?.[interval]?.[provider];
  if (typeof perInterval === 'string' && perInterval.trim()) return perInterval.trim();
  if (interval === 'month') {
    const flat = entry.provider_plan_refs?.[provider];
    if (typeof flat === 'string' && flat.trim()) return flat.trim();
  }
  return null;
}
