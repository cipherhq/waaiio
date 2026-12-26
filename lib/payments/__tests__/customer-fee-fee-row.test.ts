/**
 * Where the money lands when a customer paid the payment fee (#1598@r2: F4; S1, S2, S4, S5).
 *
 * This is the single most dangerous line in the whole feature, so it gets its own file.
 *
 * `recordPlatformFee` reads one amount for two different purposes: it works Waaiio's fee out from
 * it, and it writes it into `platform_fees.transaction_amount`. A shop's payout is the sum of
 * `transaction_amount` minus its fees (`supabase/migrations/662_*.sql:111`). So:
 *
 *   - the fee must be worked out on the SALE price, or Waaiio charges a fee on its own fee;
 *   - the column must stay the WHOLE amount charged, or the line the customer paid to cover the
 *     fee never reaches the shop and stays with Waaiio instead.
 *
 * The two assertions are made on the same inserted row, and the mutation that lowers the column to
 * the sale price — the obvious "fix", and what Waaiio Delivery correctly does with its own money —
 * fails this file.
 *
 * Every figure here is invented.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * A sale, and a line on top of it. Neither is a real or planned price.
 *
 * The line is bigger than Waaiio's own fee on the sale on purpose: that is what a real line is for
 * (it has to cover Waaiio's fee AND the gateway's cut on the whole charged total), and it is what
 * makes the payout assertion below a true statement rather than a coincidence of small numbers.
 */
const SALE = 10_000;
const LINE = 1_200;
const CHARGED = SALE + LINE;

vi.mock('@/lib/trial-status', () => ({ resolveTrialStatus: async () => false }));
// No `orderId` is passed below, which is what keeps the Waaiio Delivery branch out of these
// cases: delivery is excluded from the feature (F6) and has its own proofs. The fee row's
// `order_id` plays no part in either assertion here.

type Row = Record<string, unknown>;

/**
 * Just enough of the database for one v1 fee row, with every insert captured.
 *
 * `pricing_tiers` gives a flat 10% so the expected fee is arithmetic anyone can check by eye:
 * 10% of the sale is 1,000, and 10% of the charged total would be 1,025.
 */
function client(opts: { feeBasis: Row; feePolicyVersion: number; storedLine?: number | null }) {
  const inserts: { table: string; row: Row }[] = [];
  const supabase = {
    inserts,
    from(table: string) {
      const self: Row = {};
      for (const m of ['select', 'eq', 'order', 'limit', 'lte', 'is', 'not', 'in']) self[m] = () => self;
      const data = () => {
        if (table === 'businesses') {
          return {
            subscription_tier: 'free',
            trial_ends_at: null,
            payout_mode: 'standard',
            reseller_id: null,
            custom_fee_percentage: null,
            custom_fee_flat: null,
            country_code: 'ZZ',
          };
        }
        if (table === 'payments') return { customer_fee_amount: opts.storedLine ?? null };
        if (table === 'platform_config_versions') {
          return {
            id: 'cfg-1',
            config_snapshot: {
              fee_policy_enabled: true,
              pricing_tiers: {
                free: { feePercentage: 10, feeFlat: 0 },
                growth: { feePercentage: 10, feeFlat: 0 },
                business: { feePercentage: 10, feeFlat: 0 },
              },
            },
          };
        }
        return {};
      };
      self.single = async () => ({ data: data(), error: null });
      self.maybeSingle = async () => ({ data: data(), error: null });
      self.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: data(), error: null }).then(res);
      self.insert = async (row: Row) => { inserts.push({ table, row }); return { data: null, error: null }; };
      self.update = () => self;
      return self;
    },
    rpc: async () => ({ data: null, error: null }),
  };
  return supabase;
}

/**
 * Imported ONCE, not per case.
 *
 * `process-success.ts` pulls in a large module graph, and importing it inside a test makes that
 * test pay the cold import against vitest's 5-second limit — which passes on a warm local cache and
 * fails in CI, where the cache is always cold. Measured: the first case timed out at 5,000 ms with
 * a per-case import and passes in milliseconds with this one. The mocks above are static for the
 * whole file, so nothing needed resetting between cases anyway; each case gets a fresh client.
 */
let recordPlatformFee: typeof import('@/lib/payments/process-success').recordPlatformFee;
beforeAll(async () => {
  ({ recordPlatformFee } = await import('@/lib/payments/process-success'));
}, 60_000);

async function recordOne(opts: Parameters<typeof client>[0]) {
  const supabase = client(opts);
  await recordPlatformFee(supabase as never, {
    businessId: 'biz-1',
    paymentId: 'pay-1',
    paymentAmount: CHARGED,
    feePolicyVersion: opts.feePolicyVersion,
    configVersionId: 'cfg-1',
    transactionCategory: 'product',
    feeBasis: opts.feeBasis as Record<string, unknown>,
  });
  const fee = supabase.inserts.find((i) => i.table === 'platform_fees');
  expect(fee, 'a platform_fees row was inserted').toBeTruthy();
  return fee!.row;
}

/** The v1 basis a 6a payment pins, line included. */
const V1_BASIS = {
  payment_routing: 'platform',
  tier: 'free',
  is_in_trial: false,
  custom_fee_percentage: null,
  custom_fee_flat: null,
  country: 'ZZ',
  customer_fee_amount: LINE,
};

describe('a pinned (v1) payment whose customer paid the fee', () => {
  it('keeps the WHOLE amount charged in transaction_amount (S1 — the shop is paid the line back)', async () => {
    const row = await recordOne({ feeBasis: V1_BASIS, feePolicyVersion: 1 });
    expect(row.transaction_amount).toBe(CHARGED);
  });

  it('works Waaiio\u2019s fee out on the SALE price, not on the sale plus the line (F4)', async () => {
    const row = await recordOne({ feeBasis: V1_BASIS, feePolicyVersion: 1 });
    // 10% of the sale. 10% of the charged total would be 1,025.
    expect(row.fee_total).toBe(SALE * 0.1);
    expect(row.fee_total).not.toBe(CHARGED * 0.1);
  });

  it('leaves the shop its sale price once Waaiio has taken its fee (B3, the whole point)', async () => {
    const row = await recordOne({ feeBasis: V1_BASIS, feePolicyVersion: 1 });
    // What the payout pays on this row, by M662's own arithmetic: gross minus the fee.
    const payout = (row.transaction_amount as number) - (row.fee_total as number);
    // The shop keeps its sale price, plus the part of the line that covered Waaiio's own fee.
    expect(payout).toBeGreaterThanOrEqual(SALE);
  });
});

describe('a payment with no line is untouched by this slice (M-1)', () => {
  it('a v1 payment without the key keeps the old behaviour exactly', async () => {
    const { customer_fee_amount: _omitted, ...bare } = V1_BASIS;
    const row = await recordOne({ feeBasis: bare, feePolicyVersion: 1 });
    expect(row.transaction_amount).toBe(CHARGED);
    // No line to take off, so the fee is worked out on the whole payment, as it always was.
    expect(row.fee_total).toBe(CHARGED * 0.1);
  });

  it('a nonsense key is ignored rather than trusted (S10)', async () => {
    for (const bad of [0, -5, 'lots', null, CHARGED, CHARGED + 1]) {
      const row = await recordOne({
        feeBasis: { ...V1_BASIS, customer_fee_amount: bad },
        feePolicyVersion: 1,
      });
      expect(row.transaction_amount).toBe(CHARGED);
      // A line at or above the whole payment, or no line at all, leaves the basis as it was.
      expect(row.fee_total).toBe(CHARGED * 0.1);
    }
  });
});

describe('a legacy (v0) payment is asked about its own row (S4)', () => {
  /**
   * The v0 path does not read the pinned snapshot at all: it resolves the rate itself, from the
   * platform settings, which is the whole point of the two-function trap. So these cases assert
   * the RULE rather than a rate — whatever the legacy rate turns out to be, the fee must be that
   * rate applied to the sale price and not to the charged total. Written this way deliberately:
   * a hard-coded figure here would break the day the legacy default changes, and would prove
   * nothing about which amount was used.
   */
  it('takes the line off the fee basis when the row carries one, and still stores the full amount', async () => {
    const withLine = await recordOne({ feeBasis: {}, feePolicyVersion: 0, storedLine: LINE });
    const without = await recordOne({ feeBasis: {}, feePolicyVersion: 0, storedLine: null });

    // The column is the whole amount charged in both cases.
    expect(withLine.transaction_amount).toBe(CHARGED);
    expect(without.transaction_amount).toBe(CHARGED);

    // And the fee shrinks by exactly the share the line is of the charged total: the same rate on
    // the sale price instead of on the sale plus the line.
    expect(withLine.fee_total as number).toBeLessThan(without.fee_total as number);
    expect((withLine.fee_total as number) / (without.fee_total as number))
      .toBeCloseTo(SALE / CHARGED, 3);
  });

  it('is unchanged when its row carries none', async () => {
    const without = await recordOne({ feeBasis: {}, feePolicyVersion: 0, storedLine: null });
    expect(without.transaction_amount).toBe(CHARGED);
    // Nothing to take off, so the legacy rate falls on the whole payment, exactly as before 6a.
    const bare = await recordOne({ feeBasis: {}, feePolicyVersion: 0, storedLine: 0 });
    expect(bare.fee_total).toBe(without.fee_total);
  });
});

/**
 * The condition the CTO set for letting a pay-link row stay v0 and carry the line in its column
 * rather than converting that whole path to a pinned (v1) payment (decision 2026-12-26).
 *
 * A pay-link payment completes through the same chain as a checkout payment — the webhook, then
 * `processPaystackChargeSuccess` (`lib/payments/webhook-handler.ts:38`), `reconcilePayment`
 * (`reconcile.ts:184`), `processSuccessfulPayment`, and finally this function — so the question is
 * not whether it arrives here, but whether arriving as a v0 row changes where the money lands.
 */
describe('a v0 row with a line lands the money exactly where a v1 one does (6b)', () => {
  it('stores the same amount, and leaves the shop the same sale price', async () => {
    const v1 = await recordOne({ feeBasis: V1_BASIS, feePolicyVersion: 1 });
    const v0 = await recordOne({ feeBasis: {}, feePolicyVersion: 0, storedLine: LINE });

    // The column is the whole charge either way, so a shop's payout gross is the same.
    expect(v0.transaction_amount).toBe(CHARGED);
    expect(v1.transaction_amount).toBe(v0.transaction_amount);

    // And the shop is left its sale price either way, which is the promise the feature makes.
    expect(CHARGED - (v0.fee_total as number)).toBeGreaterThanOrEqual(SALE);
    expect(CHARGED - (v1.fee_total as number)).toBeGreaterThanOrEqual(SALE);
  });

  it('works the fee out on the sale price in both, proved by the same shrink in each', async () => {
    // Stated as a ratio rather than a figure on purpose. The v0 path resolves its own rate from
    // the platform settings while v1 reads the rate pinned on the payment, so the two absolute
    // fees need not match and matching them would prove nothing. What must match — and is the
    // whole of the money rule — is that each takes the line off BEFORE applying its own rate.
    const v1WithLine = await recordOne({ feeBasis: V1_BASIS, feePolicyVersion: 1 });
    const v1NoLine = await recordOne({
      feeBasis: { ...V1_BASIS, customer_fee_amount: undefined }, feePolicyVersion: 1,
    });
    const v0WithLine = await recordOne({ feeBasis: {}, feePolicyVersion: 0, storedLine: LINE });
    const v0NoLine = await recordOne({ feeBasis: {}, feePolicyVersion: 0, storedLine: null });

    const v1Shrink = (v1WithLine.fee_total as number) / (v1NoLine.fee_total as number);
    const v0Shrink = (v0WithLine.fee_total as number) / (v0NoLine.fee_total as number);
    expect(v1Shrink).toBeCloseTo(SALE / CHARGED, 3);
    expect(v0Shrink).toBeCloseTo(SALE / CHARGED, 3);
    expect(v0Shrink).toBeCloseTo(v1Shrink, 6);
  });
});
