/**
 * The payment-time writer: whether one payment carries the passed-on fee line, and what happens
 * when it cannot be worked out (#1598@r2: F1, F5–F8, F14; S3, S7, S9, S10).
 *
 * Its subject is the ELIGIBILITY decision and the refusal behaviour. The arithmetic belongs to
 * `computeCustomerFee`, proved exhaustively in `lib/payments/__tests__/customer-fee.test.ts`, and
 * is deliberately not re-proved here: this file asserts that the real chain is reached with the
 * real sale amount, and that every way out of it leaves the payment unharmed.
 *
 * Not a PostgreSQL proof: the table reads are a PostgREST-shaped fixture. Where the figure lands
 * and what the payout then pays is proved in `lib/payments/__tests__/customer-fee-fee-row.test.ts`
 * (the fee row's two amounts) and in `lib/__tests__/customer-fee-column-db.test.ts` (the column,
 * its limits and its pin-at-creation guard, against the real migration chain).
 *
 * Every figure here is invented. No real or planned price appears.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, unknown>;

const h = vi.hoisted(() => ({
  gateway: 'paystack' as string | null,
  classification: 'platform' as string,
  taxEnabled: false,
  switchEnabled: true,
  /** Whether the country is recorded at all, and whether its reading says "allowed". */
  countryOpen: true,
  verdict: 'allowed' as string,
  /** Which routes the country opens, so one closed route can be shown to refuse on its own. */
  routes: { platform: true, platform_split: true, byo: true } as Record<string, boolean>,
  /** The v1 gate. A v0 payment must never carry a line (S14, M-1). */
  feePolicyEnabled: true as unknown,
  /** Reads that fail, each on its own, to reach every `read_failed` path (F14). */
  failConfig: false,
  failBusiness: false,
  failSwitch: false,
  failTax: false,
  /** A country whose price makes the calculator itself refuse (S7's `setting_invalid`). */
  brokenPrice: false,
  country: 'ZZ' as string | null,
  /** The sale's own tax record (S29): what `orders`/`bookings`.tax_snapshot holds for `sale-1`. */
  saleTaxSnapshot: null as unknown,
  failSale: false,
  /** Every table the writer read, in order, so a case can prove a read was or was not made. */
  reads: [] as string[],
}));

/** An invented country entry. Percentages and thresholds are made up for this test. */
function entry() {
  return {
    open: true,
    price: h.brokenPrice
      ? { percentage: 'not a number', flat_minor: 0, flat_waived_below_minor: 0, cap_minor: null }
      : { percentage: 2, flat_minor: 10_000, flat_waived_below_minor: 250_000, cap_minor: 200_000 },
    rounding_unit_minor: 100,
    example_sale_minor: 500_000,
    routes: h.routes,
    reading: {
      verdict: h.verdict,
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
}

function snapshot() {
  return {
    fee_policy_enabled: h.feePolicyEnabled,
    customer_fee: { by_country: h.countryOpen ? { ZZ: entry() } : {} },
    pricing_tiers: {
      free: { feePercentage: 4, feeFlat: 0 },
      growth: { feePercentage: 4, feeFlat: 0 },
      business: { feePercentage: 4, feeFlat: 0 },
    },
  };
}

/** Every table the writer reads, shaped the way PostgREST answers. */
function database() {
  return {
    from(table: string) {
      const filters: Row = {};
      const result = async () => {
        h.reads.push(table);
        if (table === 'orders' || table === 'bookings') {
          if (h.failSale) return { data: null, error: { message: 'synthetic sale read failure' } };
          // Found only when read for this shop too: drop the writer's business filter and the
          // S29 cases below stop seeing the tax record, and fail.
          const mine = filters.id === 'sale-1' && filters.business_id === 'biz-1';
          return { data: mine ? { tax_snapshot: h.saleTaxSnapshot } : null, error: null };
        }
        if (table === 'customer_fee_shop_settings') {
          if (h.failSwitch) return { data: null, error: { message: 'synthetic switch read failure' } };
          // The row is only returned for the business actually asked about: drop the filter from
          // the writer and these tests stop proving anything about this shop in particular.
          const mine = filters.business_id === 'biz-1';
          return { data: mine && h.switchEnabled ? { enabled: true } : null, error: null };
        }
        if (table === 'businesses') {
          if (h.failBusiness) return { data: null, error: { message: 'synthetic business read failure' } };
          return {
            data: filters.id === 'biz-1'
              ? {
                  country_code: h.country,
                  subscription_tier: 'free',
                  custom_fee_percentage: null,
                  custom_fee_flat: null,
                }
              : null,
            error: null,
          };
        }
        if (table === 'platform_config_versions') {
          return h.failConfig
            ? { data: null, error: { message: 'synthetic config read failure' } }
            : { data: { config_snapshot: snapshot() }, error: null };
        }
        if (table === 'merchant_tax_settings') {
          return h.failTax
            ? { data: null, error: { message: 'synthetic tax read failure' } }
            : { data: { enabled: h.taxEnabled }, error: null };
        }
        throw new Error(`Unexpected table: ${table}`);
      };
      const self: Row = {};
      for (const m of ['select', 'order', 'limit', 'is', 'not', 'lte', 'gte', 'lt', 'gt', 'in', 'filter', 'range', 'match']) {
        self[m] = () => self;
      }
      self.eq = (column: string, value: unknown) => { filters[column] = value; return self; };
      self.maybeSingle = result;
      self.single = result;
      self.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => result().then(res, rej);
      return self;
    },
  };
}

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

let resolveCustomerFeeForPayment: typeof import('@/lib/payments/customerFeeWriter').resolveCustomerFeeForPayment;

beforeEach(async () => {
  h.gateway = 'paystack';
  h.classification = 'platform';
  h.taxEnabled = false;
  h.switchEnabled = true;
  h.countryOpen = true;
  h.verdict = 'allowed';
  h.routes = { platform: true, platform_split: true, byo: true };
  h.feePolicyEnabled = true;
  h.failConfig = false;
  h.failBusiness = false;
  h.failSwitch = false;
  h.failTax = false;
  h.brokenPrice = false;
  h.country = 'ZZ';
  h.saleTaxSnapshot = null;
  h.failSale = false;
  h.reads = [];
  vi.resetModules();
  ({ resolveCustomerFeeForPayment } = await import('@/lib/payments/customerFeeWriter'));
});

/** One eligible payment, unless a test has changed something above. */
const ask = (goodsMajor = 7_321, eligibleKind = true) =>
  resolveCustomerFeeForPayment(database() as never, { businessId: 'biz-1', goodsMajor, eligibleKind });

describe('an eligible payment carries a line (F1, F5, S3)', () => {
  it('returns a positive line and the agreeing basis key, from the real chain', async () => {
    const result = await ask();
    expect(result.fee).not.toBeNull();
    expect(result.fee as number).toBeGreaterThan(0);
    // F5/S10: the column's figure and the basis key are the SAME number, from one object.
    expect(result).toMatchObject({ basis: { customer_fee_amount: result.fee } });
  });

  it('works the line out on the sale it was asked about, not a fixed example (S3)', async () => {
    const small = await ask(1_000);
    const large = await ask(50_000);
    expect(small.fee).not.toBeNull();
    expect(large.fee).not.toBeNull();
    // The country's example sale is 500,000 minor units and plays no part in either answer.
    expect(large.fee as number).toBeGreaterThan(small.fee as number);
  });

  it('agrees with the shop-facing chain for the same sale, so a shop is charged what it was shown', async () => {
    const { computeCustomerFeeForGoods } = await import('@/lib/payments/customerFeeShop');
    // Deliberately NOT the country's example sale (500,000 minor): a writer that ignored the
    // amount it was given and used the example would still have passed this.
    const direct = computeCustomerFeeForGoods(7_321 * 100, {
      entry: entry() as never,
      currency: 'USD',
      tier: 'free',
      isInTrial: false,
      customFeePercentage: null,
      customFeeFlat: null,
      country: 'ZZ',
      route: 'platform',
      snapshot: snapshot() as never,
    });
    expect(direct.ok).toBe(true);
    const viaWriter = await ask(7_321);
    expect(Math.round((viaWriter.fee as number) * 100)).toBe(
      (direct as { customerFeeMinor: number }).customerFeeMinor,
    );
  });

  it('never returns a figure the column would refuse (> 0)', async () => {
    for (const goods of [1, 10, 999, 123_456]) {
      const result = await ask(goods);
      if (result.fee !== null) expect(result.fee).toBeGreaterThan(0);
    }
  });
});

describe('what carries no line, and is not a failure (F6)', () => {
  const noCode = async (mutate: () => void) => {
    mutate();
    const result = await ask();
    expect(result.fee).toBeNull();
    // No code: an excluded payment is not something staff are told about.
    expect((result as { code?: string }).code).toBeUndefined();
  };

  it('the shop switch is off', () => noCode(() => { h.switchEnabled = false; }));
  it('the country is not recorded', () => noCode(() => { h.countryOpen = false; }));
  it('the reading does not say allowed', () => noCode(() => { h.verdict = 'unclear'; }));
  it('the route the shop is on is closed', () => noCode(() => { h.routes = { platform: false, platform_split: true, byo: true }; }));
  it('the shop adds tax to its sales', () => noCode(() => { h.taxEnabled = true; }));
  it('the processor is not the one v1 reaches', () => noCode(() => { h.gateway = 'stripe'; }));
  it('the credential is a shape no route covers', () => noCode(() => { h.classification = 'connect'; }));
  it('the shop has no country', () => noCode(() => { h.country = null; }));
  it('the payment is a kind the feature excludes', async () => {
    const result = await ask(5_000, false);
    expect(result.fee).toBeNull();
    expect((result as { code?: string }).code).toBeUndefined();
  });
  it('a sale of nothing', async () => {
    expect((await ask(0)).fee).toBeNull();
  });

  it('the payment is legacy, not v1 — the gate is read strictly (S14, M-1)', async () => {
    for (const gate of [false, undefined, 'true', 1, null]) {
      h.feePolicyEnabled = gate;
      const result = await ask();
      expect(result.fee).toBeNull();
      expect((result as { code?: string }).code).toBeUndefined();
    }
  });
});

describe('eligible but unworkable: the payment still goes ahead (F14, S7)', () => {
  const refusedWith = async (code: string, mutate: () => void) => {
    mutate();
    const result = await ask();
    expect(result.fee).toBeNull();
    expect((result as { code?: string }).code).toBe(code);
  };

  it('the settings cannot be read', () => refusedWith('read_failed', () => { h.failConfig = true; }));
  it('the shop cannot be read', () => refusedWith('read_failed', () => { h.failBusiness = true; }));
  it('the switch cannot be read', () => refusedWith('read_failed', () => { h.failSwitch = true; }));
  it('the tax setting cannot be read', () => refusedWith('read_failed', () => { h.failTax = true; }));
  it('the processor cannot be resolved', () => refusedWith('read_failed', () => { h.gateway = null; }));
  it('the credential is unclear', () => refusedWith('read_failed', () => { h.classification = 'ambiguous'; }));
  it('the credential lookup errored', () => refusedWith('read_failed', () => { h.classification = 'error'; }));
  it("the country's price does not make sense", () => refusedWith('setting_invalid', () => { h.brokenPrice = true; }));

  it('reports one of the four codes the contract names, never anything else', async () => {
    const codes = new Set<string>();
    for (const mutate of [
      () => { h.failConfig = true; },
      () => { h.failSwitch = true; },
      () => { h.brokenPrice = true; },
      () => { h.gateway = null; },
    ]) {
      h.failConfig = false; h.failSwitch = false; h.brokenPrice = false; h.gateway = 'paystack';
      mutate();
      const result = await ask();
      const code = (result as { code?: string }).code;
      if (code) codes.add(code);
    }
    for (const code of codes) {
      expect(['setting_missing', 'setting_invalid', 'read_failed', 'calculator_error']).toContain(code);
    }
  });

  it('never throws, whatever the database does', async () => {
    const exploding = { from() { throw new Error('synthetic client failure'); } };
    await expect(
      resolveCustomerFeeForPayment(exploding as never, { businessId: 'biz-1', goodsMajor: 1_000 }),
    ).resolves.toMatchObject({ fee: null, code: 'read_failed' });
  });
});

describe('the kinds the contract never charges, decided in one place (F24, F27)', () => {
  it('a gift is not charged: the donor has to say yes, and the default is No (F24)', async () => {
    const result = await resolveCustomerFeeForPayment(database() as never, {
      businessId: 'biz-1',
      goodsMajor: 7_321,
      transactionCategory: 'giving',
    });
    expect(result.fee).toBeNull();
    // Not a failure: nobody is told about a payment the contract excludes.
    expect((result as { code?: string }).code).toBeUndefined();
  });

  it('every other category is still charged, so the gate is a list and not a switch', async () => {
    for (const category of ['product', 'ordering', 'booking', 'invoice', 'ticketing', 'scheduling']) {
      const result = await resolveCustomerFeeForPayment(database() as never, {
        businessId: 'biz-1',
        goodsMajor: 7_321,
        transactionCategory: category,
      });
      expect(result.fee, `category ${category} should still carry a line`).not.toBeNull();
    }
  });

  it('a repeat payment is not charged, and its amount stays the goods amount (F27)', async () => {
    const result = await resolveCustomerFeeForPayment(database() as never, {
      businessId: 'biz-1',
      goodsMajor: 7_321,
      isRepeat: true,
    });
    expect(result.fee).toBeNull();
    expect((result as { code?: string }).code).toBeUndefined();
  });

  it('refuses an excluded kind before reading anything at all', async () => {
    // An exploding client proves the refusal happens before the first query: a gate placed after
    // the reads would surface as `read_failed` here instead of a silent, cost-free refusal.
    const exploding = { from() { throw new Error('no read should happen'); } };
    for (const inputs of [
      { businessId: 'biz-1', goodsMajor: 7_321, transactionCategory: 'giving' },
      { businessId: 'biz-1', goodsMajor: 7_321, isRepeat: true },
      { businessId: 'biz-1', goodsMajor: 7_321, eligibleKind: false },
    ]) {
      await expect(resolveCustomerFeeForPayment(exploding as never, inputs))
        .resolves.toEqual({ fee: null });
    }
  });
});

describe('the settings version the line was worked out against (carry-forward 2)', () => {
  it('comes back with the line, so a caller can check it pinned the same one', async () => {
    const result = await ask();
    expect(result.fee).not.toBeNull();
    expect(result).toHaveProperty('configVersionId');
  });

  it('uses a version the caller has already read, instead of reading a second time', async () => {
    // The fixture would answer differently (its country is open); passing a snapshot whose country
    // is shut must win, which is only true if the caller's version is the one actually used.
    const result = await resolveCustomerFeeForPayment(database() as never, {
      businessId: 'biz-1',
      goodsMajor: 7_321,
      transactionCategory: 'product',
      configVersion: {
        id: 'cfg-passed-in',
        snapshot: { fee_policy_enabled: true, customer_fee: { by_country: {} }, pricing_tiers: {} },
      },
    });
    expect(result.fee).toBeNull();
  });

  it('reports the caller\u2019s own version id back, not one it read itself', async () => {
    const result = await resolveCustomerFeeForPayment(database() as never, {
      businessId: 'biz-1',
      goodsMajor: 7_321,
      transactionCategory: 'product',
      configVersion: { id: 'cfg-passed-in', snapshot: snapshot() },
    });
    expect(result.fee).not.toBeNull();
    expect((result as { configVersionId: string }).configVersionId).toBe('cfg-passed-in');
  });
});

describe('a line is pinned only to the version the payment itself pins (carry-forward 2)', () => {
  it('agrees only when both versions are known and the same', async () => {
    const { customerFeeVersionAgrees } = await import('@/lib/payments/customerFeeWriter');
    expect(customerFeeVersionAgrees('cfg-1', 'cfg-1')).toBe(true);
    expect(customerFeeVersionAgrees('cfg-1', 'cfg-2')).toBe(false);
    // Unknown on either side is not agreement: a line whose version cannot be established is
    // dropped, which is the fail-closed direction.
    expect(customerFeeVersionAgrees(null, 'cfg-1')).toBe(false);
    expect(customerFeeVersionAgrees('cfg-1', null)).toBe(false);
    expect(customerFeeVersionAgrees(null, null)).toBe(false);
    expect(customerFeeVersionAgrees(undefined, undefined)).toBe(false);
  });
});

describe('nothing about a country or a customer leaves the writer (S9)', () => {
  it('returns an amount and a code only — no rate, threshold or open state', async () => {
    const ok = await ask();
    expect(Object.keys(ok).sort()).toEqual(['basis', 'configVersionId', 'fee']);
    h.failConfig = true;
    const refused = await ask();
    expect(Object.keys(refused).sort()).toEqual(['code', 'fee']);
  });
});

describe('a sale with a tax record carries no line until S29 is built (6e)', () => {
  const askFor = (entity: { invoiceId?: string; orderId?: string; bookingId?: string }) =>
    resolveCustomerFeeForPayment(database() as never, { businessId: 'biz-1', goodsMajor: 7_321, entity });

  it('an invoice never carries a line, and nothing is read to decide it', async () => {
    const result = await askFor({ invoiceId: 'inv-1' });
    expect(result).toEqual({ fee: null });
    expect(h.reads).toEqual([]);
  });

  it('an order or booking with a tax record carries no line, even with tax switched off', async () => {
    // Every invoice in naira, dollars or pounds stores one even with tax off, and so does an order
    // made from an itemised quote: the tax path would refuse the larger payment.
    h.saleTaxSnapshot = { tax_enabled: false, lines: [] };
    for (const entity of [{ orderId: 'sale-1' }, { bookingId: 'sale-1' }]) {
      const result = await askFor(entity);
      expect(result).toEqual({ fee: null });
    }
  });

  it('an order or booking with no tax record carries its line as before', async () => {
    const order = await askFor({ orderId: 'sale-1' });
    const booking = await askFor({ bookingId: 'sale-1' });
    const none = await ask();
    expect(order.fee as number).toBeGreaterThan(0);
    expect(order.fee).toBe(none.fee);
    expect(booking.fee).toBe(none.fee);
  });

  it('reads the right table for the sale it was given', async () => {
    await askFor({ orderId: 'sale-1' });
    expect(h.reads).toContain('orders');
    expect(h.reads).not.toContain('bookings');
    h.reads = [];
    await askFor({ bookingId: 'sale-1' });
    expect(h.reads).toContain('bookings');
    expect(h.reads).not.toContain('orders');
  });

  it('refuses the line when the tax record cannot be read (F14)', async () => {
    h.failSale = true;
    const result = await askFor({ orderId: 'sale-1' });
    expect(result).toEqual({ fee: null, code: 'read_failed' });
  });

  it('does not read the sale at all when there is no line to keep (every payment today)', async () => {
    h.feePolicyEnabled = false;
    await askFor({ orderId: 'sale-1' });
    expect(h.reads).not.toContain('orders');
  });
});
