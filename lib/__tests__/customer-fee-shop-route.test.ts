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
// The approved refusal wording is pinned once, in `lib/payments/__tests__/customer-fee-shop.test.ts`.
// Here the constant is used, so the words live in exactly one place.
import { CUSTOMER_FEE_LOCK_TEXT } from '@/lib/payments/customerFeeShop';

type Row = Record<string, unknown>;

const h = vi.hoisted(() => ({
  gateway: 'paystack' as string | null,
  classification: 'platform' as string,
  taxEnabled: false,
  /** A country entry that is open on every route, so only the gateway check can refuse. */
  open: true as boolean,
  /** Whether the config read itself fails, which leaves the country's state unknown. */
  configUnreadable: false,
  /** Every call to the one writer, so a refusal can be shown to have written nothing (S24). */
  writes: [] as Record<string, unknown>[],
  /** Make the writer fail, to reach the "nothing changed" answer (F3). */
  writeFails: false,
  /**
   * The three inputs to the dashboard notice rule (F56, S30), each variable so that dropping any
   * one of them from the server's condition fails a test here. Before this they were fixed
   * constants, and the whole rule could be reduced to the eligibility check with every test still
   * green — raised by review on PR #1591.
   */
  switchEnabled: false,
  hasBeenOnCount: 0,
  dismissed: false,
  /** Who is signed in. Anyone but the owner must be refused before any read (S10). */
  userId: 'owner-1',
}));

const OWNER_ID = 'owner-1';

function business(): Row {
  return {
    id: 'biz-1',
    country_code: 'ZZ',
    subscription_tier: 'free',
    trial_ends_at: null,
    custom_fee_percentage: null,
    custom_fee_flat: null,
    metadata: h.dismissed ? { customer_fee_notice_dismissed: true } : {},
  };
}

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
    auth: { getUser: async () => ({ data: { user: { id: h.userId } } }) },
    async rpc(name: string, args: Record<string, unknown>) {
      h.writes.push({ name, ...args });
      return h.writeFails
        ? { data: null, error: { message: 'synthetic write failure' } }
        : { data: null, error: null };
    },
    from(table: string) {
      const chain: Row = {};
      // Which columns the caller filtered on. The business row answers only a query that filters
      // by BOTH the id and the owner, the way PostgREST would: drop the owner filter from the
      // handler and this fixture stops returning the row, so the ownership tests below fail
      // instead of passing on a fixture that ignored the filter. Raised by review on PR #1591.
      const filters: Record<string, unknown> = {};
      const result = async () => {
        if (table === 'businesses') {
          const mine = filters.id === 'biz-1' && filters.owner_id === OWNER_ID;
          return { data: mine ? business() : null, error: null };
        }
        if (table === 'platform_config_versions') {
          return h.configUnreadable
            ? { data: null, error: { message: 'synthetic config read failure' } }
            : { data: { config_snapshot: snapshot() }, error: null };
        }
        if (table === 'merchant_tax_settings') return { data: { enabled: h.taxEnabled }, error: null };
        if (table === 'customer_fee_shop_settings') {
          return {
            data: h.switchEnabled
              ? { enabled: true, statement_version: 1, accepted_at: '2026-02-01T00:00:00.000Z' }
              : null,
            error: null,
          };
        }
        if (table === 'customer_fee_shop_changes') {
          return { data: null, error: null, count: h.hasBeenOnCount };
        }
        throw new Error(`Unexpected table: ${table}`);
      };
      const self: Record<string, unknown> = {};
      for (const method of ['select', 'order', 'limit', 'is', 'not', 'lte', 'gte', 'lt', 'gt', 'in', 'filter', 'range', 'match']) {
        self[method] = () => self;
      }
      self.eq = (column: string, value: unknown) => { filters[column] = value; return self; };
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

async function put(body: unknown) {
  const response = await route.PUT(
    new NextRequest('http://localhost/api/businesses/biz-1/customer-fee', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: 'biz-1' }) },
  );
  return { status: response.status, body: await response.json() };
}

async function get() {
  const response = await route.GET(
    new NextRequest('http://localhost/api/businesses/biz-1/customer-fee'),
    { params: Promise.resolve({ id: 'biz-1' }) },
  );
  return { status: response.status, body: await response.json() };
}

beforeEach(async () => {
  h.gateway = 'paystack'; h.classification = 'platform'; h.taxEnabled = false; h.open = true;
  h.configUnreadable = false; h.writes = []; h.writeFails = false;
  h.switchEnabled = false; h.hasBeenOnCount = 0; h.dismissed = false; h.userId = OWNER_ID;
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
    expect(body.lock?.message).toBe(CUSTOMER_FEE_LOCK_TEXT.tax_enabled);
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

describe('GET — a read that leaves the country unknown shows no section (F4)', () => {
  it('a failed settings read is not available, so the section renders nothing', async () => {
    h.configUnreadable = true;
    const { body } = await get();
    // Raised by review on PR #1589: before this, a closed country could still show the section
    // saying "We could not check this just now", where F4 says nothing at all should appear.
    expect(body.available).toBe(false);
    expect(body.lock?.reason).toBe('unreadable');
    expect(body.showNotice).toBe(false);
  });

  it('a read that fails after the country is known open still shows the reason', async () => {
    h.classification = 'error';
    const { body } = await get();
    expect(body.available).toBe(true);
    expect(body.lock?.reason).toBe('unreadable');
  });
});

describe('PUT /api/businesses/[id]/customer-fee', () => {
  it('refuses to turn it on while no country is open, and writes nothing (B5, S24)', async () => {
    h.open = false;
    const { status, body } = await put({ enabled: true, statementVersion: 1 });
    expect(status).toBe(409);
    expect(body.lock.reason).toBe('country_closed');
    expect(h.writes).toHaveLength(0);
  });

  it('turns it off whatever the country says, because stopping is never blocked', async () => {
    h.open = false;
    const { status } = await put({ enabled: false });
    expect(status).toBe(200);
    expect(h.writes).toEqual([{
      name: 'svc_customer_fee_set_shop_switch',
      p_business_id: 'biz-1',
      p_changed_by: 'owner-1',
      p_enabled: false,
      p_statement_version: null,
    }]);
  });

  it('turns it on in an open country, recording the statement version (F3)', async () => {
    const { status } = await put({ enabled: true, statementVersion: 1 });
    expect(status).toBe(200);
    expect(h.writes[0]).toMatchObject({ p_enabled: true, p_statement_version: 1 });
  });

  it('refuses a statement version that is not the current one, and writes nothing (F3)', async () => {
    for (const statementVersion of [0, 2, '1', null, undefined]) {
      h.writes = [];
      const { status, body } = await put({ enabled: true, statementVersion });
      expect(status).toBe(400);
      expect(body.error).toBe('Please tick the statement to turn this on');
      expect(h.writes).toHaveLength(0);
    }
  });

  it('refuses a body that does not say on or off', async () => {
    const { status, body } = await put({ statementVersion: 1 });
    expect(status).toBe(400);
    expect(body.error).toBe('Say whether the payment fee should be on or off');
    expect(h.writes).toHaveLength(0);
  });

  it('refuses to turn it on at a shop that adds tax, in the approved words', async () => {
    h.taxEnabled = true;
    const { status, body } = await put({ enabled: true, statementVersion: 1 });
    expect(status).toBe(409);
    expect(body.error).toBe(CUSTOMER_FEE_LOCK_TEXT.tax_enabled);
    expect(h.writes).toHaveLength(0);
  });

  it('refuses to turn it on when the country\'s processor is not Paystack', async () => {
    h.gateway = 'stripe';
    const { status, body } = await put({ enabled: true, statementVersion: 1 });
    expect(status).toBe(409);
    expect(body.lock.reason).toBe('route_unsupported');
    expect(h.writes).toHaveLength(0);
  });

  it('says nothing changed when the write fails (F3)', async () => {
    h.writeFails = true;
    const { status, body } = await put({ enabled: true, statementVersion: 1 });
    expect(status).toBe(503);
    expect(body.error).toBe('We could not save this, so nothing has changed. Please try again.');
  });
});

describe('GET — whether the dashboard notice is offered (F56, S30)', () => {
  /**
   * The rule has four parts: the shop could actually turn the fee on, it is off, it has never
   * been on, and the owner has not closed the notice. Each test below removes exactly one part
   * and expects `false`, so no part of the rule can be deleted while these pass. Review of
   * PR #1591 showed the condition could be cut down to its first part with every test still
   * green, because the other three inputs were fixed constants in the fixture.
   */
  it('offers the notice to a shop that could turn it on and never has', async () => {
    const { body } = await get();
    expect(body.showNotice).toBe(true);
  });

  it('does not offer it once the fee is already on', async () => {
    h.switchEnabled = true;
    const { body } = await get();
    expect(body.enabled).toBe(true);
    expect(body.showNotice).toBe(false);
  });

  it('does not offer it to a shop that had it on before and turned it off', async () => {
    h.hasBeenOnCount = 1;
    const { body } = await get();
    expect(body.hasBeenOn).toBe(true);
    expect(body.enabled).toBe(false);
    expect(body.showNotice).toBe(false);
  });

  it('does not offer it again once the owner has closed it', async () => {
    h.dismissed = true;
    const { body } = await get();
    expect(body.available).toBe(true);
    expect(body.lock).toBeNull();
    expect(body.showNotice).toBe(false);
  });

  it('does not offer it where the fee cannot be turned on', async () => {
    h.taxEnabled = true;
    const { body } = await get();
    expect(body.showNotice).toBe(false);
  });
});

describe('only the shop\'s owner may read or write the switch (S10)', () => {
  it('refuses a signed-in user who does not own the shop', async () => {
    h.userId = 'intruder-1';
    const { status, body } = await get();
    expect(status).toBe(403);
    expect(body.error).toBe('Forbidden');
    expect(body.showNotice).toBeUndefined();
  });

  it('refuses that user\'s write too, and writes nothing', async () => {
    h.userId = 'intruder-1';
    const { status, body } = await put({ enabled: true, statementVersion: 1 });
    expect(status).toBe(403);
    expect(body.error).toBe('Forbidden');
    expect(h.writes).toHaveLength(0);
  });
});
