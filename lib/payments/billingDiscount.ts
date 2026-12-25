/**
 * Shared per-country billing-discount resolver (Nigeria pricing build, requirements F18/S12).
 *
 * The prepaid-plan discounts live in two platform_settings scalars by default:
 *   - `annual_discount_percentage` (seeded 20, M216) — the yearly discount,
 *   - `quarterly_discount_percentage` (seeded 5, M692) — the every-3-months discount.
 * M692 adds an optional `country_discount` key to the versioned commercial config that can override,
 * per interval, either scalar — globally (`default`) and/or per country (`by_country`) — so another
 * country can differ later without code (B5). Shape:
 *   { default?: { annual?: <0-100>, quarterly?: <0-100> },
 *     by_country?: { "XX": { "annual": <0-100>, "quarterly": <0-100> }, ... } }  // XX + values illustrative only
 *
 * Resolution: for (country, interval) take the per-country value if set and valid, else the global
 * `default` value if set and valid, else NULL. NULL means "no override — use the platform_settings
 * scalar for that interval exactly", so every path is inert until an authorized config save sets a
 * value. This resolver returns only the override; the caller supplies the scalar default, e.g.
 * `resolveCountryDiscount(cfg, country, 'annual') ?? snapshot.annual_discount_percentage`.
 *
 * A value is valid only when it is an integer in [0, 100] (0 means "no discount", a legitimate
 * override). Anything else — non-number, non-integer, out of range — is treated as unset, so a bad
 * override fails closed to the default/scalar rather than guessing a discount.
 */

export type BillingDiscountInterval = 'annual' | 'quarterly';

export interface CountryDiscountEntry {
  /** Yearly discount percentage, integer 0–100. */
  annual?: number;
  /** Every-3-months discount percentage, integer 0–100. */
  quarterly?: number;
}

export interface CountryDiscountConfig {
  default?: CountryDiscountEntry;
  by_country?: Record<string, CountryDiscountEntry | undefined>;
}

function validPct(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 100;
}

export function resolveCountryDiscount(
  config: CountryDiscountConfig | null | undefined,
  country: string | null | undefined,
  interval: BillingDiscountInterval,
): number | null {
  if (!config || typeof config !== 'object') return null;
  if (country) {
    const v = config.by_country?.[country]?.[interval];
    if (validPct(v)) return v;
  }
  const d = config.default?.[interval];
  if (validPct(d)) return d;
  return null;
}
