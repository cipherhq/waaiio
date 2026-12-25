import { describe, it, expect } from 'vitest';
import { calculateFee, resolveCountryFee, type FeeBasis, type FeeConfigSnapshot } from '@/lib/payments/calculateFee';

// M689 (S2) — pure-function coverage of the per-country merchant-sales fee override.
// Proves (a) resolver semantics, (b) calculateFee is byte-identical when no country_fee is set
// (INERT), and (c) the precedence custom > country_fee > category > tier when it is set.

const basis = (over: Partial<FeeBasis> = {}): FeeBasis => ({
  payment_routing: 'platform',
  tier: 'free',
  is_in_trial: false,
  custom_fee_percentage: null,
  custom_fee_flat: null,
  ...over,
});

// Today's snapshot: tiers 3/1.5/1, an ordering category rate, NO country_fee.
const baseSnapshot: FeeConfigSnapshot = {
  pricing_tiers: { free: { feePercentage: 3, feeFlat: 0 }, growth: { feePercentage: 1.5, feeFlat: 0 }, business: { feePercentage: 1, feeFlat: 0 } },
  category_fee_rates: { ordering: { feePercentage: 2 } },
};

describe('resolveCountryFee', () => {
  it('returns null when no config, so callers stay inert', () => {
    expect(resolveCountryFee(null, 'NG', 'free')).toBeNull();
    expect(resolveCountryFee(undefined, 'NG', 'free')).toBeNull();
    expect(resolveCountryFee({}, 'NG', 'free')).toBeNull();
  });
  it('by_country[country][tier] wins over default', () => {
    const cf = { default: { free: 9 }, by_country: { NG: { free: 3.5, growth: 0, business: 0 } } };
    expect(resolveCountryFee(cf, 'NG', 'free')).toBe(3.5);
    expect(resolveCountryFee(cf, 'NG', 'growth')).toBe(0);
    expect(resolveCountryFee(cf, 'NG', 'business')).toBe(0);
  });
  it('falls back to default[tier] for an unlisted country, else null', () => {
    const cf = { default: { free: 9 }, by_country: { NG: { free: 3.5 } } };
    expect(resolveCountryFee(cf, 'US', 'free')).toBe(9);     // default
    expect(resolveCountryFee(cf, 'US', 'growth')).toBeNull(); // no default for growth
    expect(resolveCountryFee(cf, null, 'free')).toBe(9);      // no country → default
  });
});

describe('calculateFee — INERT when no country_fee key (byte-identical to before)', () => {
  it('tier default unchanged', () => {
    expect(calculateFee(100, basis({ tier: 'free' }), null, baseSnapshot).feePercentage).toBe(3);
    expect(calculateFee(100, basis({ tier: 'growth' }), null, baseSnapshot).feePercentage).toBe(1.5);
  });
  it('category rate still wins over tier (today\'s order) when no country fee', () => {
    const r = calculateFee(100, basis({ tier: 'free' }), 'ordering', baseSnapshot);
    expect(r.feePercentage).toBe(2); // category, not tier 3
  });
  it('a basis.country with no country_fee key changes nothing', () => {
    const r = calculateFee(100, basis({ tier: 'free', country: 'NG' }), 'ordering', baseSnapshot);
    expect(r.feePercentage).toBe(2);
  });
  it('custom override still wins', () => {
    const r = calculateFee(100, basis({ tier: 'free', custom_fee_percentage: 5 }), 'ordering', baseSnapshot);
    expect(r.feePercentage).toBe(5);
  });
});

describe('calculateFee — precedence when country_fee IS set (NG 3.5/0/0)', () => {
  const ngSnapshot: FeeConfigSnapshot = {
    ...baseSnapshot,
    country_fee: { by_country: { NG: { free: 3.5, growth: 0, business: 0 } } },
  };
  it('country fee wins over the category rate and tier default', () => {
    expect(calculateFee(1000, basis({ tier: 'free', country: 'NG' }), 'ordering', ngSnapshot).feePercentage).toBe(3.5);
    expect(calculateFee(1000, basis({ tier: 'growth', country: 'NG' }), 'ordering', ngSnapshot).feePercentage).toBe(0);
  });
  it('Pro/Premium NG resolve to 0% → feeTotal 0', () => {
    expect(calculateFee(1000, basis({ tier: 'growth', country: 'NG' }), null, ngSnapshot).feeTotal).toBe(0);
    expect(calculateFee(1000, basis({ tier: 'business', country: 'NG' }), 'ordering', ngSnapshot).feeTotal).toBe(0);
  });
  it('custom override still beats the country fee', () => {
    expect(calculateFee(1000, basis({ tier: 'free', country: 'NG', custom_fee_percentage: 2 }), null, ngSnapshot).feePercentage).toBe(2);
  });
  it('a different country is untouched by the NG entry (no default) → today\'s precedence', () => {
    expect(calculateFee(1000, basis({ tier: 'free', country: 'US' }), 'ordering', ngSnapshot).feePercentage).toBe(2); // category
    expect(calculateFee(1000, basis({ tier: 'free', country: 'US' }), null, ngSnapshot).feePercentage).toBe(3);        // tier
  });
});
