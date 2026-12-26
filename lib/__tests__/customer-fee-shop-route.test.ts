/**
 * The real `/api/businesses/[id]/customer-fee` handler, with the provider lookups and the
 * Supabase clients faked around it.
 *
 * Its subject is the one ordering that decides whether a shop may pass the fee on: who actually
 * processes the money is checked BEFORE how the shop's account is arranged, and both must agree.
 * `classifyBusinessPaymentCredential` answers the arrangement, not the processor, so a shop with
 * no credentials of its own classifies as `platform` in every country — including one whose
 * canonical processor is Stripe or Square, which v1 does not reach (S16). Raised by review on
 * PR #1589; the same order and authority as `isSharedPlatformPaystackCompatible`.
 *
 * Not a PostgreSQL proof: the table reads are a PostgREST-shaped fixture. The database side of
 * this slice is proved in `customer-fee-shop-switch-db.test.ts` against the real replay.
 *
 * Every figure here is invented. No real or planned price appears.
 */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

type Row = Record<string, unknown>;

const h = vi.hoisted(() => ({
  gateway: 'paystack' as string | null,
  classification: 'platform' as string,
  taxEnabled: false,
  /** A country entry that is open on every route, so only the gateway check can refuse. */
  open: true as boolean,
}));

const BUSINESS: Row = {
  id: 'biz-1',
  country_code: 'ZZ',
  subscription_tier: 'free',
  trial_ends_at: null,
  custom_fee_percentage: null,
  custom_fee_flat: null,
  metadata: {},
};

/**
 * The invented country entry and plan rate, in the same shape the module's own tests use
 * (`lib/payments/__tests__/customer-fee-shop.test.ts`). Invented figures only.
 */
const ENTRY = {
  open: true,
  price: { percentage: 2, flat_minor: 10_000, flat_waived_below_minor: 250_000, cap_minor: 200_000 },
  rounding_unit_minor: 100,
  example_sale_minor: 500_000,
  routes: { platform: true, platform_split: true, byo: true },
  reading: {
    verdict: 'allowed',
    date_read: '2026-01-01',
    sources: ['An invented rule'],
    reason: 'Invented for this test',
    written_by: 'A tester',
    owner_signed_by: 'A tester',
    owner_signed_at: '2026-01-02',
    review_by: '2026-06-01',
    document: 'invented.md',
    bank_transfer_sentence_allowed: false,
  },
};

function snapshot() {
  return {
    customer_fee: { by_country: h.open ? { ZZ: ENTRY } : {} },
    pricing_tiers: {
      free: { feePercentage: 4, feeFlat: 0 },
      growth: { feePercentage: 4, feeFlat: 0 },
      business: { feePercentage: 4, feeFlat: 0 },
    },
  };
}

/** A PostgREST-shaped fixture for the three tables the handler reads. */
function database() {
  return {
    auth: { getUser: async () => ({ data: { user: { id: 'owner-1' } } }) },
    from(table: string) {
      const chain: Row = {};
      const result = async () => {
        if (table === 'businesses') return { data: BUSINESS, error: null };
        if (table === 'platform_config_versions') return { data: { config_snapshot: snapshot() }, error: null };
        if (table === 'merchant_tax_settings') return { data: { enabled: h.taxEnabled }, error: null };
        if (table === 'customer_fee_shop_settings') return { data: null, error: null };
        if (table === 'customer_fee_shop_changes') return { data: null, error: null, count: 0 };
        throw new Error(`Unexpected table: ${table}`);
      };
      const self: Record<string, unknown> = {};
      for (const method of ['select', 'eq', 'order', 'limit', 'is', 'not', 'lte', 'gte', 'lt', 'gt', 'in', 'filter', 'range', 'match']) {
        self[method] = () => self;
      }
      self.maybeSingle = result;
      self.single = result;
      self.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
        result().then(resolve, reject);
      return Object.assign(chain, self);
    },
  };
}

vi.mock('@/lib/supabase/server', () => ({ createClient: async () => database() }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => database() }));
vi.mock('@/lib/payments/gateway-resolver', () => ({
  resolveBusinessGateway: async () => ({ gateway: h.gateway, currency: h.gateway ? 'USD' : null }),
}));
vi.mock('@/lib/payments/saved-card-compat', () => ({
  classifyBusinessPaymentCredential: async () => ({ classification: h.classification }),
}));
vi.mock('@/lib/trial-status', () => ({ resolveTrialStatus: async () => false }));
vi.mock('@/lib/countries', () => ({ loadCountries: async () => undefined }));
vi.mock('@/lib/constants', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/constants')>();
  return { ...actual, getCurrencyCode: () => 'USD' };
});

let route: typeof import('@/app/api/businesses/[id]/customer-fee/route');

async function get() {
  const response = await route.GET(
    new NextRequest('http://localhost/api/businesses/biz-1/customer-fee'),
    { params: Promise.resolve({ id: 'biz-1' }) },
  );
  return { status: response.status, body: await response.json() };
}

beforeEach(async () => {
  h.gateway = 'paystack'; h.classification = 'platform'; h.taxEnabled = false; h.open = true;
  route = await import('@/app/api/businesses/[id]/customer-fee/route');
});
afterEach(() => { vi.clearAllMocks(); });

describe('GET /api/businesses/[id]/customer-fee — which processor takes the money', () => {
  it('a Paystack country with a platform arrangement may turn it on', async () => {
    const { status, body } = await get();
    expect(status).toBe(200);
    expect(body.available).toBe(true);
    expect(body.lock).toBeNull();
    expect(body.example.goodsMinor).toBe(500_000);
  });

  it.each(['stripe', 'square', 'flutterwave', 'paypal'])(
    'refuses a %s country even though the arrangement classifies as platform',
    async gateway => {
      h.gateway = gateway;
      const { body } = await get();
      expect(body.lock?.reason).toBe('route_unsupported');
      expect(body.example).toBeNull();
    },
  );

  it('locks rather than guessing when the processor cannot be resolved', async () => {
    h.gateway = null;
    const { body } = await get();
    expect(body.lock?.reason).toBe('unreadable');
  });

  it('a shop on its own Paystack account is still allowed, and warned about double charging', async () => {
    h.classification = 'byo';
    const { body } = await get();
    expect(body.lock).toBeNull();
    expect(body.example).not.toBeNull();
    expect(body.ownAccountWarning).toBe(
      'If your Paystack account already adds charges for customers, turn that off first. Otherwise customers may be charged twice.',
    );
  });

  it('a shop on the shared account gets no own-account warning', async () => {
    const { body } = await get();
    expect(body.ownAccountWarning).toBeNull();
  });

  it('sends the units the example is in, so the browser never decides them (S1, F8)', async () => {
    const { body } = await get();
    expect(body.money).toEqual({ currency: 'USD', unitsPerMajor: 100 });
  });

  it('a Stripe Connect arrangement is refused as unsupported', async () => {
    h.gateway = 'stripe'; h.classification = 'connect';
    const { body } = await get();
    expect(body.lock?.reason).toBe('route_unsupported');
  });

  it('a shop that adds tax to its sales is refused in the approved words', async () => {
    h.taxEnabled = true;
    const { body } = await get();
    expect(body.lock?.reason).toBe('tax_enabled');
    expect(body.lock?.message).toBe('This is not available yet for shops that add tax to their sales.');
  });

  it('with no country open the answer is not available and carries no example', async () => {
    h.open = false;
    const { body } = await get();
    expect(body.available).toBe(false);
    expect(body.lock?.reason).toBe('country_closed');
    expect(body.example).toBeNull();
    expect(body.showNotice).toBe(false);
  });
});
