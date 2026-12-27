/**
 * Behavioural route tests: /api/onboarding/verify checks a Paystack plan
 * payment against the server-side plan price (countries.pricing[plan].price,
 * country currency) before any subscription row is written or the paid
 * activation RPC runs. Imports the real handler and the real price helper;
 * Supabase and the Paystack verify call are stubbed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({
  userId: '11111111-1111-4111-8111-111111111111',
  businessId: '22222222-2222-4222-8222-222222222222',
  subscriptionId: '33333333-3333-4333-8333-333333333333',
  paymentId: '44444444-4444-4444-8444-444444444444',
  configId: '55555555-5555-4555-8555-555555555555',
  authFrom: vi.fn(),
  serviceFrom: vi.fn(),
  rpc: vi.fn(),
  finalize: vi.fn(),
  // fake DB state
  pricing: { growth: { price: 14999 }, business: { price: 39999 } } as Record<string, unknown> | null,
  countryCurrency: 'NGN',
  countryGateway: 'paystack',
  subscription: null as null | { id: string; status: string; plan: string },
  evidenceRefs: new Set<string>(),
  upserts: [] as Record<string, unknown>[],
  evidenceInserts: [] as Record<string, unknown>[],
  businessUpdates: [] as Record<string, unknown>[],
  countriesQueried: 0,
}));

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: state.userId } }, error: null }) },
    from: (...args: unknown[]) => state.authFrom(...args),
  }),
}));
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    from: (...args: unknown[]) => state.serviceFrom(...args),
    rpc: (...args: unknown[]) => state.rpc(...args),
  }),
}));
vi.mock('@/lib/onboarding/finalize', () => ({
  finalizeOnboarding: (...args: unknown[]) => state.finalize(...args),
}));

import { POST } from '@/app/api/onboarding/verify/route';

type Result = { data?: unknown; error?: unknown };

function chain(resolveResult: (cols: string, filters: Record<string, unknown>) => Result) {
  let cols = '';
  const filters: Record<string, unknown> = {};
  const q = {
    select: (c?: string) => { cols = c ?? ''; return q; },
    eq: (column: string, value: unknown) => { filters[column] = value; return q; },
    lte: () => q,
    order: () => q,
    limit: () => q,
    single: async () => resolveResult(cols, filters),
    maybeSingle: async () => resolveResult(cols, filters),
    then: (resolve: (value: Result) => unknown, reject?: (reason: unknown) => unknown) =>
      Promise.resolve(resolveResult(cols, filters)).then(resolve, reject),
  };
  return q;
}

function setupFakes() {
  state.finalize.mockResolvedValue(undefined);
  state.authFrom.mockImplementation((table: string) => {
    expect(table).toBe('businesses');
    return chain(() => ({
      data: { owner_id: state.userId, subscription_tier: state.subscription?.status === 'active' ? 'growth' : 'free', wa_method: 'shared', assigned_channel_id: 'ch-1' },
      error: null,
    }));
  });

  state.serviceFrom.mockImplementation((table: string) => {
    if (table === 'countries') {
      state.countriesQueried += 1;
      return chain((cols, filters) => {
        expect(filters.code).toBe('NG');
        if (cols.includes('pricing')) {
          return state.pricing ? { data: { pricing: state.pricing }, error: null } : { data: null, error: { message: 'no rows' } };
        }
        return { data: { payment_gateway: state.countryGateway, currency_code: state.countryCurrency }, error: null };
      });
    }
    if (table === 'business_capabilities') {
      return chain(() => ({ data: [{ capability: 'payment', is_enabled: true }], error: null }));
    }
    if (table === 'subscriptions') {
      return {
        select: () => chain(() => state.subscription
          ? { data: state.subscription, error: null }
          : { data: null, error: { code: 'PGRST116', message: 'no rows' } }),
        upsert: (values: Record<string, unknown>) => {
          state.upserts.push(values);
          state.subscription = { id: state.subscriptionId, status: 'pending', plan: values.plan as string };
          return chain(() => ({ data: { id: state.subscriptionId }, error: null }));
        },
      };
    }
    if (table === 'platform_config_versions') {
      return chain(() => ({ data: { id: state.configId }, error: null }));
    }
    if (table === 'subscription_payments') {
      return {
        insert: (values: Record<string, unknown>) => {
          const ref = values.provider_reference as string;
          if (state.evidenceRefs.has(ref)) {
            return chain(() => ({ data: null, error: { code: '23505', message: 'duplicate key' } }));
          }
          state.evidenceRefs.add(ref);
          state.evidenceInserts.push(values);
          return chain(() => ({ data: { id: state.paymentId }, error: null }));
        },
        select: () => chain(() => ({ data: { id: state.paymentId }, error: null })),
      };
    }
    if (table === 'businesses') {
      return {
        select: (c?: string) => chain(() => {
          if (c === 'country_code') return { data: { country_code: 'NG' }, error: null };
          if (c === 'status') return { data: { status: 'active' }, error: null };
          return { data: { bot_code: 'TESTBIZ', slug: 'testbiz' }, error: null };
        }),
        update: (values: Record<string, unknown>) => {
          state.businessUpdates.push(values);
          const q = chain(() => ({ data: [{ id: state.businessId, status: 'active' }], error: null }));
          return q;
        },
      };
    }
    if (table === 'admin_onboarding_invites') {
      return chain(() => ({ data: null, error: null }));
    }
    throw new Error(`Unexpected service table: ${table}`);
  });

  state.rpc.mockImplementation(async (fn: string, args: Record<string, unknown>) => {
    if (fn === 'activate_paid_subscription') {
      expect(args).toEqual({ p_payment_id: state.paymentId });
      const idempotent = state.subscription?.status === 'active';
      if (state.subscription) state.subscription.status = 'active';
      return { data: { activated: true, allowance_granted: true, ...(idempotent ? { idempotent: true } : {}) }, error: null };
    }
    return { data: null, error: null };
  });
}

function stubPaystack(overrides: { amount?: number; currency?: string; billing_interval?: string; plan?: string } = {}) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    expect(String(url)).toContain('https://api.paystack.co/transaction/verify/');
    return {
      json: async () => ({
        data: {
          status: 'success',
          amount: overrides.amount ?? 1_499_900,
          currency: overrides.currency ?? 'NGN',
          paid_at: '2026-10-01T03:00:00.000Z',
          created_at: '2026-10-01T02:59:00.000Z',
          metadata: {
            type: 'whatsapp_subscription',
            business_id: state.businessId,
            plan: overrides.plan ?? 'growth',
            billing_interval: overrides.billing_interval ?? 'month',
          },
        },
      }),
    };
  }));
}

function verify(reference: string) {
  return POST(new NextRequest('http://localhost/api/onboarding/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reference }),
  }));
}

function expectNoActivation() {
  expect(state.rpc).not.toHaveBeenCalled();
  expect(state.upserts).toEqual([]);
  expect(state.evidenceInserts).toEqual([]);
  expect(state.businessUpdates).toEqual([]);
  expect(state.finalize).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.stubEnv('ENABLE_CHANNEL_ALLOCATION_OPERATIONS', 'true');
  process.env.PAYSTACK_SECRET_KEY = 'test-paystack-key';
  state.pricing = { growth: { price: 14999 }, business: { price: 39999 } };
  state.countryCurrency = 'NGN';
  state.countryGateway = 'paystack';
  state.subscription = null;
  state.evidenceRefs = new Set();
  state.upserts = [];
  state.evidenceInserts = [];
  state.businessUpdates = [];
  state.countriesQueried = 0;
  setupFakes();
});

describe('onboarding verify: Paystack plan payment must match the server plan price', () => {
  it('rejects an underpaid amount and changes nothing (activation RPC not called)', async () => {
    stubPaystack({ amount: 100 }); // 1 NGN for a 14,999 NGN plan
    const res = await verify('ref-underpay');
    const body = await res.json();
    expect(res.status).toBe(400);
    expect(body.reason).toBe('amount_mismatch');
    expectNoActivation();
  });

  it('rejects an overpaid / off-by-one amount as well (exact match required)', async () => {
    stubPaystack({ amount: 1_499_901 });
    const res = await verify('ref-off-by-one');
    expect(res.status).toBe(400);
    expect((await res.json()).reason).toBe('amount_mismatch');
    expectNoActivation();
  });

  it('rejects a lower-plan price paid for a higher plan', async () => {
    stubPaystack({ amount: 1_499_900, plan: 'business' }); // growth price, business plan
    const res = await verify('ref-plan-swap');
    expect(res.status).toBe(400);
    expect((await res.json()).reason).toBe('amount_mismatch');
    expectNoActivation();
  });

  it('rejects the wrong currency even when the number matches', async () => {
    stubPaystack({ amount: 1_499_900, currency: 'GHS' });
    const res = await verify('ref-wrong-currency');
    const body = await res.json();
    expect(res.status).toBe(400);
    expect(body.reason).toBe('currency_mismatch');
    expectNoActivation();
  });

  it('fails closed when the plan price cannot be read', async () => {
    state.pricing = null;
    stubPaystack();
    const res = await verify('ref-no-pricing');
    expect(res.status).toBe(503);
    expectNoActivation();
  });

  it('activates when the exact plan price and currency are paid', async () => {
    stubPaystack();
    const res = await verify('ref-exact');
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body).toMatchObject({ status: 'success', plan: 'growth', messaging_allowance_status: 'granted' });
    expect(state.rpc).toHaveBeenCalledWith('activate_paid_subscription', { p_payment_id: state.paymentId });
    expect(state.upserts).toHaveLength(1);
    expect(state.upserts[0]).toMatchObject({ plan: 'growth', status: 'pending', amount: 14999, currency: 'NGN', gateway: 'paystack' });
    expect(state.evidenceInserts[0]).toMatchObject({ amount: 1_499_900, currency: 'NGN', plan: 'growth' });
    expect(state.businessUpdates).toContainEqual({ status: 'active' });
  });

  it('activates the higher plan at its exact price (legitimate upgrade price)', async () => {
    stubPaystack({ amount: 3_999_900, plan: 'business' });
    const res = await verify('ref-business');
    expect(res.status).toBe(200);
    expect(state.upserts[0]).toMatchObject({ plan: 'business', amount: 39999, currency: 'NGN' });
  });

  it('is idempotent on a repeat verify of the same reference', async () => {
    stubPaystack();
    const first = await verify('ref-repeat');
    expect(first.status).toBe(200);
    const second = await verify('ref-repeat');
    expect(second.status).toBe(200);
    expect((await second.json()).status).toBe('success');
    // One subscription upsert and one evidence row; the replay reuses both.
    expect(state.upserts).toHaveLength(1);
    expect(state.evidenceInserts).toHaveLength(1);
    expect(state.rpc.mock.calls.filter(c => c[0] === 'activate_paid_subscription')).toHaveLength(2);
  });

  // ── F18/S12 slice 5: non-month terms are accepted at the server-recomputed interval price ──
  // Synthetic amounts; the fallback annual discount here is 20%, so the annual price is
  // floor(month × 12 × (100 − 20) / 100) × 100 kobo. These assert the FORMULA, not any live figure.
  const ANNUAL_DISCOUNTED_MINOR = Math.floor(14999 * 12 * (100 - 20) / 100) * 100; // 14,399,000
  const ANNUAL_UNDISCOUNTED_MINOR = 14999 * 12 * 100; // 17,998,800 — month × 12, no discount

  it('accepts a yearly payment at the server-recomputed annual price and records the interval + term', async () => {
    stubPaystack({ amount: ANNUAL_DISCOUNTED_MINOR, billing_interval: 'year' });
    const res = await verify('ref-annual-ok');
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.status).toBe('success');
    expect(state.evidenceInserts[0]).toMatchObject({ amount: ANNUAL_DISCOUNTED_MINOR, billing_interval: 'year' });
    // Interval-correct term end: +12 calendar months from the provider paid_at (2026-10-01 → 2027-10-01).
    expect(String(state.evidenceInserts[0].period_end).slice(0, 10)).toBe('2027-10-01');
    expect(state.upserts[0]).toMatchObject({ billing_interval: 'year' });
  });

  it('rejects a yearly payment at the undiscounted amount — the recompute governs, not the paid figure', async () => {
    stubPaystack({ amount: ANNUAL_UNDISCOUNTED_MINOR, billing_interval: 'year' });
    const res = await verify('ref-annual-wrong');
    expect(res.status).toBe(400);
    expect((await res.json()).reason).toBe('amount_mismatch');
    expectNoActivation();
  });

  it('ignores a forged expected_amount_minor in metadata — the server recompute still governs (A17)', async () => {
    // The payment underpays (undiscounted) but carries a forged metadata price-lock equal to what it paid.
    // Verify must never trust that field; the recomputed discounted price is the authority, so it refuses.
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      expect(String(url)).toContain('https://api.paystack.co/transaction/verify/');
      return {
        json: async () => ({
          data: {
            status: 'success',
            amount: ANNUAL_UNDISCOUNTED_MINOR,
            currency: 'NGN',
            paid_at: '2026-10-01T03:00:00.000Z',
            created_at: '2026-10-01T02:59:00.000Z',
            metadata: {
              type: 'whatsapp_subscription',
              business_id: state.businessId,
              plan: 'growth',
              billing_interval: 'year',
              expected_amount_minor: String(ANNUAL_UNDISCOUNTED_MINOR), // forged to "justify" the underpayment
            },
          },
        }),
      };
    }));
    const res = await verify('ref-annual-forged');
    expect(res.status).toBe(400);
    expect((await res.json()).reason).toBe('amount_mismatch');
    expectNoActivation();
  });

  it('monthly billing is unchanged: the fixed 30-day term and month interval still apply', async () => {
    stubPaystack({ amount: 1_499_900, billing_interval: 'month' });
    const res = await verify('ref-month-unchanged');
    expect(res.status).toBe(200);
    expect(state.evidenceInserts[0]).toMatchObject({ amount: 1_499_900, billing_interval: 'month' });
    // +30 days from paid_at 2026-10-01 → 2026-10-31 (byte-for-byte with the pre-slice behaviour).
    expect(String(state.evidenceInserts[0].period_end).slice(0, 10)).toBe('2026-10-31');
  });

  it('Stripe path is unchanged: no regional price lookup for cs_ sessions', async () => {
    process.env.STRIPE_SECRET_KEY = 'sk_test_fixture';
    vi.stubGlobal('fetch', vi.fn(async () => ({
      json: async () => ({
        payment_status: 'paid',
        amount_total: 2900,
        currency: 'usd',
        created: 1_759_287_600,
        metadata: { type: 'whatsapp_subscription', business_id: state.businessId, plan: 'growth', billing_interval: 'month' },
      }),
    })));
    const res = await verify('cs_test_fixture');
    expect(res.status).toBe(200);
    expect(state.countriesQueried).toBe(0);
  });

  // NG free-interval reset: the free-tier upsert keys on business_id, so a business that previously held
  // a paid quarter/year subscription must not keep that stale interval on its now-free row. The free write
  // forces billing_interval back to the 'month' default.
  it('free plan resets billing_interval to month (no stale quarter/year carried over)', async () => {
    const res = await POST(new NextRequest('http://localhost/api/onboarding/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ business_id: state.businessId, plan: 'free' }),
    }));
    expect(res.status).toBe(200);
    expect(state.upserts).toHaveLength(1);
    expect(state.upserts[0]).toMatchObject({ plan: 'free', status: 'active', gateway: null, billing_interval: 'month' });
    expect(state.evidenceInserts).toEqual([]); // free plan records no payment evidence
  });
});
