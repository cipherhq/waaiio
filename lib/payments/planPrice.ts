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
 */

export interface CountryPlanPriceEntry {
  /** Monthly plan price in major currency units (e.g. naira). Positive. */
  price: number;
  /** Optional provider plan codes matching the overridden price (Paystack takes amount from here). */
  provider_plan_refs?: { paystack?: string; stripe?: string; flutterwave?: string };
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
