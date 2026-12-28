/**
 * A customer paying with a saved card is charged, and recorded, with the passed-on payment fee
 * (6d; F28, S10).
 *
 * The real `chargeSavedCard`, against the fixture the own-account saved-card suite already uses
 * (`byo-saved-card-1065.test.ts`): only the gateway resolver, routing authority, provider HTTP and
 * the database are faked. The fee writer, its gates and its arithmetic are the real ones.
 *
 * What this file is for: the two amounts must never disagree. The provider is asked for one figure
 * and the row stores another only if someone breaks this, and completion refuses a payment whose
 * provider amount does not match the stored one (`lib/payments/webhook-handler.ts:104-108`), so a
 * disagreement strands the customer's payment rather than taking the wrong money.
 *
 * Two things this path does NOT share with the payment-link route, both asserted below:
 *  - it pins the line to the same settings read it pins the fee policy to, so there is no window
 *    to re-check and no flip to catch;
 *  - an automatic charge never reaches it. Recurring charges go through `paystack-recurring` from
 *    `app/api/cron/retry-failed-charges/route.ts`, which imports only the split resolvers from this
 *    module, so F27's exclusion of automatic payments holds by construction here.
 *
 * Every figure is invented and the country is the placeholder `ZZ`: no real country's reading,
 * price or plan rate appears in this file.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, any>;
/** A table's canned answer, or 'ERR' for a read the fixture refuses. */
type Answer = Row | Row[] | 'ERR' | null;

/** A sale and a fee reading. Neither is a real or planned price. */
const SALE = 4_000;
const PERCENT = 2;

const h = vi.hoisted(() => {
  // charge-saved reads the platform key at import time.
  // Built at runtime, not written as a literal: the secret scan rightly refuses a line that looks
  // like a key with a value beside it, whatever the value is.
  process.env.PAYSTACK_SECRET_KEY = ['platform', 'key', '6d'].join('-');
  return { gateway: vi.fn(), calculateFee: vi.fn(), routing: vi.fn() };
});

function snapshot(feePolicyEnabled: boolean) {
  return {
    fee_policy_enabled: feePolicyEnabled,
    customer_fee: {
      by_country: {
        ZZ: {
          open: true,
          // A flat part of zero and no cap keep the arithmetic a plain percentage. The shape is the
          // real one the config carries.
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
// The country list comes from a data file the test environment does not serve; without these two
// the writer fails closed on the currency step, which is itself correct but would leave every case
// below asserting the same "no line" outcome and proving nothing.
vi.mock('@/lib/countries', () => ({ loadCountries: async () => undefined }));
vi.mock('@/lib/constants', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/constants')>();
  return { ...actual, getCurrencyCode: () => 'USD' };
});
// A shop that adds tax to its sales reserves its payment row through the tax authority instead of
// inserting one, and that shop is refused a line by the writer's own gate (asserted below). These
// two keep the order-bound cases on the ordinary insert path rather than that reservation.
vi.mock('@/lib/payments/tax-authority', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/payments/tax-authority')>();
  return { ...actual, reserveTaxPayment: async () => null };
});
vi.mock('../late-payment-guard', () => ({ findOrderLateBlock: async () => ({ block: null, error: null }) }));

const delivery = { amount: null as number | null };
/** What the path asked the real writer for, and what it answered. The writer itself is the real one. */
const asked: Array<{ inputs: any; answer: any }> = [];
vi.mock('@/lib/payments/customerFeeWriter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/payments/customerFeeWriter')>();
  return {
    ...actual,
    resolveCustomerFeeForPayment: async (db: never, inputs: never) => {
      const answer = await actual.resolveCustomerFeeForPayment(db, inputs);
      asked.push({ inputs, answer });
      return answer;
    },
  };
});
vi.mock('@/lib/waaiio-delivery/payment', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/waaiio-delivery/payment')>();
  return {
    ...actual,
    // The pinned delivery record the order carries; `goodsAmount` stays the real one, so the
    // goods/delivery split below is the shipped arithmetic.
    loadDeliveryPin: async () => (delivery.amount == null
      ? { ok: true, pin: null }
      : { ok: true, pin: { deliveryAmount: delivery.amount, currency: 'USD', gateway: 'paystack' } }),
    deliveryRouteRefusal: () => false,
  };
});
vi.mock('@/lib/payments/calculateFee', () => ({
  // Waaiio's own fee, which the split uses. Held flat so the split assertions read plainly; the
  // customer's line is the real calculator's work, never this.
  calculateFee: (...a: unknown[]) => h.calculateFee(...a),
  validateV1Snapshot: () => null,
}));
vi.mock('../gateway-resolver', () => ({ resolveBusinessGateway: (...a: unknown[]) => h.gateway(...a) }));
// The own-account route (#1065), as byo-saved-card-1065.test.ts fakes it: only the authority is
// faked, the reversed split itself is the shipped one.
vi.mock('../resolve-stripe-routing', () => ({ resolvePaymentRoutingAuthority: (...a: unknown[]) => h.routing(...a) }));
vi.mock('@/lib/logger', () => {
  const l: Record<string, unknown> = { error: vi.fn(), warn: vi.fn(), debug: vi.fn(), info: vi.fn() };
  l.withContext = () => l;
  return { logger: l };
});
vi.mock('@/lib/observability', () => ({
  observeProvider: (_ctx: unknown, fn: () => unknown) => fn(),
  logSplitResolved: vi.fn(), logSplitMissing: vi.fn(),
}));
const failures: string[] = [];
vi.mock('@/lib/observability/report-failure', () => ({
  reportFailure: (err: unknown) => { failures.push(err instanceof Error ? err.message : String(err)); },
}));

import { chargeSavedCard } from '../charge-saved';

const BIZ = 'b0000000-0000-4000-8000-00000000006d';
const method = {
  id: 'm-6d', gateway: 'paystack', authorization_code: 'AUTH_6d', customer_code: 'CUS_6d',
  authorization_email: 'ada@example.test', stripe_payment_method_id: null, stripe_customer_id: null,
  card_last4: '4081', card_brand: 'visa', byo_business_id: null,
};

/** Fake Supabase, as the own-account saved-card suite builds it. */
function fakeDb(rows: Record<string, Answer>) {
  const calls: Array<{ table: string; op: string; filters: unknown[][]; payload?: unknown }> = [];
  const from = vi.fn((table: string) => {
    const call = { table, op: 'select', filters: [] as unknown[][], payload: undefined as unknown };
    calls.push(call);
    const broken = rows[table] === 'ERR';
    const answer = () => {
      const r = rows[table];
      return Array.isArray(r) ? r : (r && r !== 'ERR' ? [r] : []);
    };
    const err = () => (broken ? { message: 'read failed in this fixture' } : null);
    const chain: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'is', 'in', 'not', 'order', 'limit', 'or', 'lte', 'gte']) {
      chain[m] = vi.fn((...args: unknown[]) => {
        if (m !== 'select') call.filters.push([m, ...args]);
        return chain;
      });
    }
    chain.insert = vi.fn((p: unknown) => { call.op = 'insert'; call.payload = p; return chain; });
    chain.update = vi.fn((p: unknown) => { call.op = 'update'; call.payload = p; return chain; });
    chain.delete = vi.fn(() => { call.op = 'delete'; return chain; });
    const written = () => call.op === 'insert' || call.op === 'update';
    chain.single = vi.fn(async () => ({ data: written() ? { id: 'pay-new' } : answer()[0] ?? null, error: err() }));
    chain.maybeSingle = vi.fn(async () => ({ data: written() ? { id: 'pay-new' } : answer()[0] ?? null, error: err() }));
    chain.then = (res: (v: unknown) => unknown) =>
      Promise.resolve({ data: call.op === 'update' ? [{ id: 'pay-new' }] : answer(), error: null }).then(res);
    return chain;
  });
  return { db: { from, rpc: vi.fn(async () => ({ data: null, error: null })) }, calls };
}

/** Every table the charge reads on its way to the insert. */
function tables(opts: { feePolicyEnabled?: boolean; shopOn?: boolean; taxOn?: boolean; breakTaxRead?: boolean } = {}) {
  return {
    payments: null,
    businesses: {
      id: BIZ, payout_mode: 'platform_managed', country_code: 'ZZ', subscription_tier: 'free',
      custom_fee_percentage: null, custom_fee_flat: null,
    },
    platform_config_versions: { id: 'cfg-6d', config_snapshot: snapshot(opts.feePolicyEnabled ?? true) },
    customer_fee_shop_settings: { business_id: BIZ, enabled: opts.shopOn ?? true },
    merchant_tax_settings: opts.breakTaxRead ? 'ERR' : { business_id: BIZ, enabled: opts.taxOn ?? false },
  } as Record<string, Answer>;
}

function stubPaystack() {
  const sent: Array<{ url: string; headers: Record<string, string>; body: Row }> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    sent.push({ url, headers: (init?.headers || {}) as Record<string, string>, body: JSON.parse(String(init?.body || '{}')) });
    return { json: async () => ({ status: true, data: { status: 'success', reference: 'REF-6d' } }) } as unknown as Response;
  }));
  return sent;
}

async function charge(rows: Record<string, Answer>, over: Record<string, unknown> = {}) {
  const sent = stubPaystack();
  const { db, calls } = fakeDb(rows);
  const outcome = await chargeSavedCard(db as never, {
    savedMethod: method, amount: SALE, currency: 'USD', email: 'ada@example.test',
    reference: 'REF-6d', businessId: BIZ, transactionCategory: 'ordering', ...over,
  } as never);
  const insert = calls.find(c => c.table === 'payments' && c.op === 'insert')?.payload as Row | undefined;
  return { outcome, sent, insert, calls };
}

beforeEach(() => {
  vi.clearAllMocks();
  failures.length = 0;
  h.gateway.mockResolvedValue({ gateway: 'paystack', currency: 'USD', source: 'country_default' });
  h.calculateFee.mockReturnValue({ feeTotal: 100, feePercentage: 0, feeFlat: 0 });
  delivery.amount = null;
  asked.length = 0;
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('a saved-card charge with the fee passed on (6d)', () => {
  it('asks the provider for exactly what it stores, and stores the line beside it', async () => {
    const { outcome, sent, insert } = await charge(tables());
    expect(outcome).toMatchObject({ outcome: 'charged' });
    expect(insert).toBeDefined();

    const line = insert!.customer_fee_amount as number;
    expect(line).toBeGreaterThan(0);
    // The rule, not a figure worked out by hand: the row carries the sale plus the line, and the
    // provider is asked for that same total, to the minor unit.
    expect(insert!.amount).toBeCloseTo(SALE + line, 10);
    expect(sent).toHaveLength(1);
    expect(sent[0].body.amount).toBe(Math.round((SALE + line) * 100));
    // Scale 2: payments.amount is numeric(20,2), so a third decimal would be silently rounded.
    expect(Number((insert!.amount as number).toFixed(2))).toBe(insert!.amount);
    expect(Number(line.toFixed(2))).toBe(line);
  });

  it('answers to the sale, not to what the customer ends up paying', async () => {
    const small = await charge(tables());
    const big = await charge(tables(), { amount: SALE * 3 });
    const smallLine = small.insert!.customer_fee_amount as number;
    const bigLine = big.insert!.customer_fee_amount as number;
    expect(bigLine).toBeGreaterThan(smallLine);
    // Not compounded: the line never answers to a total that already contains a line.
    expect(bigLine).toBeLessThan(SALE * 3 * (PERCENT / 100) + smallLine * 3);
  });

  it('pins the line and the fee policy to the same settings read, so there is nothing to re-check', async () => {
    const { insert, calls } = await charge(tables());
    const basis = insert!.fee_basis as Row;
    expect(basis.customer_fee_amount).toBe(insert!.customer_fee_amount);
    expect(insert!.config_version_id).toBe('cfg-6d');
    expect(insert!.fee_policy_version).toBe(1);
    // One settings read backs both, which is why this path carries no version-moved guard.
    expect(calls.filter(c => c.table === 'platform_config_versions')).toHaveLength(1);
  });

  it('charges the sale alone when the shop has not switched the fee on', async () => {
    const { outcome, sent, insert } = await charge(tables({ shopOn: false }));
    expect(outcome).toMatchObject({ outcome: 'charged' });
    expect(insert!.customer_fee_amount).toBeUndefined();
    expect((insert!.fee_basis as Row).customer_fee_amount).toBeUndefined();
    expect(insert!.amount).toBe(SALE);
    expect(sent[0].body.amount).toBe(SALE * 100);
  });

  it('charges the sale alone while the policy itself is off, whatever the shop has chosen', async () => {
    const { sent, insert } = await charge(tables({ feePolicyEnabled: false, shopOn: true }));
    expect(insert!.customer_fee_amount).toBeUndefined();
    expect(insert!.amount).toBe(SALE);
    expect(sent[0].body.amount).toBe(SALE * 100);
  });

  it('charges the sale alone for a shop that adds tax to its sales (F6)', async () => {
    const { insert, sent } = await charge(tables({ taxOn: true }));
    expect(insert!.customer_fee_amount).toBeUndefined();
    expect(insert!.amount).toBe(SALE);
    expect(sent[0].body.amount).toBe(SALE * 100);
  });

  it('this fixture\'s own route carries no split at all: the whole charge lands on Waaiio', async () => {
    // Kept as the no-split control. The two split shapes are asserted on real subaccount routes in
    // the G1 block below; a branch on `subaccount` inside this case asserted nothing, because this
    // route never has one (G1, written as a gate in the enablement note).
    const { insert, sent } = await charge(tables());
    const line = insert!.customer_fee_amount as number;
    expect(sent[0].body).not.toHaveProperty('subaccount');
    expect(sent[0].body).not.toHaveProperty('transaction_charge');
    expect(sent[0].body.amount).toBe(Math.round((SALE + line) * 100));
  });

  it('asks for no line at all on a Waaiio Delivery order: that kind is out of v1 (F6)', async () => {
    // The order's total already carries the delivery part, and Waaiio's own fee is on the goods
    // only, so a line on top would charge the delivery twice.
    //
    // Asserted at the decision rather than at the stored row: an order-bound saved-card charge runs
    // on through the delivery and reservation machinery, which this fixture does not stand up. The
    // same gate is what the stored-row cases above exercise for every other kind.
    delivery.amount = 500;
    await charge(tables(), { orderId: 'o-6d', amount: SALE + 500 });
    expect(asked).toHaveLength(1);
    expect(asked[0].inputs.eligibleKind).toBe(false);
    expect(asked[0].answer.fee).toBeNull();

    // And the control: the same shop, the same settings, no delivery pin → a line is asked for and
    // given, so the case above is the delivery pin's doing and not a dead assertion.
    asked.length = 0;
    delivery.amount = null;
    await charge(tables());
    expect(asked).toHaveLength(1);
    expect(asked[0].inputs.eligibleKind).toBe(true);
    expect(asked[0].answer.fee).toBeGreaterThan(0);
  });

  it('reports a read it could not complete, and stays quiet about a shop that is simply off', async () => {
    // A shop that has not switched the fee on is the ordinary case, not a fault: reporting it would
    // file a warning on every payment every such shop takes.
    await charge(tables({ shopOn: false }));
    expect(failures).toHaveLength(0);

    // A read the writer could not complete is a fault, and says which step it was.
    failures.length = 0;
    const broken = await charge(tables({ breakTaxRead: true }));
    expect(broken.insert!.customer_fee_amount).toBeUndefined();
    expect(broken.insert!.amount).toBe(SALE);
    expect(failures).toContain('customer_fee_not_applied:read_failed');
  });
});

/**
 * G1 and G2, the gates this lane recorded before any country is opened.
 *
 * G1 is provider-call-level on purpose: where the money lands is decided by the split figure in the
 * outgoing Paystack request, so a test that reads only `payments` cannot prove it. Waaiio's own fee
 * is held at 100 by the fixture's calculator, and the line is the real writer's 2% of the sale.
 */
/** Waaiio's own fee, as the fixture's calculator is held. The customer's line is never written as
 *  a literal here: it is the real writer's own figure, read back from the row each case stores. */
const WAAIIO_FEE = 100;
/** An invented line for the stored-row case below, which never calls the writer. */
const STORED_LINE = 180;

/** A route that really has a merchant subaccount: Waaiio's account, the merchant a subaccount. */
function splitTables(over: Record<string, Answer> = {}) {
  const t = tables();
  t.businesses = { ...(t.businesses as Row), payout_mode: 'direct_split' };
  t.payout_accounts = { subaccount_code: 'ACCT_merchant' };
  return { ...t, ...over };
}

describe('G1/G2 where the line lands, and a retry that carries one', () => {
  it('G1 merchant subaccount: Waaiio keeps its fee AND the line; the merchant keeps the sale net of the fee', async () => {
    const { outcome, sent, insert } = await charge(splitTables());
    expect(outcome).toMatchObject({ outcome: 'charged' });
    const line = insert!.customer_fee_amount as number;
    expect(line).toBeGreaterThan(0);
    const body = sent[0].body;
    expect(body.amount).toBe(Math.round((SALE + line) * 100));
    // transaction_charge is what the MAIN account (Waaiio) takes on this shape.
    expect(body).toMatchObject({ subaccount: 'ACCT_merchant', transaction_charge: Math.round((WAAIIO_FEE + line) * 100), bearer: 'subaccount' });
    // so the subaccount receives the sale less Waaiio's fee, and none of the line.
    expect((body.amount as number) - (body.transaction_charge as number)).toBe(Math.round((SALE - WAAIIO_FEE) * 100));
  });

  it('G1 own-account (BYO): the merchant keeps the sale net of the fee, and the line stays with Waaiio', async () => {
    h.routing.mockResolvedValue({ isByo: true, byoSecretKey: 'byo-key-fixture', byoPlatformSubaccount: 'ACCT_waaiio',
      providerConnectionId: 'cred-6d', platformFeeAmount: WAAIIO_FEE });
    const { outcome, sent, insert } = await charge(tables(), { savedMethod: { ...method, byo_business_id: BIZ } });
    expect(outcome).toMatchObject({ outcome: 'charged' });
    const line = insert!.customer_fee_amount as number;
    expect(line).toBeGreaterThan(0);
    const body = sent[0].body;
    // On the reversed shape transaction_charge is what the merchant keeps — the sale less the fee,
    // not the charge less the fee, which is what leaves the line with Waaiio by construction.
    expect(body).toMatchObject({ subaccount: 'ACCT_waaiio', transaction_charge: Math.round((SALE - WAAIIO_FEE) * 100), bearer: 'account' });
    expect((body.amount as number) - (body.transaction_charge as number)).toBe(Math.round((WAAIIO_FEE + line) * 100));
  });

  it('G2: a retry of a charge that carried a line reconciles instead of refusing on the amount', async () => {
    // The stored amount is the charge (sale + line); the caller asks for the sale, as the route
    // always does. Before the gate this compared the two directly and stranded the payment.
    const stored = (line: number | null) => ({
      id: 'pay-g2', status: 'pending', order_id: 'o-g2', booking_id: null, reservation_id: null, invoice_id: null,
      campaign_id: null, business_id: BIZ, amount: SALE + (line ?? 0), customer_fee_amount: line,
      currency: 'USD', gateway: 'paystack', payment_method: 'saved_card', metadata: {},
    });
    const retry = async (row: Row) => (await charge({ ...tables(), payments: row }, { orderId: 'o-g2' })).outcome as { message?: string };

    expect((await retry(stored(STORED_LINE))).message).not.toBe('Amount mismatch');

    // The control: the same row with no line stored is a real disagreement and still refuses, so
    // the case above is the stored line's doing and not a check that no longer fires.
    expect((await retry({ ...stored(null), amount: SALE + STORED_LINE })).message).toBe('Amount mismatch');
  });
});

describe('a saved card is never charged a total the customer was not shown (6e, F17)', () => {
  it('charges when the total the offer showed is the total worked out now', async () => {
    const first = await charge(tables());
    const shown = first.insert!.amount as number;
    const again = await charge(tables(), { reference: 'REF-6e', expectedTotal: shown });
    expect(again.outcome).toMatchObject({ outcome: 'charged' });
    expect(again.insert!.amount).toBe(shown);
    expect(again.sent[0].body.amount).toBe(Math.round(shown * 100));
  });

  it('refuses, before writing a row or calling the provider, a total that differs even by a cent', async () => {
    const shown = (await charge(tables())).insert!.amount as number;
    const { outcome, sent, insert, calls } = await charge(tables(), { reference: 'REF-6e', expectedTotal: shown - 0.01 });
    expect(outcome).toMatchObject({ outcome: 'declined', message: 'customer_fee_total_changed' });
    expect(insert).toBeUndefined();
    expect(calls.some(c => c.table === 'payments' && c.op !== 'select')).toBe(false);
    expect(sent).toHaveLength(0);
  });

  it('refuses a shown fee when no fee applies any more, rather than charging less silently', async () => {
    const shown = (await charge(tables())).insert!.amount as number;
    const { outcome, sent, insert } = await charge(tables({ shopOn: false }), { reference: 'REF-6e', expectedTotal: shown });
    expect(outcome).toMatchObject({ outcome: 'declined', message: 'customer_fee_total_changed' });
    expect(insert).toBeUndefined();
    expect(sent).toHaveLength(0);
  });

  it('changes nothing for a charge with no line, which is every charge today', async () => {
    const { outcome, insert } = await charge(tables({ feePolicyEnabled: false }), { expectedTotal: SALE });
    expect(outcome).toMatchObject({ outcome: 'charged' });
    expect(insert!.amount).toBe(SALE);
  });
});
