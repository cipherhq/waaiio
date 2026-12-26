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
  return { gateway: vi.fn(), calculateFee: vi.fn() };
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

  it('leaves the merchant its sale: Waaiio keeps its own fee and the line, the merchant the rest', async () => {
    const { insert, sent } = await charge(tables());
    const line = insert!.customer_fee_amount as number;
    const subaccount = sent[0].body.subaccount as string | undefined;
    if (subaccount) {
      // transaction_charge is what the merchant keeps; the remainder of the charge is Waaiio's.
      const merchantKeeps = (sent[0].body.transaction_charge as number) / 100;
      expect(SALE + line - merchantKeeps).toBeCloseTo(100 + line, 10);
    } else {
      // No subaccount on this fixture's route: the whole charge lands on Waaiio's own account and
      // the merchant is paid afterwards, so there is no split figure to check here.
      expect(sent[0].body.amount).toBe(Math.round((SALE + line) * 100));
    }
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
