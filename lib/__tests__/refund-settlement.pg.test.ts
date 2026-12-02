/**
 * M570: one settlement line per refund of Waaiio-held money (real PostgreSQL,
 * every migration replayed, production default privileges: a clone of the
 * catalog oracle's database).
 *
 * Each refund goes through the app's own entry point, public.finalize_refund_execution,
 * called as service_role. "Owed" below is the sale's settlement on its own:
 * sale - Waaiio fee (0 when waived) - recorded provider fee + every line of the
 * sale, with fee rows of sales refunded in full left out (as the tax projection
 * does). Payouts do not change any line.
 *
 * Fails, never skips, without a disposable local database.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the refund settlement tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

pg.types.setTypeParser(1700, Number);
const pool = new pg.Pool({ connectionString: url, max: 6 });
const q = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows;
const owner = randomUUID();

afterAll(async () => { await pool.end(); });
beforeAll(async () => {
  await q(`ALTER TABLE auth.users DISABLE TRIGGER ALL;
    INSERT INTO auth.users (id) VALUES ('${owner}') ON CONFLICT DO NOTHING;
    ALTER TABLE auth.users ENABLE TRIGGER ALL;
    INSERT INTO public.profiles (id, first_name, last_name, email) VALUES ('${owner}', 'Refund', 'Owner', 'refund-${owner}@test.local') ON CONFLICT DO NOTHING;`);
});

async function shop(country: 'NG' | 'US' = 'NG'): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO public.businesses (id, owner_id, name, slug, address, city, phone, status, subscription_tier, country_code, payout_mode)
    VALUES ($1::uuid, $2, 'Refund shop', 'refund-' || $1::text, '1 St', 'City', '+2348000000570', 'active', 'free', $3, 'platform')`, [id, owner, country]);
  return id;
}

type Sale = { id: string; fee: string; shop: string; currency: string };
/** A paid sale and its fee row. direct=false is Waaiio-held money. */
async function sale(shopId: string, o: { amount?: number; currency?: string; pct?: number; flat?: number; gw?: number; direct?: boolean; waived?: boolean; gateway?: string } = {}): Promise<Sale> {
  const id = randomUUID(), fee = randomUUID();
  const amount = o.amount ?? 100000, currency = o.currency ?? 'NGN', pct = o.pct ?? 3, flat = o.flat ?? 0;
  const gw = o.gw ?? (currency === 'NGN' ? 1600 : 0);
  const total = Math.round((amount * pct / 100 + flat) * 100) / 100;
  await q(`INSERT INTO public.payments (id, business_id, amount, currency, gateway, gateway_reference, status, paid_at, gateway_fee)
    VALUES ($1::uuid, $2, $3, $4, $5, 'ref-' || $1::text, 'success', now(), $6)`, [id, shopId, amount, currency, o.gateway ?? (currency === 'NGN' ? 'paystack' : 'stripe'), gw]);
  await q(`INSERT INTO public.platform_fees (id, business_id, payment_id, is_direct_transfer, transaction_amount, fee_percentage, fee_flat, fee_total, gateway_fee, waived, tier)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'free')`, [fee, shopId, id, o.direct ?? false, amount, pct, flat, total, gw, o.waived ?? false]);
  return { id, fee, shop: shopId, currency };
}

/** A refund the provider confirmed, then finalized through the app's RPC as service_role. */
async function refund(s: Sale, amount: number): Promise<{ id: string; result: Record<string, unknown> }> {
  const id = randomUUID();
  await q(`INSERT INTO public.refunds (id, payment_id, business_id, amount, status, gateway, refund_type, initiated_by, dispatched_at, gateway_refund_reference)
    VALUES ($1::uuid, $2, $3, $4, 'provider_success_unfinalized', 'paystack', 'partial', $5, now(), 'rf-' || $1::text)`, [id, s.id, s.shop, amount, owner]);
  return { id, result: await finalize(id) };
}
async function finalize(refundId: string): Promise<Record<string, unknown>> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL ROLE service_role');
    const { rows } = await c.query('SELECT public.finalize_refund_execution($1) AS r', [refundId]);
    await c.query('COMMIT');
    return rows[0].r;
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
async function lines(s: Sale) {
  // refund_id read through to_jsonb so the same file runs (and fails on values) before M570.
  return q(`SELECT a.amount, (to_jsonb(a) ->> 'refund_id') AS refund_id, a.payout_id, a.tax_refund_id, a.applied_to_payout_id, a.currency
    FROM public.payout_adjustments a WHERE a.payment_id = $1 ORDER BY a.created_at, a.amount`, [s.id]);
}
async function fee(s: Sale) {
  const [f] = await q('SELECT fee_total, refunded_at IS NOT NULL AS refunded FROM public.platform_fees WHERE id = $1', [s.fee]);
  return f as { fee_total: number; refunded: boolean };
}
/** The sale's settlement on its own (see header). */
async function owed(s: Sale): Promise<number> {
  const [r] = await q(`SELECT COALESCE((SELECT sum(f.transaction_amount - CASE WHEN f.waived THEN 0 ELSE f.fee_total END - f.gateway_fee)
      FROM public.platform_fees f WHERE f.payment_id = $1 AND f.is_direct_transfer = false AND f.refunded_at IS NULL), 0)
    + COALESCE((SELECT sum(amount) FROM public.payout_adjustments WHERE payment_id = $1), 0) AS v`, [s.id]);
  return Math.round(Number(r.v) * 100) / 100;
}
/** A paid payout covering today, as the database owner (the app cannot create payouts after M570). */
async function paidPayout(shopId: string, currency: string, net = 95400): Promise<string> {
  const [p] = await q(`INSERT INTO public.business_payouts (business_id, period_start, period_end, gross_amount, platform_fee, net_amount, status, currency)
    VALUES ($1, CURRENT_DATE - 1, CURRENT_DATE + 1, $3, 0, $3, 'paid', $2) RETURNING id`, [shopId, currency, net]);
  return p.id;
}

describe('AT-01 part refunds (F1, F3)', () => {
  it('NG: 40,000 of 100,000 back leaves 56,600; one refund line of -40,000, no payout link', async () => {
    const s = await sale(await shop());
    const r = await refund(s, 40000);
    expect(r.result).toMatchObject({ finalized: true, fully_refunded: false });
    expect(await fee(s)).toEqual({ fee_total: 1800, refunded: false });
    expect(await lines(s)).toEqual([{ amount: -40000, refund_id: r.id, payout_id: null, tax_refund_id: null, applied_to_payout_id: null, currency: 'NGN' }]);
    expect(await owed(s)).toBe(56600);
  });

  it('US: $4,000 of $10,000 back with a recorded $290.30 Stripe fee leaves $5,529.70', async () => {
    const s = await sale(await shop('US'), { amount: 10000, currency: 'USD', gw: 290.3 });
    await refund(s, 4000);
    expect(await fee(s)).toEqual({ fee_total: 180, refunded: false });
    expect(await owed(s)).toBe(5529.7);
  });

  it('30,000 + 30,000 back leaves 37,200; the lines add up to -60,000', async () => {
    const s = await sale(await shop());
    await refund(s, 30000);
    await refund(s, 30000);
    expect((await lines(s)).map(l => l.amount)).toEqual([-30000, -30000]);
    expect(await fee(s)).toEqual({ fee_total: 1200, refunded: false });
    expect(await owed(s)).toBe(37200);
  });

  it('1.5%: three refunds of 1,001 take off 45.05, the same as one refund of 3,003 (not 45.06)', async () => {
    const id = await shop();
    const split = await sale(id, { pct: 1.5 });
    for (let i = 0; i < 3; i++) await refund(split, 1001);
    const whole = await sale(id, { pct: 1.5 });
    await refund(whole, 3003);
    expect(await fee(split)).toEqual({ fee_total: 1454.95, refunded: false });
    expect(await fee(whole)).toEqual({ fee_total: 1454.95, refunded: false });
    expect(await owed(split)).toBe(await owed(whole));
  });

  it('US 3 x $33.33 of a $100 sale at 3%: fee left $0.00, owed $0.01; the last cent ends the sale at the provider fee', async () => {
    const s = await sale(await shop('US'), { amount: 100, currency: 'USD', gw: 3.2 });
    for (let i = 0; i < 3; i++) await refund(s, 33.33);
    expect(await fee(s)).toEqual({ fee_total: 0, refunded: false });
    expect(await owed(s)).toBe(Math.round((100 - 99.99 - 0 - 3.2) * 100) / 100);
    const last = await refund(s, 0.01);
    expect(last.result).toMatchObject({ fully_refunded: true });
    expect(await owed(s)).toBe(-3.2);
  });
});

describe('AT-02 full refunds (F2, F6, F8)', () => {
  it('NG full refund: the merchant owes the recorded provider fee, -1,600; Waaiio fee given back', async () => {
    const s = await sale(await shop());
    const r = await refund(s, 100000);
    expect(r.result).toMatchObject({ finalized: true, fully_refunded: true });
    expect(await fee(s)).toEqual({ fee_total: 0, refunded: true });
    expect((await lines(s)).map(l => [l.amount, l.refund_id])).toEqual([[-1600, r.id]]);
    expect(await owed(s)).toBe(-1600);
  });

  it('US full refund: -$290.30', async () => {
    const s = await sale(await shop('US'), { amount: 10000, currency: 'USD', gw: 290.3 });
    await refund(s, 10000);
    expect(await owed(s)).toBe(-290.3);
  });

  it('recorded provider fee 0: a full refund costs the merchant 0 (one line of 0)', async () => {
    const s = await sale(await shop('US'), { amount: 10000, currency: 'USD', gw: 0 });
    const r = await refund(s, 10000);
    expect((await lines(s)).map(l => [l.amount, l.refund_id])).toEqual([[0, r.id]]);
    expect(await owed(s)).toBe(0);
  });

  it('after a paid payout: same line, no payout link, and Waaiio fee is given back (sale ends at -1,600, not -100,000)', async () => {
    const id = await shop();
    const s = await sale(id);
    await paidPayout(id, 'NGN');
    const r = await refund(s, 100000);
    expect(await lines(s)).toEqual([{ amount: -1600, refund_id: r.id, payout_id: null, tax_refund_id: null, applied_to_payout_id: null, currency: 'NGN' }]);
    expect(await owed(s)).toBe(-1600);
  });
});

describe('AT-04 part, then the rest (F4)', () => {
  it('40,000 then 60,000 = one full refund: lines -40,000 then +38,400; sale ends at -1,600', async () => {
    const s = await sale(await shop());
    await refund(s, 40000);
    const rest = await refund(s, 60000);
    expect(rest.result).toMatchObject({ fully_refunded: true });
    expect((await lines(s)).map(l => l.amount)).toEqual([-40000, 38400]);
    expect(await owed(s)).toBe(-1600);
  });

  it('the payment status is not what decides "full": the total refunded reaching the sale is', async () => {
    const s = await sale(await shop());
    await refund(s, 99999.99);
    expect(await owed(s)).toBe(Math.round((100000 - 99999.99 - 0 - 1600) * 100) / 100);
    await refund(s, 0.01);
    expect(await owed(s)).toBe(-1600);
  });
});

describe('AT-05 before or after payout: same total (F5, F11)', () => {
  it('a part refund writes the same line with or without a paid payout covering the sale', async () => {
    const before = await sale(await shop());
    const afterShop = await shop();
    const after = await sale(afterShop);
    await paidPayout(afterShop, 'NGN');
    await refund(before, 40000);
    await refund(after, 40000);
    expect((await lines(before)).map(l => [l.amount, l.payout_id])).toEqual([[-40000, null]]);
    expect((await lines(after)).map(l => [l.amount, l.payout_id])).toEqual([[-40000, null]]);
    expect(await owed(before)).toBe(await owed(after));
  });

  it('a refund touches only its own sale: another sale, currency and shop keep no line and their fee', async () => {
    const id = await shop();
    const a = await sale(id), b = await sale(id), usd = await sale(id, { amount: 10000, currency: 'USD', gw: 290.3 });
    const other = await sale(await shop());
    await refund(a, 100000);
    for (const s of [b, usd, other]) {
      expect(await lines(s)).toEqual([]);
      expect((await fee(s)).refunded).toBe(false);
    }
    expect(await owed(b)).toBe(95400);
    expect(await owed(usd)).toBe(9409.7);
  });
});

describe('F9, F10: waived fee; once only', () => {
  it('a waived Waaiio fee is not given back: 40,000 back leaves 58,400', async () => {
    const s = await sale(await shop(), { waived: true });
    await refund(s, 40000);
    expect(await owed(s)).toBe(58400);
  });

  it('finalizing the same refund again changes nothing (replay): one line', async () => {
    const s = await sale(await shop());
    const r = await refund(s, 60000);
    expect(await finalize(r.id)).toEqual({ finalized: true, reason: 'already_finalized' });
    expect((await lines(s)).length).toBe(1);
    expect(await owed(s)).toBe(37200);
  });

  it('two sessions finalizing one refund at once write one line', async () => {
    const s = await sale(await shop());
    const id = randomUUID();
    await q(`INSERT INTO public.refunds (id, payment_id, business_id, amount, status, gateway, refund_type, initiated_by, dispatched_at, gateway_refund_reference)
      VALUES ($1::uuid, $2, $3, 40000, 'provider_success_unfinalized', 'paystack', 'partial', $4, now(), 'rf-' || $1::text)`, [id, s.id, s.shop, owner]);
    const results = await Promise.all([finalize(id), finalize(id)]);
    expect(results.filter(r => r.reason === 'already_finalized')).toHaveLength(1);
    expect((await lines(s)).map(l => l.amount)).toEqual([-40000]);
    expect(await owed(s)).toBe(56600);
  });
});

describe('AT-06 (=) connected accounts, own keys and splits: no line', () => {
  for (const [label, gateway] of [['connected Stripe', 'stripe'], ['own Paystack keys', 'paystack'], ['Paystack split', 'paystack']] as const) {
    it(`${label}: part then full refund writes no line`, async () => {
      const s = await sale(await shop(), { direct: true, gateway });
      await refund(s, 40000);
      await refund(s, 60000);
      expect(await lines(s)).toEqual([]);
    });
  }
});

describe('AT-27 an older period-matched line, then the rest refunded (A8)', () => {
  it('old -40,000 line (its later payout rejected, so unlinked), then 60,000: new line +38,400, sale ends at -1,600', async () => {
    const id = await shop();
    const s = await sale(id);
    const paid = await paidPayout(id, 'NGN');
    // The state the old code left: a 40,000 refund after payout, settled as a
    // period-matched line, the fee reduced, the payment part-refunded.
    const old = randomUUID();
    await q(`INSERT INTO public.refunds (id, payment_id, business_id, amount, status, gateway, refund_type, initiated_by, dispatched_at, finalized_at)
      VALUES ($1, $2, $3, 40000, 'success', 'paystack', 'partial', $4, now(), now())`, [old, s.id, id, owner]);
    await q(`UPDATE public.payments SET refund_amount = 40000, refunded_at = now() WHERE id = $1`, [s.id]);
    await q(`UPDATE public.platform_fees SET fee_total = 1800 WHERE id = $1`, [s.fee]);
    await q(`INSERT INTO public.payout_adjustments (business_id, payout_id, amount, reason, payment_id, currency)
      VALUES ($1, $2, -40000, 'Refund for payment ref', $3, 'NGN')`, [id, paid, s.id]);
    expect(await owed(s)).toBe(56600);

    const rest = await refund(s, 60000);
    expect(rest.result).toMatchObject({ fully_refunded: true });
    const all = await lines(s);
    expect(all.map(l => [l.amount, l.refund_id === rest.id])).toEqual([[-40000, false], [38400, true]]);
    expect(await owed(s)).toBe(-1600);
  });
});
