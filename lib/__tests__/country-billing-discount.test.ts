/**
 * F18/S12 (M692) — resolveCountryDiscount: the shared per-country billing-discount resolver used by
 * the public pricing reader (and, later, the quarterly-display and checkout paths). Pure unit tests; no DB.
 *
 * Inertness is the key property: with no config (null/undefined/empty) the resolver returns null,
 * which every reader treats as "use the platform_settings annual/quarterly scalar", so the migration
 * changes nothing until an authorized config save sets a value.
 */
import { describe, it, expect } from 'vitest';
import { resolveCountryDiscount, type CountryDiscountConfig } from '@/lib/payments/billingDiscount';

const CFG: CountryDiscountConfig = {
  default: { annual: 15 },
  by_country: {
    NG: { annual: 10, quarterly: 5 },
    GB: { quarterly: 0 },
  },
};

describe('resolveCountryDiscount', () => {
  it('is inert when no config is set (null/undefined/empty)', () => {
    expect(resolveCountryDiscount(null, 'NG', 'annual')).toBeNull();
    expect(resolveCountryDiscount(undefined, 'NG', 'quarterly')).toBeNull();
    expect(resolveCountryDiscount({}, 'NG', 'annual')).toBeNull();
  });

  it('returns the per-country value when set', () => {
    expect(resolveCountryDiscount(CFG, 'NG', 'annual')).toBe(10);
    expect(resolveCountryDiscount(CFG, 'NG', 'quarterly')).toBe(5);
  });

  it('per-country wins over default for the same interval', () => {
    // default.annual is 15, NG overrides to 10
    expect(resolveCountryDiscount(CFG, 'NG', 'annual')).toBe(10);
  });

  it('falls back to default when the country has no value for that interval', () => {
    // GB has no annual entry, so default.annual (15) applies
    expect(resolveCountryDiscount(CFG, 'GB', 'annual')).toBe(15);
    // no default.quarterly and NG-only quarterly → an unlisted country gets null
    expect(resolveCountryDiscount(CFG, 'US', 'quarterly')).toBeNull();
  });

  it('treats 0 as a valid override (no discount), not as "unset"', () => {
    expect(resolveCountryDiscount(CFG, 'GB', 'quarterly')).toBe(0);
  });

  it('returns null for an interval with no per-country and no default value', () => {
    expect(resolveCountryDiscount({ by_country: { NG: { annual: 10 } } }, 'NG', 'quarterly')).toBeNull();
  });

  it('ignores an out-of-range, non-integer or non-number value (fails closed to the scalar)', () => {
    const bad: CountryDiscountConfig = {
      by_country: {
        NG: {
          annual: 150, // > 100
          // @ts-expect-error intentionally malformed for the guard
          quarterly: 'x',
        },
        GB: { annual: -5 }, // < 0
        FR: { annual: 7.5 }, // fractional, not an integer — rejected at runtime
      },
    };
    expect(resolveCountryDiscount(bad, 'NG', 'annual')).toBeNull();
    expect(resolveCountryDiscount(bad, 'NG', 'quarterly')).toBeNull();
    expect(resolveCountryDiscount(bad, 'GB', 'annual')).toBeNull();
    expect(resolveCountryDiscount(bad, 'FR', 'annual')).toBeNull();
  });

  it('treats a null country as "no per-country value" and uses default only', () => {
    expect(resolveCountryDiscount(CFG, null, 'annual')).toBe(15);
    expect(resolveCountryDiscount(CFG, undefined, 'quarterly')).toBeNull();
  });
});
