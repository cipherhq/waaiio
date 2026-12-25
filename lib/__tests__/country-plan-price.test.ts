/**
 * F1 (M691) — resolveCountryPlanPrice: the shared per-country plan-price resolver used by checkout,
 * the renewal/verify price authority and the public pricing page. Pure unit tests; no DB.
 *
 * Inertness is the key property: with no config (null/undefined/empty) the resolver returns null,
 * which every reader treats as "use today's countries.pricing price", so the migration changes
 * nothing until an authorized config save sets a value.
 */
import { describe, it, expect } from 'vitest';
import { resolveCountryPlanPrice, type CountryPlanPriceConfig } from '@/lib/payments/planPrice';

const NG: CountryPlanPriceConfig = {
  default: { growth: { price: 10000 } },
  by_country: {
    NG: {
      growth: { price: 18999, provider_plan_refs: { paystack: 'PLN_ng_growth_m' } },
      business: { price: 47999 },
    },
  },
};

describe('resolveCountryPlanPrice', () => {
  it('is inert when no config is set (null/undefined/empty)', () => {
    expect(resolveCountryPlanPrice(null, 'NG', 'growth')).toBeNull();
    expect(resolveCountryPlanPrice(undefined, 'NG', 'growth')).toBeNull();
    expect(resolveCountryPlanPrice({}, 'NG', 'growth')).toBeNull();
  });

  it('returns the per-country entry when set (price + provider refs)', () => {
    const r = resolveCountryPlanPrice(NG, 'NG', 'growth');
    expect(r).toEqual({ price: 18999, provider_plan_refs: { paystack: 'PLN_ng_growth_m' } });
  });

  it('per-country wins over default for the same tier', () => {
    expect(resolveCountryPlanPrice(NG, 'NG', 'growth')?.price).toBe(18999);
  });

  it('falls back to default when the country has no entry for that tier', () => {
    // GB has no by_country entry, so default.growth applies
    expect(resolveCountryPlanPrice(NG, 'GB', 'growth')?.price).toBe(10000);
    // NG has no default/by_country entry for a tier not listed → null
    expect(resolveCountryPlanPrice(NG, 'NG', 'free')).toBeNull();
  });

  it('returns null for an unknown tier with no default', () => {
    expect(resolveCountryPlanPrice(NG, 'GB', 'business')).toBeNull();
  });

  it('ignores an entry with a missing or non-positive price (fails closed to today\'s price)', () => {
    const bad: CountryPlanPriceConfig = {
      by_country: {
        NG: {
          growth: { price: 0 },
          // @ts-expect-error intentionally malformed for the guard
          business: { price: 'x' },
        },
      },
    };
    expect(resolveCountryPlanPrice(bad, 'NG', 'growth')).toBeNull();
    expect(resolveCountryPlanPrice(bad, 'NG', 'business')).toBeNull();
  });

  it('treats a null country as "no per-country entry" and uses default only', () => {
    expect(resolveCountryPlanPrice(NG, null, 'growth')?.price).toBe(10000);
    expect(resolveCountryPlanPrice(NG, undefined, 'business')).toBeNull();
  });
});
