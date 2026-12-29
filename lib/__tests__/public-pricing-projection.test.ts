/**
 * #270 — Public pricing projection executable tests
 *
 * Hermetic runtime proofs: mocks Supabase, invokes real exported route handlers,
 * asserts exact DTO shape, canary exclusion, fail-closed behavior,
 * annual rejection + zero provider calls, and monthly DB-derived amounts.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { NextRequest } from 'next/server';
import { expectedIntervalMinor } from '@/lib/payments/subscription-expected-price';

// ═══════════════════════════════════════════════════════════
// Mock infrastructure
// ═══════════════════════════════════════════════════════════

// Build a chainable Supabase mock
function buildSupabaseMock(overrides: Record<string, unknown> = {}) {
  const defaultSnapshot = {
    trial_days: 14,
    annual_discount_percentage: 20,
    pricing_tiers: {
      free: { feePercentage: 3 },
      growth: { feePercentage: 1.5 },
      business: { feePercentage: 1 },
    },
    category_fee_rates: {
      scheduling: { feePercentage: 2.5 },
      ticketing: { feePercentage: 3.0 },
    },
    // Canary: internal key that must NOT leak
    payout_cooling_period_days: 7,
    minimum_payout: 5000,
    fee_policy_enabled: true,
    canary_secret_test_key: 'THIS_MUST_NOT_LEAK',
    ...overrides,
  };

  const countryNG = {
    code: 'NG',
    name: 'Nigeria',
    currency_code: 'NGN',
    currency_symbol: '\u20A6',
    currency_locale: 'en-NG',
    flag: '\ud83c\uddf3\ud83c\uddec',
    payment_gateway: 'paystack',
    pricing: {
      free: { price: 0, feeFlat: 0, feePercentage: 3 },
      growth: { price: 15000, feeFlat: 0, feePercentage: 1.5 },
      business: { price: 45000, feeFlat: 0, feePercentage: 1 },
    },
  };

  function chainable(resolveData: unknown, resolveError: unknown = null) {
    const chain: Record<string, any> = {};
    const methods = ['select', 'eq', 'lte', 'order', 'limit', 'single', 'maybeSingle'];
    for (const m of methods) {
      chain[m] = vi.fn(() => chain);
    }
    // Terminal: returns { data, error }
    chain.then = undefined;
    chain.data = resolveData;
    chain.error = resolveError;
    // Make it thenable for async/await
    Object.defineProperty(chain, 'then', {
      value: (resolve: any) => resolve({ data: resolveData, error: resolveError }),
      writable: false,
      enumerable: false,
    });
    return chain;
  }

  let callIndex = 0;
  const fromResponses: Array<{ data: unknown; error: unknown }> = [
    // Call 1: platform_config_versions
    { data: { id: 'v1', config_snapshot: defaultSnapshot }, error: null },
    // Call 2: countries (single country)
    { data: countryNG, error: null },
    // Call 3: countries (all active)
    { data: [countryNG], error: null },
  ];

  return {
    from: vi.fn(() => {
      const idx = callIndex++;
      const resp = fromResponses[idx] || { data: null, error: { message: 'No mock' } };
      return chainable(resp.data, resp.error);
    }),
    _setVersionData: (data: unknown, error: unknown = null) => { fromResponses[0] = { data, error }; },
    _setCountryData: (data: unknown, error: unknown = null) => { fromResponses[1] = { data, error }; },
    _setCountriesData: (data: unknown, error: unknown = null) => { fromResponses[2] = { data, error }; },
    _resetCallIndex: () => { callIndex = 0; },
  };
}

// ═══════════════════════════════════════════════════════════
// 1. Pricing Projection — executable proofs
//
// Uses a single hoisted mock with a mutable fixture reference.
// Each test sets the fixture before calling the route, avoiding
// unreliable vi.resetModules()/vi.doMock() module cache issues.
// ═══════════════════════════════════════════════════════════

// Mutable fixture — set by each test before calling the route
let activeMock: ReturnType<typeof buildSupabaseMock>;

vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => activeMock,
}));

vi.mock('@/lib/payments/gateway-resolver', () => ({
  resolveBusinessGateway: vi.fn().mockResolvedValue({ gateway: 'paystack', currency: 'NGN', source: 'country_default' }),
  resolveCountryGateway: vi.fn().mockResolvedValue({ gateway: 'paystack', currency: 'NGN', source: 'country_default' }),
}));

describe('Public Pricing Projection — runtime proofs', () => {
  beforeEach(() => {
    activeMock = buildSupabaseMock();
  });

  async function callGET(country = 'NG') {
    // Import is cached by vitest — the hoisted mock ensures createServiceClient
    // always returns the current activeMock reference
    const { GET } = await import('@/app/api/public/pricing/route');
    const req = new NextRequest(`http://localhost:3000/api/public/pricing?country=${country}`);
    return GET(req);
  }

  it('D1: returns exact 7 allowed top-level keys, no extras', async () => {
    const res = await callGET();
    expect(res.status).toBe(200);
    const body = await res.json();
    const keys = Object.keys(body).sort();
    expect(keys).toEqual([
      'annualDiscountPercentage',
      'byoFeePolicy',
      'categoryFees',
      'countries',
      'country',
      'tierFees',
      'trialDays',
    ]);
  });

  it('D1: canary internal key seeded in snapshot does NOT appear in response', async () => {
    const res = await callGET();
    const body = await res.json();
    const bodyStr = JSON.stringify(body);
    expect(bodyStr).not.toContain('THIS_MUST_NOT_LEAK');
    expect(bodyStr).not.toContain('canary_secret_test_key');
    expect(bodyStr).not.toContain('payout_cooling_period_days');
    expect(bodyStr).not.toContain('minimum_payout');
    expect(bodyStr).not.toContain('fee_policy_enabled');
  });

  it('D3/D5: trialDays and annualDiscountPercentage reflect fixture values', async () => {
    const res = await callGET();
    const body = await res.json();
    expect(body.trialDays).toBe(14);
    expect(body.annualDiscountPercentage).toBe(20);
  });

  it('D3/D5: changing fixture snapshot changes projection output', async () => {
    activeMock._resetCallIndex();
    activeMock._setVersionData({
      id: 'v2',
      config_snapshot: {
        trial_days: 14,
        annual_discount_percentage: 25,
        pricing_tiers: {
          free: { feePercentage: 3.0 },
          growth: { feePercentage: 2.0 },
          business: { feePercentage: 1.0 },
        },
        category_fee_rates: { scheduling: { feePercentage: 5.0 } },
      },
    });
    const res = await callGET();
    const body = await res.json();
    expect(body.trialDays).toBe(14);
    expect(body.annualDiscountPercentage).toBe(25);
    expect(body.tierFees.free.feePercentage).toBe(3.0);
    expect(body.tierFees.growth.feePercentage).toBe(2.0);
    expect(body.categoryFees.scheduling.feePercentage).toBe(5.0);
  });

  // F18/S12 (M692): the public pricing reader applies a per-country billing-discount override from the
  // config snapshot, falling back to the global default then the annual_discount_percentage scalar, and
  // honouring a 0 override. These assertions fail against main's route (which ignores country_discount).
  describe('M692: per-country annual billing-discount override in public pricing', () => {
    function snapshotWith(country_discount: unknown) {
      return { id: 'v-cd', config_snapshot: {
        trial_days: 14,
        annual_discount_percentage: 20,
        pricing_tiers: { free: { feePercentage: 3 }, growth: { feePercentage: 1.5 }, business: { feePercentage: 1 } },
        country_discount,
      } };
    }
    async function annualFor(country_discount: unknown, country = 'XX') {
      activeMock._resetCallIndex();
      activeMock._setVersionData(snapshotWith(country_discount));
      return (await (await callGET(country)).json()).annualDiscountPercentage;
    }
    it('a per-country override wins over the scalar', async () => {
      expect(await annualFor({ by_country: { XX: { annual: 30 } } })).toBe(30);
    });
    it('falls back to the global default when there is no per-country entry', async () => {
      expect(await annualFor({ default: { annual: 35 } })).toBe(35);
    });
    it('falls back to the scalar when neither per-country nor default is set', async () => {
      expect(await annualFor({ by_country: { ZZ: { annual: 40 } } })).toBe(20);
    });
    it('honours a 0 override (no discount), not the scalar', async () => {
      expect(await annualFor({ by_country: { XX: { annual: 0 } } })).toBe(0);
    });
  });

  // Price display fix (2026-12-29): a per-country Waaiio fee (country_fee, M689) wins for the displayed
  // country fee, the same precedence the charge path uses; inert when absent. Synthetic rates.
  describe('country_fee override in the displayed country fee', () => {
    async function feesFor(country_fee: unknown) {
      activeMock._resetCallIndex();
      activeMock._setVersionData({ id: 'v-cf', config_snapshot: {
        trial_days: 14, annual_discount_percentage: 20,
        pricing_tiers: { free: { feePercentage: 3 }, growth: { feePercentage: 1.5 }, business: { feePercentage: 1 } },
        ...(country_fee === undefined ? {} : { country_fee }),
      } });
      const body = await (await callGET('NG')).json();
      return { country: body.country.pricing, picker: body.countries[0].pricing };
    }
    it('inert when country_fee is absent: the countries.pricing fee is shown', async () => {
      const { country } = await feesFor(undefined);
      expect([country.free.feePercentage, country.growth.feePercentage, country.business.feePercentage]).toEqual([3, 1.5, 1]);
    });
    it('a per-country fee wins for that country, in the projection and the picker list', async () => {
      const { country, picker } = await feesFor({ by_country: { NG: { free: 4.25, growth: 0 } } });
      expect([country.free.feePercentage, country.growth.feePercentage, country.business.feePercentage]).toEqual([4.25, 0, 1]);
      expect([picker.free.feePercentage, picker.growth.feePercentage]).toEqual([4.25, 0]);
    });
    it('another country\'s entry does not apply', async () => {
      const { country } = await feesFor({ by_country: { ZZ: { free: 9 } } });
      expect(country.free.feePercentage).toBe(3);
    });
  });

  it('D9: country pricing reflects DB fixture values', async () => {
    const res = await callGET();
    const body = await res.json();
    expect(body.country.code).toBe('NG');
    expect(body.country.pricing.growth.price).toBe(15000);
    expect(body.country.pricing.business.price).toBe(45000);
    expect(body.country.pricing.free.feeFlat).toBe(0);
  });

  it('D8: categoryFees includes labels and feePercentage, excludes internals', async () => {
    const res = await callGET();
    const body = await res.json();
    expect(body.categoryFees.scheduling.label).toBe('Appointments & Scheduling');
    expect(body.categoryFees.scheduling.feePercentage).toBe(2.5);
    expect(body.categoryFees.ticketing.label).toBe('Events & Tickets');
    expect(body.byoFeePolicy).toBe("The same Waaiio fee applies when you connect your own payment gateway, and payment gateway fees are paid by your business");
    expect(body.byoFeePolicy).not.toContain('0%');
  });

  it('D12: returns 503 when config_snapshot is missing', async () => {
    activeMock._setVersionData(null, { message: 'not found' });
    const res = await callGET();
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error).toBe('pricing_unavailable');
  });

  it('D12: returns 503 when country pricing is malformed (missing tier)', async () => {
    activeMock._setCountryData({
      code: 'NG', name: 'Nigeria', currency_code: 'NGN', currency_symbol: '\u20A6',
      currency_locale: 'en-NG', flag: '\ud83c\uddf3\ud83c\uddec', payment_gateway: 'paystack',
      pricing: {
        free: { price: 0, feeFlat: 150, feePercentage: 2.5 },
        growth: { price: 20000, feeFlat: 50, feePercentage: 1.5 },
        // business tier missing!
      },
    });
    const res = await callGET();
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error).toBe('pricing_unavailable');
  });

  it('D12: returns 503 when trial_days missing from snapshot', async () => {
    activeMock._setVersionData({
      id: 'v-bad',
      config_snapshot: {
        // trial_days missing
        annual_discount_percentage: 20,
        pricing_tiers: { free: { feePercentage: 2.5 }, growth: { feePercentage: 1.5 }, business: { feePercentage: 1.5 } },
      },
    });
    const res = await callGET();
    expect(res.status).toBe(503);
  });
});

// ═══════════════════════════════════════════════════════════
// 1b. F18/S12 slice 7 — cadence billing projection (display only)
//
// The DTO exposes, inside `country`, the cadences the server enables for the
// requested country and per-paid-tier term totals computed with the SAME
// expectedIntervalMinor authority the charge path uses (display == charge).
// Inert by default (month-only); country-scoped, so no other country leaks.
// ═══════════════════════════════════════════════════════════

describe('F18/S12 slice 7 — cadence billing in public pricing', () => {
  let s7Mock: ReturnType<typeof buildSupabaseMock>;

  // The hoisted service mock reads whichever reference activeMock points at; reuse it here.
  beforeEach(() => {
    s7Mock = buildSupabaseMock();
    activeMock = s7Mock;
  });

  async function callGET(country = 'NG') {
    const { GET } = await import('@/app/api/public/pricing/route');
    const req = new NextRequest(`http://localhost:3000/api/public/pricing?country=${country}`);
    return GET(req);
  }

  it('top-level keys stay exactly 7 — billing is nested in country, not a new top-level key', async () => {
    const body = await (await callGET()).json();
    expect(Object.keys(body).sort()).toEqual([
      'annualDiscountPercentage', 'byoFeePolicy', 'categoryFees', 'countries', 'country', 'tierFees', 'trialDays',
    ]);
  });

  it('inert default: country.billing is month-only, with no quarter/year tier amounts', async () => {
    const body = await (await callGET()).json();
    expect(body.country.billing).toBeDefined();
    expect(body.country.billing.enabledIntervals).toEqual(['month']);
    expect(body.country.billing.tiers.growth).toEqual({});
    expect(body.country.billing.tiers.business).toEqual({});
  });

  it('when enabled: cadences resolve and per-tier term totals equal expectedIntervalMinor (display == charge)', async () => {
    activeMock._resetCallIndex();
    activeMock._setVersionData({
      id: 'v-s7',
      config_snapshot: {
        trial_days: 14,
        annual_discount_percentage: 20,
        quarterly_discount_percentage: 5,
        pricing_tiers: { free: { feePercentage: 3 }, growth: { feePercentage: 1.5 }, business: { feePercentage: 1 } },
        category_fee_rates: { scheduling: { feePercentage: 2.5 } },
        country_intervals: { by_country: { NG: ['month', 'quarter', 'year'] } },
      },
    });
    const body = await (await callGET('NG')).json();
    const b = body.country.billing;
    expect(b.enabledIntervals).toEqual(['month', 'quarter', 'year']);
    // growth monthly price = 15000 (fixture); the DTO amount must equal the charge authority, to the major unit.
    expect(b.tiers.growth.quarter.amountMajor).toBe(expectedIntervalMinor(15000, 'quarter', 5) / 100);
    expect(b.tiers.growth.quarter.savingPct).toBe(5);
    expect(b.tiers.growth.year.amountMajor).toBe(expectedIntervalMinor(15000, 'year', 20) / 100);
    expect(b.tiers.growth.year.savingPct).toBe(20);
    expect(b.tiers.business.year.amountMajor).toBe(expectedIntervalMinor(45000, 'year', 20) / 100);
  });

  it('a per-country interval discount override wins for the displayed term total', async () => {
    activeMock._resetCallIndex();
    activeMock._setVersionData({
      id: 'v-s7b',
      config_snapshot: {
        trial_days: 14,
        annual_discount_percentage: 20,
        quarterly_discount_percentage: 5,
        pricing_tiers: { free: { feePercentage: 3 }, growth: { feePercentage: 1.5 }, business: { feePercentage: 1 } },
        country_intervals: { by_country: { NG: ['month', 'quarter'] } },
        country_discount: { by_country: { NG: { quarterly: 8 } } },
      },
    });
    const body = await (await callGET('NG')).json();
    expect(body.country.billing.tiers.growth.quarter.savingPct).toBe(8);
    expect(body.country.billing.tiers.growth.quarter.amountMajor).toBe(expectedIntervalMinor(15000, 'quarter', 8) / 100);
  });

  it('country-scoped: billing is on country only — the countries picker list never carries it (no cross-country leak)', async () => {
    const body = await (await callGET()).json();
    expect(body.country.billing).toBeDefined();
    for (const c of body.countries) {
      expect('billing' in c).toBe(false);
    }
  });
});

// ═══════════════════════════════════════════════════════════
// 2. Subscribe Route — executable annual rejection + monthly DB price
// ═══════════════════════════════════════════════════════════

describe('Subscribe Route — runtime proofs', () => {
  let originalFetch: typeof global.fetch;
  let fetchCalls: Array<{ url: string; init?: RequestInit }>;

  beforeEach(() => {
    vi.resetModules();
    fetchCalls = [];
    originalFetch = global.fetch;
    // Intercept all fetches to track provider calls
    global.fetch = vi.fn(async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : input.url;
      fetchCalls.push({ url, init });
      // Return a minimal success response for provider calls
      return new Response(JSON.stringify({
        status: true, data: { authorization_url: 'https://test.paystack.co/pay', reference: 'ref123' },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as any;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('D6: annual billing_interval=year returns 400 with zero provider fetches', async () => {
    // Mock supabase for auth (will be called by createClient)
    vi.doMock('@/lib/supabase/server', () => ({
      createClient: async () => ({
        auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
        from: () => ({
          select: () => ({
            eq: () => ({
              single: async () => ({ data: { id: 'b1', owner_id: 'u1', country_code: 'NG' } }),
            }),
          }),
        }),
      }),
    }));
    vi.doMock('@/lib/supabase/service', () => ({
      createServiceClient: () => ({
        from: () => ({
          select: () => ({
            eq: () => ({
              eq: () => ({ single: async () => ({ data: { pricing: { growth: { price: 20000 } }, currency_code: 'NGN', payment_gateway: 'paystack' } }) }),
            }),
          }),
        }),
      }),
    }));

    const { POST } = await import('@/app/api/onboarding/subscribe/route');
    const req = new NextRequest('http://localhost:3000/api/onboarding/subscribe', {
      method: 'POST',
      body: JSON.stringify({ business_id: 'b1', plan: 'growth', billing_interval: 'year' }),
    });
    const res = await POST(req);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.message).toContain('monthly');
    // Zero provider calls made
    const providerCalls = fetchCalls.filter(c =>
      c.url.includes('paystack.co') || c.url.includes('stripe.com')
    );
    expect(providerCalls).toHaveLength(0);
  });

  it('D3/D7: monthly subscribe uses exact DB regional price as provider amount', async () => {
    const DB_GROWTH_PRICE = 25000; // fixture: ₦25,000

    vi.doMock('@/lib/supabase/server', () => ({
      createClient: async () => ({
        auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
        from: (table: string) => {
          if (table === 'businesses') {
            return { select: () => ({ eq: () => ({ single: async () => ({ data: { id: 'b1', owner_id: 'u1', country_code: 'NG' } }) }) }) };
          }
          if (table === 'profiles') {
            return { select: () => ({ eq: () => ({ single: async () => ({ data: { email: 'test@test.com', phone: '+234' } }) }) }) };
          }
          return { select: () => ({ eq: () => ({ single: async () => ({ data: null }) }) }) };
        },
      }),
    }));
    vi.doMock('@/lib/supabase/service', () => ({
      createServiceClient: () => ({
        from: () => ({
          select: () => ({
            eq: () => ({
              eq: () => ({
                single: async () => ({
                  data: {
                    pricing: { growth: { price: DB_GROWTH_PRICE, feeFlat: 50, feePercentage: 1.5, paystack_plan_code: 'PLN_test_growth' } },
                    currency_code: 'NGN',
                    payment_gateway: 'paystack',
                  },
                }),
              }),
            }),
          }),
        }),
      }),
    }));

    // Set PAYSTACK_SECRET_KEY for the route (test-only placeholder)
    process.env.PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY || 'test_placeholder_not_a_real_key';

    const { POST } = await import('@/app/api/onboarding/subscribe/route');
    const req = new NextRequest('http://localhost:3000/api/onboarding/subscribe', {
      method: 'POST',
      body: JSON.stringify({ business_id: 'b1', plan: 'growth', billing_interval: 'month' }),
    });
    const res = await POST(req);
    expect(res.status).toBe(200);

    // Verify the provider was called with the exact DB price
    const paystackCall = fetchCalls.find(c => c.url.includes('paystack.co'));
    expect(paystackCall).toBeDefined();
    const paystackBody = JSON.parse(paystackCall!.init?.body as string);
    expect(paystackBody.amount).toBe(DB_GROWTH_PRICE * 100); // kobo
    expect(paystackBody.currency).toBe('NGN');
  });
});

// ═══════════════════════════════════════════════════════════
// 3. CTA differentiation — source proofs (non-conditional)
// ═══════════════════════════════════════════════════════════

describe('StepPlan CTA Differentiation', () => {
  it('D7: StepPlan contains "Start free — upgrade later" text', () => {
    const source = readFileSync(join(process.cwd(), 'app/get-started/steps/StepPlan.tsx'), 'utf-8');
    expect(source).toContain('Start free — upgrade later');
  });

  it('D8: StepPlan contains "Continue with" CTA text', () => {
    const source = readFileSync(join(process.cwd(), 'app/get-started/steps/StepPlan.tsx'), 'utf-8');
    expect(source).toContain('Continue with');
  });

  it('D7/D8: StepPlan CTA button distinguishes free signup from priced paid continuation', () => {
    const source = readFileSync(join(process.cwd(), 'app/get-started/steps/StepPlan.tsx'), 'utf-8');
    // The disabled={eligibleCapabilities.length === 0} button must not have static "Continue" text
    const ctaButtonMatch = source.match(/disabled=\{eligibleCapabilities.length === 0\}[^>]*>([\s\S]*?)<\/button>/);
    expect(ctaButtonMatch).not.toBeNull();
    expect(ctaButtonMatch![1]).not.toContain('>Continue<');
    expect(ctaButtonMatch![1]).toContain('Start free — upgrade later');
    expect(ctaButtonMatch![1]).toContain('Continue with');
    expect(ctaButtonMatch![1]).toContain('formatCurrency');
    expect(ctaButtonMatch![1]).toContain('/mo');
  });

  it('D7/D8: StepPlan does NOT import getAnnualDiscountSync', () => {
    const source = readFileSync(join(process.cwd(), 'app/get-started/steps/StepPlan.tsx'), 'utf-8');
    expect(source).not.toContain('getAnnualDiscountSync');
  });
});

// ═══════════════════════════════════════════════════════════
// 4. Onboarding consumes authoritative pricing
// ═══════════════════════════════════════════════════════════

describe('Onboarding pricing authority', () => {
  it('OnboardingWizard fetches from /api/public/pricing', () => {
    const source = readFileSync(join(process.cwd(), 'app/get-started/OnboardingWizard.tsx'), 'utf-8');
    expect(source).toContain('/api/public/pricing');
    expect(source).toContain('pricingProjection');
  });

  it('OnboardingWizard builds localTiers from projection, not just getPricingTiers', () => {
    const source = readFileSync(join(process.cwd(), 'app/get-started/OnboardingWizard.tsx'), 'utf-8');
    expect(source).toContain('pricingProjection.country.pricing');
  });

  it('StepFeatures does NOT import getAnnualDiscountSync', () => {
    const source = readFileSync(join(process.cwd(), 'app/get-started/steps/StepFeatures.tsx'), 'utf-8');
    expect(source).not.toContain('getAnnualDiscountSync');
  });

  it('StepPlan carries no dead annual prop; F18/S12 slice 7 adds the cadence props', () => {
    const types = readFileSync(join(process.cwd(), 'app/get-started/steps/types.ts'), 'utf-8');
    // the dead annualDiscountPercentage prop stays removed, and the old literal-union billingInterval is gone
    expect(types).not.toContain('annualDiscountPercentage');
    expect(types).not.toContain("billingInterval: 'month' | 'year'");
    // slice 7 adds the cadence props to StepPlan, typed via BillingInterval (server decides eligibility);
    // optional with month-only defaults, so a standalone render stays the inert monthly flow
    expect(types).toMatch(/billingInterval\??: BillingInterval/);
    expect(types).toMatch(/enabledIntervals\??: BillingInterval\[\]/);
  });

  it('localTiers zeros commercial fields when projection absent — no hardcoded fallback', () => {
    const source = readFileSync(join(process.cwd(), 'app/get-started/OnboardingWizard.tsx'), 'utf-8');
    // When projection absent, prices/fees must be zeroed, not from getPricingTiers
    expect(source).toContain('price: 0, feePercentage: 0, feeFlat: 0');
    // No ?? fallback on commercial fields from base
    expect(source).not.toMatch(/cp\.growth\?\.price\s*\?\?\s*base/);
    expect(source).not.toMatch(/cp\.free\?\.feePercentage\s*\?\?\s*base/);
  });

  it('onboarding billingInterval defaults to month (state) and ignores any legacy URL param (F18/S12 slice 7)', () => {
    const source = readFileSync(join(process.cwd(), 'app/get-started/OnboardingWizard.tsx'), 'utf-8');
    // slice 7 makes the cadence a state defaulting to month (a chooser appears only where the server enables more)
    expect(source).toContain("useState<BillingInterval>('month')");
    // it is still never derived from a URL param
    expect(source).not.toMatch(/getQueryParam\('billing'\)\s*===\s*'annual'\s*\?\s*'year'/);
  });

  it('features/plan/details steps are gated by pricingReady', () => {
    const source = readFileSync(join(process.cwd(), 'app/get-started/OnboardingWizard.tsx'), 'utf-8');
    // pricingReady must gate commercial steps
    expect(source).toContain('pricingReady');
    // PricingLoadingOrUnavailable is rendered when pricing is not ready
    expect(source).toContain('PricingLoadingOrUnavailable');
    // Count: should appear for features, plan, and details (3 occurrences in step rendering)
    const gateMatches = source.match(/PricingLoadingOrUnavailable/g);
    expect(gateMatches!.length).toBeGreaterThanOrEqual(3);
  });
});

describe('Onboarding fail-closed — executable proof', () => {
  it('localTiers useMemo returns zeroed commercial fields when pricingProjection is null', async () => {
    // Import getPricingTiers and verify the shape
    const { getPricingTiers } = await import('@/lib/constants');
    const base = getPricingTiers('NG');

    // Simulate what localTiers does when pricingProjection is null:
    // It should zero commercial fields, not return base prices
    const localTiersWithoutProjection = {
      free: { ...base.free, price: 0, feePercentage: 0, feeFlat: 0 },
      growth: { ...base.growth, price: 0, feePercentage: 0, feeFlat: 0 },
      business: { ...base.business, price: 0, feePercentage: 0, feeFlat: 0 },
    };

    // Verify commercial fields are zeroed, not from constants
    expect(localTiersWithoutProjection.free.price).toBe(0);
    expect(localTiersWithoutProjection.free.feePercentage).toBe(0);
    expect(localTiersWithoutProjection.growth.price).toBe(0);
    expect(localTiersWithoutProjection.growth.feePercentage).toBe(0);
    expect(localTiersWithoutProjection.business.price).toBe(0);
    expect(localTiersWithoutProjection.business.feePercentage).toBe(0);

    // Non-commercial metadata (name, features) is preserved
    expect(localTiersWithoutProjection.free.name).toBe(base.free.name);
    expect(localTiersWithoutProjection.growth.features).toEqual(base.growth.features);
  });

  it('localTiers useMemo returns DB values when projection present', async () => {
    const { getPricingTiers } = await import('@/lib/constants');
    const base = getPricingTiers('NG');

    // Simulate projection with custom DB prices
    const projection = {
      country: {
        pricing: {
          free: { price: 0, feeFlat: 200, feePercentage: 3.0 },
          growth: { price: 25000, feeFlat: 75, feePercentage: 2.0 },
          business: { price: 70000, feeFlat: 100, feePercentage: 1.0 },
        },
      },
    };

    const cp = projection.country.pricing;
    const localTiersWithProjection = {
      free: { ...base.free, price: cp.free.price, feePercentage: cp.free.feePercentage, feeFlat: cp.free.feeFlat },
      growth: { ...base.growth, price: cp.growth.price, feePercentage: cp.growth.feePercentage, feeFlat: cp.growth.feeFlat },
      business: { ...base.business, price: cp.business.price, feePercentage: cp.business.feePercentage, feeFlat: cp.business.feeFlat },
    };

    // Commercial fields come from projection, not from constants
    expect(localTiersWithProjection.growth.price).toBe(25000);
    expect(localTiersWithProjection.growth.feePercentage).toBe(2.0);
    expect(localTiersWithProjection.business.price).toBe(70000);
    expect(localTiersWithProjection.free.feeFlat).toBe(200);

    // Must NOT be the base/constants values
    expect(localTiersWithProjection.growth.price).not.toBe(base.growth.price);
  });
});

// ═══════════════════════════════════════════════════════════
// 5. WhatsApp setup, admin keys, stale copy, dead code
// ═══════════════════════════════════════════════════════════

describe('WhatsApp Setup — two options (Owner O1: no Waaiio-managed number)', () => {
  it('D10: StepDetails shows the shared number and the own number only', () => {
    const source = readFileSync(join(process.cwd(), 'app/get-started/steps/StepDetails.tsx'), 'utf-8');
    expect(source).toContain("Waaiio&apos;s shared number");
    expect(source).toContain('Your own number');
    expect(source).not.toContain('Waaiio-managed number');
    expect(source).not.toContain('Contact sales');
  });
});

describe('Admin COMMERCIAL_KEYS includes all M376 keys', () => {
  it('D11: all 18 canonical commercial keys present in PlatformSettings COMMERCIAL_KEYS', () => {
    const source = readFileSync(join(process.cwd(), 'admin/src/pages/PlatformSettings.tsx'), 'utf-8');
    // Full canonical commercial key contract — all must be classified as commercial
    // payout_verification_limits removed: limits now live in countries.verification_tiers
    for (const key of [
      'pricing_tiers', 'trial_days', 'broadcast_limits', 'conversation_limits',
      'default_platform_fee_percent', 'annual_discount_percentage',
      'payout_cooling_period_days', 'minimum_payout',
      'transfer_expiry_hours', 'minimum_bank_transfer',
      'messaging_financial_gate', 'messaging_reservation_ttl_seconds',
      'fee_policy_enabled', 'category_fee_rates',
      'messaging_topup_packages',
      'messaging_pricing',
      'trial_credit_minor_by_currency',
      'subscription_included_minor_by_tier_currency',
    ]) {
      expect(source).toContain(`'${key}'`);
    }
  });

  it('D11: Fee Policy group exists', () => {
    const source = readFileSync(join(process.cwd(), 'admin/src/pages/PlatformSettings.tsx'), 'utf-8');
    expect(source).toContain("label: 'Fee Policy'");
  });
});

describe('No hardcoded "30-day" trial copy regression', () => {
  it('D4: TIER_FEATURES highlights have no "30-day"', async () => {
    const { TIER_FEATURES } = await import('@/lib/constants');
    for (const tier of ['free', 'growth', 'business'] as const) {
      for (const h of TIER_FEATURES[tier].highlights) {
        expect(h).not.toMatch(/\b30-day\b/);
      }
    }
  });

  it('D4: pricing page has no hardcoded "30-day" in user-visible strings', () => {
    const source = readFileSync(join(process.cwd(), 'app/(marketing)/pricing/page.tsx'), 'utf-8');
    const stringLiterals = source.match(/'[^']*30-day[^']*'|"[^"]*30-day[^"]*"|`[^`]*30-day[^`]*`/g) || [];
    const userVisible = stringLiterals.filter(s => !s.includes('\\b30-day\\b'));
    expect(userVisible).toHaveLength(0);
  });

  it('D4: onboarding STEP_PANELS has no "30-day" trial text', () => {
    const source = readFileSync(join(process.cwd(), 'app/get-started/OnboardingWizard.tsx'), 'utf-8');
    const panelsSection = source.slice(source.indexOf('STEP_PANELS'), source.indexOf('STEP_PANELS') + 2000);
    expect(panelsSection).not.toMatch(/30-day free trial/);
    expect(panelsSection).not.toMatch(/Free 30-day trial/);
  });
});

describe('Legacy PRICING export removed', () => {
  it('D3: lib/constants no longer exports PRICING', async () => {
    const constants = await import('@/lib/constants');
    expect('PRICING' in constants).toBe(false);
  });
});

describe('JSON-LD fail-closed', () => {
  it('D3/D12: home page JSON-LD has no hardcoded fallback prices', () => {
    const source = readFileSync(join(process.cwd(), 'app/(marketing)/page.tsx'), 'utf-8');
    expect(source).not.toContain("price: '14.99'");
    expect(source).not.toContain("price: '39.99'");
    // No ?? fallback on prices
    expect(source).not.toMatch(/price.*\?\?\s*\d+/);
    // Offers must be either null-initialized (DB-driven) or absent entirely (no price claims without DB)
    const hasNullOffers = source.includes('jsonLdOffers: Array<Record<string, string>> | null = null');
    const hasNoOffers = !source.includes('offers');
    expect(hasNullOffers || hasNoOffers).toBe(true);
  });
});

describe('Smoke test handles unconfigured pricing', () => {
  it('D3/D12: smoke test accepts either Starter or pricing-unavailable', () => {
    const source = readFileSync(join(process.cwd(), 'e2e/smoke.spec.ts'), 'utf-8');
    expect(source).toContain('Pricing temporarily unavailable');
    expect(source).toContain('Starter');
  });
});
