/**
 * S12(e) (M707) — resolveProviderPlanRef: the provider plan code for a (tier entry, interval,
 * provider), used so a quarterly/annual checkout picks the plan code that charges the right amount on
 * the right cadence. Pure unit tests; no DB.
 *
 * Inertness is the key property: with no per-interval code set, a NON-month interval resolves to null,
 * which the caller (the gated payment paths in slice 4) treats as "no code → refuse". Month falls back
 * to the legacy flat `provider_plan_refs`, so monthly checkout is unchanged. Until a config save sets
 * per-interval codes, every quarterly/annual charge is refused for want of a code.
 */
import { describe, it, expect } from 'vitest';
import { resolveProviderPlanRef, type CountryPlanPriceEntry } from '@/lib/payments/planPrice';

const entry: CountryPlanPriceEntry = {
  price: 18999,
  provider_plan_refs: { paystack: 'PLN_flat_month', stripe: 'price_flat_month' },
  provider_plan_refs_by_interval: {
    quarter: { paystack: 'PLN_q', stripe: 'price_q' },
    year: { paystack: 'PLN_y' },
    month: { paystack: 'PLN_month_explicit' },
  },
};

describe('resolveProviderPlanRef', () => {
  it('returns null for a null/undefined entry', () => {
    expect(resolveProviderPlanRef(null, 'month', 'paystack')).toBeNull();
    expect(resolveProviderPlanRef(undefined, 'quarter', 'paystack')).toBeNull();
  });

  it('prefers the per-interval code when present', () => {
    expect(resolveProviderPlanRef(entry, 'quarter', 'paystack')).toBe('PLN_q');
    expect(resolveProviderPlanRef(entry, 'quarter', 'stripe')).toBe('price_q');
    expect(resolveProviderPlanRef(entry, 'year', 'paystack')).toBe('PLN_y');
  });

  it('for month, an explicit per-interval code wins over the flat refs', () => {
    expect(resolveProviderPlanRef(entry, 'month', 'paystack')).toBe('PLN_month_explicit');
  });

  it('for month, falls back to the flat provider_plan_refs when no per-interval code is set', () => {
    const monthFlat: CountryPlanPriceEntry = {
      price: 18999,
      provider_plan_refs: { paystack: 'PLN_flat_month', stripe: 'price_flat_month' },
    };
    expect(resolveProviderPlanRef(monthFlat, 'month', 'paystack')).toBe('PLN_flat_month');
    expect(resolveProviderPlanRef(monthFlat, 'month', 'stripe')).toBe('price_flat_month');
  });

  it('INERT: a non-month interval with no per-interval code is null (never the flat month code)', () => {
    const monthOnly: CountryPlanPriceEntry = {
      price: 18999,
      provider_plan_refs: { paystack: 'PLN_flat_month' },
    };
    // The flat refs are the MONTHLY code — they must never be reused for quarter/year.
    expect(resolveProviderPlanRef(monthOnly, 'quarter', 'paystack')).toBeNull();
    expect(resolveProviderPlanRef(monthOnly, 'year', 'paystack')).toBeNull();
    // And with no codes at all, every interval is null.
    const bare: CountryPlanPriceEntry = { price: 18999 };
    expect(resolveProviderPlanRef(bare, 'month', 'paystack')).toBeNull();
    expect(resolveProviderPlanRef(bare, 'quarter', 'paystack')).toBeNull();
    expect(resolveProviderPlanRef(bare, 'year', 'stripe')).toBeNull();
  });

  it('returns null for a provider with no code at that interval', () => {
    // year has only paystack set
    expect(resolveProviderPlanRef(entry, 'year', 'stripe')).toBeNull();
    expect(resolveProviderPlanRef(entry, 'year', 'flutterwave')).toBeNull();
  });

  it('trims and treats a blank code as absent', () => {
    const blank: CountryPlanPriceEntry = {
      price: 18999,
      provider_plan_refs: { paystack: '  ' },
      provider_plan_refs_by_interval: { quarter: { paystack: '  PLN_trim  ' }, year: { paystack: '' } },
    };
    expect(resolveProviderPlanRef(blank, 'quarter', 'paystack')).toBe('PLN_trim');
    expect(resolveProviderPlanRef(blank, 'year', 'paystack')).toBeNull();
    expect(resolveProviderPlanRef(blank, 'month', 'paystack')).toBeNull(); // blank flat code → absent
  });
});
