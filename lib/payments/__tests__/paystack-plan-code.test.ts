/**
 * expectedPaystackPlanCode: the Paystack plan code the subscribe route would use for a shop's tier
 * and interval (override first, then countries.pricing; month falls back to the legacy flat code).
 * subscription.create links a row only when Paystack's plan code equals this.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ planPrice: null as unknown }));
vi.mock('@/lib/platformSettings', () => ({
  loadPlatformSettings: async () => ({ country_plan_price: h.planPrice }),
}));

import { expectedPaystackPlanCode } from '@/lib/payments/paystack-plan-code';
import type { SupabaseClient } from '@supabase/supabase-js';

function client(country: string | null, pricing: Record<string, unknown> | null): SupabaseClient {
  const rows: Record<string, unknown> = { businesses: country ? { country_code: country } : null, countries: pricing ? { pricing } : null };
  return {
    from: (table: string) => {
      const chain = {
        select: () => chain,
        eq: () => chain,
        maybeSingle: async () => ({ data: rows[table] ?? null, error: null }),
      };
      return chain;
    },
  } as unknown as SupabaseClient;
}

describe('expectedPaystackPlanCode', () => {
  beforeEach(() => { h.planPrice = null; });

  it('month: the countries pricing flat code', async () => {
    const c = client('NG', { growth: { price: 10, provider_plan_refs: { paystack: ' PLN_g ' } } });
    expect(await expectedPaystackPlanCode(c, 'b', 'growth', 'month')).toBe('PLN_g');
  });

  it('month: falls back to the legacy paystack_plan_code, as subscribe does', async () => {
    const c = client('NG', { growth: { price: 10, paystack_plan_code: 'PLN_legacy' } });
    expect(await expectedPaystackPlanCode(c, 'b', 'growth', 'month')).toBe('PLN_legacy');
  });

  it("an override's code wins over the countries pricing", async () => {
    h.planPrice = { by_country: { NG: { growth: { price: 12, provider_plan_refs: { paystack: 'PLN_override' } } } } };
    const c = client('NG', { growth: { price: 10, provider_plan_refs: { paystack: 'PLN_g' } } });
    expect(await expectedPaystackPlanCode(c, 'b', 'growth', 'month')).toBe('PLN_override');
  });

  it('a non-month term uses its per-interval code only', async () => {
    const c = client('NG', { growth: { price: 10, provider_plan_refs: { paystack: 'PLN_g' }, provider_plan_refs_by_interval: { quarter: { paystack: 'PLN_q' } } } });
    expect(await expectedPaystackPlanCode(c, 'b', 'growth', 'quarter')).toBe('PLN_q');
    expect(await expectedPaystackPlanCode(c, 'b', 'growth', 'year')).toBeNull();
  });

  it('another tier resolves to its own code', async () => {
    const c = client('NG', { growth: { price: 10, provider_plan_refs: { paystack: 'PLN_g' } }, business: { price: 20, provider_plan_refs: { paystack: 'PLN_b' } } });
    expect(await expectedPaystackPlanCode(c, 'b', 'business', 'month')).toBe('PLN_b');
  });

  it('null when the shop, its country pricing, the tier or a code is missing', async () => {
    expect(await expectedPaystackPlanCode(client(null, null), 'b', 'growth', 'month')).toBeNull();
    expect(await expectedPaystackPlanCode(client('NG', null), 'b', 'growth', 'month')).toBeNull();
    expect(await expectedPaystackPlanCode(client('NG', { business: { price: 1 } }), 'b', 'growth', 'month')).toBeNull();
    expect(await expectedPaystackPlanCode(client('NG', { growth: { price: 10 } }), 'b', 'growth', 'month')).toBeNull();
  });
});
