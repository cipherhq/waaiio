/**
 * Behavioural route tests for /api/onboarding/subscribe — F18/S12 slice 5 (purchase-open).
 *
 * Proves the billing-interval gate and per-interval provider-code selection at the real subscribe
 * handler: a non-month interval is accepted only where the country enables it; an unknown interval is
 * refused; Flutterwave refuses a non-month subscribe for the RIGHT reason (its per-interval plan ref is
 * null — the same entry still resolves a month ref), its durable-intent machinery untouched; and the
 * monthly path is byte-for-byte unchanged. The gate (isIntervalEnabled) and the plan-ref resolver
 * (resolveProviderPlanRef) run real; the gateway resolver, platform settings and the expected-price
 * helper are stubbed so the test drives the wiring, not the network. Amounts are synthetic.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { CountryIntervalsConfig } from '@/lib/payments/billingInterval';

const state = vi.hoisted(() => ({
  userId: 'u-1',
  businessId: 'b-1',
  gateway: 'paystack' as 'paystack' | 'flutterwave' | 'stripe',
  currency: 'NGN',
  pricing: null as Record<string, unknown> | null,
  intervals: null as CountryIntervalsConfig | null,
  expectedAmountMinor: 14_399_000,
  lastFetchBody: null as Record<string, unknown> | null,
}));

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: state.userId } }, error: null }) },
    from: (table: string) => {
      if (table === 'businesses') {
        return { select: () => ({ eq: () => ({ single: async () => ({ data: { id: state.businessId, owner_id: state.userId, country_code: 'NG' }, error: null }) }) }) };
      }
      if (table === 'profiles') {
        return { select: () => ({ eq: () => ({ single: async () => ({ data: { email: 'merchant@example.com', phone: '+2348000000000' }, error: null }) }) }) };
      }
      throw new Error(`unexpected server table ${table}`);
    },
  }),
}));

vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    from: (table: string) => {
      if (table === 'countries') {
        return { select: () => ({ eq: () => ({ eq: () => ({ single: async () => (state.pricing ? { data: { pricing: state.pricing }, error: null } : { data: null, error: { message: 'no rows' } }) }) }) }) };
      }
      throw new Error(`unexpected service table ${table}`);
    },
    rpc: async () => ({ data: null, error: null }),
  }),
}));

vi.mock('@/lib/payments/gateway-resolver', () => ({
  resolveBusinessGateway: async () => ({ gateway: state.gateway, currency: state.currency }),
}));

vi.mock('@/lib/platformSettings', () => ({
  loadPlatformSettings: async () => ({
    country_plan_price: null,
    country_discount: null,
    country_intervals: state.intervals,
    annual_discount_percentage: 20,
    quarterly_discount_percentage: 5,
  }),
}));

vi.mock('@/lib/payments/subscription-expected-price', () => ({
  resolveExpectedPlanPrice: async () => ({ ok: true, amountMinor: state.expectedAmountMinor, currency: state.currency }),
}));

import { POST } from '@/app/api/onboarding/subscribe/route';

function subscribe(billing_interval?: string) {
  return POST(new NextRequest('http://localhost/api/onboarding/subscribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ business_id: state.businessId, plan: 'growth', ...(billing_interval ? { billing_interval } : {}) }),
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  // Route only checks truthiness; build the values at runtime so no secret-shaped literal is committed.
  process.env.PAYSTACK_SECRET_KEY = ['test', 'paystack', 'key'].join('-');
  process.env.FLUTTERWAVE_SECRET_KEY = ['test', 'flutterwave', 'key'].join('-');
  state.gateway = 'paystack';
  state.currency = 'NGN';
  state.intervals = null; // month-only by default
  state.pricing = { growth: { price: 14999, provider_plan_refs: { paystack: 'PLN_month', flutterwave: 'FLW_month' } } };
  state.expectedAmountMinor = 14_399_000;
  state.lastFetchBody = null;
});

function stubPaystackInit() {
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: { body?: string }) => {
    state.lastFetchBody = init?.body ? JSON.parse(init.body) : null;
    return { json: async () => ({ status: true, data: { authorization_url: 'https://paystack/checkout', reference: 'ref_1' } }) };
  }));
}

describe('subscribe route — F18/S12 slice 5 billing-interval gate', () => {
  it('refuses a non-month interval the country does not enable (gate)', async () => {
    state.intervals = null; // NG not enabled → month-only
    const res = await subscribe('year');
    expect(res.status).toBe(400);
    expect((await res.json()).message).toMatch(/only monthly/i);
  });

  it('refuses an unknown interval', async () => {
    state.intervals = { by_country: { NG: ['year'] } };
    const res = await subscribe('decade');
    expect(res.status).toBe(400);
    expect((await res.json()).message).toMatch(/only monthly/i);
  });

  it('monthly subscribe is unchanged: flat amount and month metadata reach the provider', async () => {
    stubPaystackInit();
    const res = await subscribe('month');
    expect(res.status).toBe(200);
    expect(state.lastFetchBody).toMatchObject({
      plan: 'PLN_month',
      amount: 14999 * 100, // byte-for-byte: monthlyPrice * 100, not the interval helper
      metadata: expect.objectContaining({ billing_interval: 'month' }),
    });
  });

  it('accepts an enabled non-month interval and selects the per-interval Paystack code + amount', async () => {
    state.intervals = { by_country: { NG: ['year'] } };
    state.pricing = {
      growth: {
        price: 14999,
        provider_plan_refs: { paystack: 'PLN_month' },
        provider_plan_refs_by_interval: { year: { paystack: 'PLN_year' } },
      },
    };
    stubPaystackInit();
    const res = await subscribe('year');
    expect(res.status).toBe(200);
    expect(state.lastFetchBody).toMatchObject({
      plan: 'PLN_year',
      amount: 14_399_000, // the server-recomputed interval amount, not month × 100
      metadata: expect.objectContaining({ billing_interval: 'year', expected_amount_minor: 14_399_000 }),
    });
  });

  it('Flutterwave refuses a non-month subscribe for the RIGHT reason (per-interval plan ref is null)', async () => {
    state.gateway = 'flutterwave';
    state.intervals = { by_country: { NG: ['year'] } }; // year enabled, so it passes the gate
    // Entry has a flat (month) Flutterwave ref but NO per-interval year ref.
    state.pricing = {
      growth: { price: 14999, provider_plan_refs: { flutterwave: 'FLW_month' } },
    };
    const res = await subscribe('year');
    expect(res.status).toBe(503);
    expect((await res.json()).message).toMatch(/not configured/i);

    // Right reason, not by accident: the SAME entry resolves a non-null Flutterwave ref for month,
    // so the refusal is specifically the null per-interval year ref — not a missing Flutterwave ref.
    const { resolveProviderPlanRef } = await import('@/lib/payments/planPrice');
    const entry = { price: 14999, provider_plan_refs: { flutterwave: 'FLW_month' } };
    expect(resolveProviderPlanRef(entry, 'year', 'flutterwave')).toBeNull();
    expect(resolveProviderPlanRef(entry, 'month', 'flutterwave')).toBe('FLW_month');
  });
});
