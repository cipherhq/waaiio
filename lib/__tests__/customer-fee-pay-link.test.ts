/**
 * The payment-link checkout charges, and records, the passed-on payment fee (6b; F28, S10).
 *
 * The actual route handler, against a PostgREST-shaped fixture. Not a PostgreSQL proof: the
 * column's own limits and its pin-at-creation guard are proved in
 * `lib/__tests__/customer-fee-column-db.test.ts` against the real migration chain, and where the
 * money lands at completion in `lib/payments/__tests__/customer-fee-fee-row.test.ts`.
 *
 * What this file is for: the two amounts a payment link deals in must never disagree. The provider
 * is asked for one figure and the row stores another only if someone breaks this, and the webhook
 * refuses a payment whose provider amount does not match the stored one
 * (`lib/payments/webhook-handler.ts:104-108`) — so a disagreement here does not quietly take the
 * wrong money, it strands the customer's payment.
 *
 * Every figure here is invented, and the country is the placeholder `ZZ`: no real country's
 * reading, price or plan rate appears anywhere in this file.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

type Row = Record<string, any>;

/** A sale and a fee reading. Neither is a real or planned price. */
const SALE = 4_000;
const PERCENT = 2;

let link: Row | null;
let inserts: Row[];
let charged: number[];
let shopSwitchOn: boolean;
let taxSetting: { data: Row | null; error: Row | null };
let policyEnabled: boolean;
/** What a SECOND read of the settings sees: how a flip or a new version mid-checkout is staged. */
let policyEnabledOnRecheck: boolean | null;
let versionIdOnRecheck: string | null;
let reads: string[];
let route: typeof import('@/app/api/pay-link/pay/route');
let feeRoute: typeof import('@/app/api/pay-link/[token]/fee/route');

function snapshot(enabled: boolean) {
  return {
    fee_policy_enabled: enabled,
    customer_fee: {
      by_country: {
        ZZ: {
          open: true,
          // A flat part of zero and no cap keep the arithmetic a plain percentage, so a reader can
          // check the expected line by eye. The shape itself is the real one the config carries.
          price: { percentage: PERCENT, flat_minor: 0, flat_waived_below_minor: 0, cap_minor: null },
          rounding_unit_minor: 1,
          example_sale_minor: 1_000_00,
          routes: { platform: true, connect: true, byo: true },
          reading: {
            verdict: 'allowed', date_read: '2026-01-01', sources: ['An invented rule'],
            reason: 'Invented for this test', written_by: 'A tester',
            owner_signed_by: 'A tester', owner_signed_at: '2026-01-02',
            review_by: '2026-06-01', document: 'invented.md',
            bank_transfer_sentence_allowed: false,
          },
        },
      },
    },
    pricing_tiers: { free: { feePercentage: 4, feeFlat: 0 } },
  };
}

vi.mock('@/lib/payments/saved-card-compat', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/payments/saved-card-compat')>();
  return { ...actual, classifyBusinessPaymentCredential: async () => ({ classification: 'platform' }) };
});
vi.mock('@/lib/trial-status', () => ({ resolveTrialStatus: async () => false }));
// The country list is loaded from a data file the test environment does not serve; without these
// two the writer fails closed on the currency step, which is itself correct but would leave every
// case below asserting the same "no line" outcome and proving nothing.
vi.mock('@/lib/countries', () => ({ loadCountries: async () => undefined }));
vi.mock('@/lib/constants', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/constants')>();
  return { ...actual, getCurrencyCode: () => 'USD' };
});
const failures: string[] = [];
vi.mock('@/lib/observability/report-failure', () => ({
  reportFailure: (e: Error) => { failures.push(e.message); },
}));

function database() {
  return {
    from(table: string) {
      let operation: 'read' | 'insert' | 'update' = 'read';
      let values: Row = {};
      const execute = () => (async () => {
        reads.push(table);
        if (table === 'payment_links') {
          if (operation === 'update') return { data: null, error: null };
          return { data: link, error: null };
        }
        if (table === 'merchant_tax_settings') return taxSetting;
        if (table === 'customer_fee_shop_settings') {
          return { data: shopSwitchOn ? { enabled: true } : null, error: null };
        }
        if (table === 'businesses') {
          return {
            data: {
              country_code: 'ZZ', subscription_tier: 'free', trial_ends_at: null,
              custom_fee_percentage: null, custom_fee_flat: null,
              payment_gateway: 'paystack', stripe_account_id: null, paystack_subaccount_code: null,
            },
            error: null,
          };
        }
        if (table === 'platform_config_versions') {
          // The first read is the writer's; a second read is the route checking the settings have
          // not moved. Staging a different answer for the second is how a mid-checkout flip or a
          // newly effective version is reproduced.
          const seen = reads.filter((t) => t === 'platform_config_versions').length;
          const second = seen > 1;
          const enabled = second && policyEnabledOnRecheck !== null
            ? policyEnabledOnRecheck : policyEnabled;
          const id = second && versionIdOnRecheck !== null ? versionIdOnRecheck : 'cfg-1';
          return { data: { id, config_snapshot: snapshot(enabled) }, error: null };
        }
        if (table === 'payments') {
          if (operation === 'insert') {
            inserts.push(values);
            return { data: { id: 'pay-1' }, error: null };
          }
          return { data: { id: 'pay-1', gateway_reference: values.gateway_reference ?? 'ref' }, error: null };
        }
        throw new Error(`Unexpected table: ${table}`);
      })();
      const chain: any = {
        select: () => chain, eq: () => chain, lte: () => chain, order: () => chain, limit: () => chain,
        insert: (value: Row) => { operation = 'insert'; values = value; return chain; },
        update: (value: Row) => { operation = 'update'; values = value; return chain; },
        single: execute, maybeSingle: execute,
        then: (resolve: any, reject: any) => execute().then(resolve, reject),
      };
      return chain;
    },
    rpc: vi.fn(async () => ({ data: null, error: null })),
  };
}

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  inserts = []; charged = []; reads = [];
  shopSwitchOn = true; policyEnabled = true;
  taxSetting = { data: { enabled: false }, error: null };
  policyEnabledOnRecheck = null; versionIdOnRecheck = null;
  link = {
    id: 'link', title: 'Synthetic', amount: null, currency: 'USD', uses_count: 0,
    expires_at: null, max_uses: null, business_id: 'business', is_active: true,
    businesses: { name: 'Shop', country_code: 'ZZ', payment_gateway: 'paystack', status: 'active' },
  };
  vi.doMock('@/lib/supabase/service', () => ({ createServiceClient: database }));
  vi.doMock('@/lib/rate-limit', () => ({
    rateLimitResponseAsync: vi.fn(async () => null), getRateLimitKey: () => 'synthetic',
  }));
  vi.doMock('@/lib/logger', () => ({
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), withContext: () => ({ error: vi.fn(), warn: vi.fn() }) },
  }));
  vi.doMock('@/lib/payments/gateway-resolver', () => ({
    resolveBusinessGateway: async () => ({ gateway: 'paystack', currency: 'USD' }),
  }));
  vi.doMock('@/lib/payments/factory', () => ({
    getPaymentGatewayByName: () => ({
      initializePayment: async ({ amount }: { amount: number }) => {
        charged.push(amount);
        return { url: 'https://provider.example/checkout', reference: 'PL-SYNTHETIC' };
      },
    }),
  }));
  route = await import('@/app/api/pay-link/pay/route');
  feeRoute = await import('@/app/api/pay-link/[token]/fee/route');
});

/** What the pay page asks before showing the pay button (6e, F15): the fee and total for `amount`. */
async function preview(amount: number = SALE): Promise<{ status: number; body: Row }> {
  const response = await feeRoute.GET(
    new NextRequest(`http://localhost/api/pay-link/synthetic-link/fee?amount=${amount}`),
    { params: Promise.resolve({ token: 'synthetic-link' }) },
  );
  return { status: response.status, body: await response.json() };
}

/** Press Pay. `expectedTotal` is the total the page showed; omitted, the page showed no fee. */
async function pay(opts: { amount?: number; expectedTotal?: number } = {}) {
  const response = await route.POST(new NextRequest('http://localhost/api/pay-link/pay', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      token: 'synthetic-link', amount: opts.amount ?? SALE, customer_name: 'Guest', customer_phone: '+2348012345678',
      ...(opts.expectedTotal !== undefined && { expected_total: opts.expectedTotal }),
    }),
  }));
  return { status: response.status, row: inserts[0], body: await response.json() as Row };
}

/** The customer's real journey: the page shows the total the server worked out, then they pay it. */
async function payAsShown(amount: number = SALE) {
  const shown = (await preview(amount)).body;
  return pay({ amount, expectedTotal: typeof shown.total_to_pay === 'number' ? shown.total_to_pay : undefined });
}

describe('a payment link where the shop has switched the fee on (F28)', () => {
  /**
   * These cases deliberately do not hard-code what the line comes to. The figure is the shared
   * calculator's, covering Waaiio's own fee as well as the country's reading, and it is proved
   * against its inputs in `customer-fee-writer.test.ts`. Repeating the arithmetic here would only
   * assert that two copies of it agree. What this file must prove is that the route charges and
   * stores the SAME figure, that the figure answers to the sale in front of it, and that it is a
   * money amount a `numeric(20,2)` column can hold.
   */
  it('charges the sale plus the line, and stores the same figure it charged', async () => {
    const { status, row } = await payAsShown();
    expect(status).toBe(200);
    const line = row.customer_fee_amount as number;
    expect(line).toBeGreaterThan(0);
    // Scale 2, because the column rounds silently at that scale rather than refusing.
    expect(Math.round(line * 100) / 100).toBe(line);
    expect(row.amount).toBe(SALE + line);
    // The one assertion that matters most: what the provider was asked for IS what the row stores.
    expect(charged).toEqual([row.amount]);
  });

  it('works the line out on the sale in front of it, not on a figure from the settings', async () => {
    // The settings carry an example sale of their own, used for the shop's preview. A route that
    // passed that along instead of the real sale would still produce a plausible-looking line, and
    // every assertion above would still hold — so the two sales are compared here directly.
    const small = (await payAsShown()).row.customer_fee_amount as number;
    inserts = []; charged = []; reads = [];
    const bigSale = SALE * 3;
    const { status } = await payAsShown(bigSale);
    expect(status).toBe(200);
    const big = inserts[0].customer_fee_amount as number;
    expect(big).toBeGreaterThan(small);
    expect(inserts[0].amount).toBe(bigSale + big);
  });

  it('pins the same figure in the fee basis, so completion can take it back off (S10)', async () => {
    const { row } = await payAsShown();
    expect(row.fee_basis).toEqual({ customer_fee_amount: row.customer_fee_amount });
    // The key and the column can never disagree: both come from the one figure the writer returned.
    expect(row.fee_basis.customer_fee_amount).toBe(row.customer_fee_amount);
  });
});

describe('a payment link that carries no line', () => {
  it('is untouched when the shop has not switched the fee on', async () => {
    shopSwitchOn = false;
    const { status, row } = await pay();
    expect(status).toBe(200);
    expect(row.amount).toBe(SALE);
    expect(row.customer_fee_amount).toBeUndefined();
    expect(row.fee_basis).toBeUndefined();
    expect(charged).toEqual([SALE]);
  });

  it('is untouched while the feature itself is switched off, which is today everywhere', async () => {
    policyEnabled = false;
    const { row } = await pay();
    expect(row.amount).toBe(SALE);
    expect(row.customer_fee_amount).toBeUndefined();
    expect(charged).toEqual([SALE]);
  });
});

describe('the settings move between working the line out and writing the row (6b)', () => {
  it('drops the line when the feature is switched off in between, and charges the sale price', async () => {
    policyEnabledOnRecheck = false;
    const { status, row } = await pay();
    expect(status).toBe(200);
    expect(row.customer_fee_amount).toBeUndefined();
    expect(row.fee_basis).toBeUndefined();
    // Both figures come down together: charging the total while storing the sale price would
    // strand the payment at the webhook's amount check.
    expect(row.amount).toBe(SALE);
    expect(charged).toEqual([SALE]);
  });

  it('drops the line when a different settings version has become effective in between', async () => {
    versionIdOnRecheck = 'cfg-2';
    const { row } = await pay();
    expect(row.customer_fee_amount).toBeUndefined();
    expect(row.amount).toBe(SALE);
    expect(charged).toEqual([SALE]);
  });

  it('keeps the line when nothing moved, so the check is a guard and not a blanket refusal', async () => {
    policyEnabledOnRecheck = true;
    versionIdOnRecheck = 'cfg-1';
    const { row } = await pay({ expectedTotal: (await previewTotalUntracked()) });
    expect(row.customer_fee_amount as number).toBeGreaterThan(0);
    expect(charged).toEqual([row.amount]);
    expect(row.amount).toBeGreaterThan(SALE);
  });
});

/** A preview that does not count as one of the settings reads the re-check cases stage. */
async function previewTotalUntracked(): Promise<number> {
  const { body } = await preview();
  reads = [];
  return body.total_to_pay as number;
}

describe('the pay page shows the fee before the customer pays (6e; F15, F17, F8)', () => {
  it('answers the fee and the total to pay for the amount on screen, as amounts only (S9)', async () => {
    const { status, body } = await preview();
    expect(status).toBe(200);
    expect(Object.keys(body).sort()).toEqual(['amount', 'payment_fee', 'total_to_pay']);
    expect(body.amount).toBe(SALE);
    expect(body.payment_fee).toBeGreaterThan(0);
    expect(body.total_to_pay).toBe(Math.round((SALE + body.payment_fee) * 100) / 100);
  });

  it('shows exactly what the pay route then charges', async () => {
    const shown = (await preview()).body;
    reads = [];
    const { status, row } = await pay({ expectedTotal: shown.total_to_pay });
    expect(status).toBe(200);
    expect(row.customer_fee_amount).toBe(shown.payment_fee);
    expect(row.amount).toBe(shown.total_to_pay);
    expect(charged).toEqual([shown.total_to_pay]);
  });

  it('answers nothing when there is no line, so the page is unchanged (every link today)', async () => {
    policyEnabled = false;
    expect((await preview()).body).toEqual({});
    shopSwitchOn = false; policyEnabled = true;
    expect((await preview()).body).toEqual({});
  });

  it('uses a fixed link\'s own amount, whatever the page sends', async () => {
    link!.amount = SALE;
    const { body } = await preview(1);
    expect(body.amount).toBe(SALE);
  });

  it('answers nothing where the pay route would refuse: business not active, itemized tax, tax unreadable', async () => {
    expect((await preview()).body.payment_fee).toBeGreaterThan(0);
    link!.businesses.status = 'pending';
    expect((await preview()).body).toEqual({});
    link!.businesses.status = 'active';
    taxSetting = { data: { enabled: true }, error: null };
    expect((await preview()).body).toEqual({});
    expect((await pay()).status).toBe(409);
    taxSetting = { data: null, error: { message: 'down' } };
    expect((await preview()).body).toEqual({});
  });

  it('answers nothing for an amount the pay route would refuse', async () => {
    expect((await preview(0)).body).toEqual({});
    expect((await preview(-5)).body).toEqual({});
    expect((await preview(20_000_000)).body).toEqual({});
  });

  it('refuses, before creating anything, a payment whose page showed no fee when one now applies (F17)', async () => {
    const { status, body } = await pay();
    expect(status).toBe(409);
    expect(body.code).toBe('TOTAL_CHANGED');
    expect(body.amount).toBe(SALE);
    expect(body.payment_fee).toBeGreaterThan(0);
    expect(body.total_to_pay).toBe(Math.round((SALE + body.payment_fee) * 100) / 100);
    expect(inserts).toEqual([]);
    expect(charged).toEqual([]);
  });

  it('refuses a total that differs from the one the server works out, even by a cent (F17)', async () => {
    const shown = (await preview()).body;
    reads = [];
    const { status, body } = await pay({ expectedTotal: shown.total_to_pay - 0.01 });
    expect(status).toBe(409);
    expect(body.total_to_pay).toBe(shown.total_to_pay);
    expect(inserts).toEqual([]);
    expect(charged).toEqual([]);
  });

  it('refuses a shown fee when no fee applies any more, and names the plain total', async () => {
    const shown = (await preview()).body;
    reads = [];
    policyEnabled = false;
    const { status, body } = await pay({ expectedTotal: shown.total_to_pay });
    expect(status).toBe(409);
    expect(body.payment_fee).toBeUndefined();
    expect(body.total_to_pay).toBe(SALE);
    expect(inserts).toEqual([]);
  });

  it('holds a fixed link with a line to its amount exactly; the old one-unit slack is gone (F8)', async () => {
    link!.amount = SALE;
    const shown = (await preview()).body;
    reads = [];
    const off = await pay({ amount: SALE - 0.5, expectedTotal: shown.total_to_pay });
    expect(off.status).toBe(400);
    expect(off.body.error).toBe('Amount mismatch');
    expect(inserts).toEqual([]);
    reads = [];
    const exact = await pay({ amount: SALE, expectedTotal: shown.total_to_pay });
    expect(exact.status).toBe(200);
  });

  it('keeps the old one-unit slack on a fixed link with no line', async () => {
    link!.amount = SALE;
    policyEnabled = false;
    const { status, row } = await pay({ amount: SALE - 0.5 });
    expect(status).toBe(200);
    expect(row.amount).toBe(SALE - 0.5);
  });
});
