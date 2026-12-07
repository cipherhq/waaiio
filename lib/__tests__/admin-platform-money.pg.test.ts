/**
 * M592 on real PostgreSQL 17 (a clone of the catalog oracle's database: every
 * migration replayed with production default privileges). Admin Dashboard
 * requirements r5: S4, S5, S6, S17, S21, F16, F16b, F42, B7.
 *
 *   fees           waived = false and refunded_at IS NULL, created_at in the
 *                  half-open window, fee_total as stored now (part refund
 *                  already lowered it)
 *   reseller share recorded on the same fees: no refund 200, half refund 200
 *                  (basis "recorded before refunds"), full refund 0
 *   plans          subscription_payments success, minor units (5,000,000 = ₦50,000)
 *   payments       success, amount - refund_amount
 *   currency       the payment's own: a USD payment at a Nigerian shop is USD;
 *                  GHS and EUR are their own lines; an invalid code or a fee
 *                  with no payment is "not recorded"; never NGN by default
 *   buckets        week from Monday on the given clock (Lagos vs UTC)
 *   shops          per shop and currency, top N
 *   exact          2,500 fee rows sum to the row-by-row total, to the cent
 *   app shape      lib/admin/platform-money on the real answer: four fixed
 *                  cards (0 when empty), other currencies, not recorded
 *
 * Every fixture is dated in 2031-2032, so nothing else in the database falls in
 * the windows. Fails, never skips, without a disposable local database.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createPgSupabase } from './helpers/pg-supabase';
import { moneyCards, readPlatformMoney, topShops, weeklySeries, type SqlMoney } from '@/lib/admin/platform-money';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the M592 platform money tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const owner = randomUUID();
const ng = randomUUID(), gb = randomUUID(), big = randomUUID();
let pool: pg.Pool;
const q = async <T = Record<string, unknown>>(text: string, values: unknown[] = []) => (await pool.query(text, values)).rows as T[];

/** The function as the app calls it: service_role, through the public wrapper. */
async function money(from: string | null, to: string, tz = 'UTC', bucket: string | null = null, top = 0): Promise<SqlMoney> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN READ ONLY'); await c.query('SET LOCAL ROLE service_role');
    const { rows } = await c.query(`SELECT public.svc_admin_platform_money($1, $2, $3, $4, $5) AS r`, [from, to, tz, bucket, top]);
    await c.query('COMMIT');
    return rows[0].r;
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
const line = (m: SqlMoney, currency: string | null) => m.currencies.find(l => l.currency === currency);

async function shop(id: string, country: string, name: string) {
  await q(`INSERT INTO public.businesses (id, owner_id, name, slug, address, city, phone, status, subscription_tier, country_code, payout_mode)
    VALUES ($1, $2, $3, $4, '1 St', 'City', '+2348000000592', 'active', 'free', $5, 'platform_managed')`, [id, owner, name, `m592-${id}`, country]);
}
/** A payment and (optionally) its fee row. Amounts in major units. */
async function sale(o: { biz: string; at: string; amount: number; currency: string; status?: string; refund?: number;
  fee?: number; share?: number; waived?: boolean; feeRefunded?: boolean; feeAt?: string; legacy?: boolean }) {
  const pay = randomUUID();
  await q(`INSERT INTO public.payments (id, business_id, amount, currency, gateway, gateway_reference, status, paid_at, created_at, refund_amount)
    VALUES ($1, $2, $3, $4, 'paystack', $5, $6::payment_status, $7, $7, $8)`,
  [pay, o.biz, o.amount, o.currency, `m592-${pay}`, o.status ?? 'success', o.at, o.refund ?? 0]);
  if (o.fee !== undefined) await fee({ biz: o.biz, pay, at: o.feeAt ?? o.at, amount: o.amount, fee: o.fee, share: o.share, waived: o.waived, refunded: o.feeRefunded, legacy: o.legacy });
  return pay;
}
/**
 * A fee row. `legacy` writes it as a row from before M500, whose guard
 * (accounting_fee_provenance_required) now refuses a new fee with no payment or
 * with a payment currency that is not three capital letters. Such older rows
 * exist, so the sum must still put them on the "not recorded" line; the guard
 * is switched off for that one insert only, in its own transaction.
 */
async function fee(o: { biz: string; pay: string | null; at: string; amount: number; fee: number; share?: number; waived?: boolean; refunded?: boolean; legacy?: boolean }) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    if (o.legacy) await c.query('ALTER TABLE public.platform_fees DISABLE TRIGGER guard_accounting_fee_provenance');
    await c.query(`INSERT INTO public.platform_fees (business_id, payment_id, is_direct_transfer, transaction_amount, fee_percentage, fee_flat, fee_total,
      waived, tier, created_at, reseller_commission, refunded_at)
    VALUES ($1, $2, false, $3, 1, 0, $4, $5, 'free', $6, $7, CASE WHEN $8 THEN $6::timestamptz END)`,
    [o.biz, o.pay, o.amount, o.fee, o.waived ?? false, o.at, o.share ?? 0, o.refunded ?? false]);
    if (o.legacy) await c.query('ALTER TABLE public.platform_fees ENABLE TRIGGER guard_accounting_fee_provenance');
    await c.query('COMMIT');
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
async function plan(biz: string, at: string, minor: number, currency: string, status = 'success') {
  await q(`INSERT INTO public.subscription_payments (business_id, amount, currency, gateway, plan, action, status, created_at)
    VALUES ($1, $2, $3, 'paystack', 'growth', 'upgrade', $4, $5)`, [biz, minor, currency, status, at]);
}

const MAR = ['2031-03-01T00:00:00Z', '2031-04-01T00:00:00Z'] as const;
const APR = ['2031-04-01T00:00:00Z', '2031-05-01T00:00:00Z'] as const;

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: url, max: 3 });
  pg.types.setTypeParser(1700, Number);
  const [{ v }] = await q<{ v: number }>(`SELECT current_setting('server_version_num')::int AS v`);
  if (v < 170000 && process.env.M592_ALLOW_PG16 !== '1') throw new Error('PostgreSQL 17 required (production runs 17)');
  await q(`ALTER TABLE auth.users DISABLE TRIGGER ALL`);
  await q(`INSERT INTO auth.users (id) VALUES ($1) ON CONFLICT DO NOTHING`, [owner]);
  await q(`ALTER TABLE auth.users ENABLE TRIGGER ALL`);
  await q(`INSERT INTO public.profiles (id, first_name, last_name, email) VALUES ($1, 'Money', 'Owner', $2) ON CONFLICT DO NOTHING`, [owner, `m592-${owner}@test.local`]);
  await shop(ng, 'NG', 'Lagos Salon'); await shop(gb, 'GB', 'London Cafe'); await shop(big, 'NG', 'Big Shop');

  // March 2031 at the Nigerian shop.
  await sale({ biz: ng, at: '2031-03-10T10:00:00Z', amount: 100000, currency: 'NGN', fee: 1000, share: 200 });                     // A: no refund
  await sale({ biz: ng, at: '2031-03-11T10:00:00Z', amount: 100000, currency: 'NGN', refund: 50000, fee: 500, share: 200 });       // B: half refunded (M570 lowered 1,000 to 500)
  await sale({ biz: ng, at: '2031-03-12T10:00:00Z', amount: 100000, currency: 'NGN', status: 'refunded', refund: 100000, fee: 0, share: 200, feeRefunded: true }); // C: full refund
  await sale({ biz: ng, at: '2031-03-13T10:00:00Z', amount: 70000, currency: 'NGN', fee: 700, waived: true });                     // D: waived
  await sale({ biz: ng, at: '2031-03-14T10:00:00Z', amount: 50, currency: 'USD', fee: 1.5 });                                     // USD at an NG shop
  await sale({ biz: ng, at: '2031-03-15T10:00:00Z', amount: 120, currency: 'ghs', fee: 3.6, legacy: true });                      // GHS (lower case, older row)
  await sale({ biz: gb, at: '2031-03-15T11:00:00Z', amount: 10, currency: 'EUR', fee: 0.3 });                                     // EUR
  await sale({ biz: ng, at: '2031-03-16T10:00:00Z', amount: 900, currency: '12X', fee: 9, legacy: true });                        // invalid code (older row)
  await fee({ biz: ng, pay: null, at: '2031-03-17T10:00:00Z', amount: 3000, fee: 30, legacy: true });                            // fee with no payment (older row)
  await sale({ biz: ng, at: '2031-03-18T10:00:00Z', amount: 5000, currency: 'NGN', status: 'failed' });                          // failed: not a customer payment
  await sale({ biz: gb, at: '2031-03-20T10:00:00Z', amount: 625, currency: 'GBP', fee: 12.5 });
  // Window edges: 1 Mar 00:00 is in, 1 Apr 00:00 is out (April).
  await sale({ biz: ng, at: MAR[0], amount: 1000, currency: 'NGN', fee: 10 });
  await sale({ biz: ng, at: APR[0], amount: 2000, currency: 'NGN', fee: 20 });
  // A fee is counted when it was created (the month the payment was confirmed), not when the payment was made.
  await sale({ biz: ng, at: '2031-02-28T23:00:00Z', amount: 4000, currency: 'NGN', fee: 40, feeAt: '2031-03-02T00:00:00Z' });
  // Lagos clock: 00:30 Mon 10 Mar in Lagos is 23:30 Sun 9 Mar UTC.
  await sale({ biz: gb, at: '2031-03-09T23:30:00Z', amount: 100, currency: 'GBP', fee: 1 });
  // Plans (minor units), one failed.
  await plan(ng, '2031-03-05T10:00:00Z', 5_000_000, 'NGN');
  await plan(ng, '2031-03-06T10:00:00Z', 5_000_000, 'NGN', 'failed');
  await plan(gb, '2031-03-07T10:00:00Z', 5000, 'GBP');
  // The big shop: the top NGN shop in March.
  await sale({ biz: big, at: '2031-03-21T10:00:00Z', amount: 1_000_000, currency: 'NGN', fee: 10000 });
});
afterAll(async () => { await pool?.end(); });

describe('M592 sums (S6, S17, S21, F42)', () => {
  it('NGN: fees as stored now, waived and fully refunded fees left out, plans in minor units, customer payments net of refunds', async () => {
    const m = await money(...MAR);
    // fees: A 1,000 + B 500 + edge 10 + 1 Mar fee 40 + big 10,000 = 11,550 (C refunded, D waived, April out)
    expect(line(m, 'NGN')).toEqual({
      currency: 'NGN', fees: 1155000, reseller_share: 40000, plans: 5000000,
      // A 100,000 + B 50,000 + D 70,000 (its fee is waived, the payment counts) + edge 1,000 + big 1,000,000
      // (C refunded, the failed payment and the 28 Feb payment out)
      customer_payments: 122100000,
    });
  });

  it('reseller share: no refund 200, half refund 200 (recorded before refunds), full refund 0 and not counted', async () => {
    const one = async (day: string) => line(await money(`2031-03-${day}T00:00:00Z`, `2031-03-${day}T23:59:59Z`), 'NGN');
    expect(await one('10')).toMatchObject({ fees: 100000, reseller_share: 20000 });
    expect(await one('11')).toMatchObject({ fees: 50000, reseller_share: 20000 });
    expect(await one('12')).toBeUndefined(); // nothing counted: the fee is refunded and the payment is not 'success'
    expect(await one('13')).toMatchObject({ fees: 0, reseller_share: 0, customer_payments: 7000000 });
  });

  it('currency is the payment\'s own (S4): USD at an NG shop, GHS and EUR apart, invalid code and no payment not recorded', async () => {
    const m = await money(...MAR);
    expect(line(m, 'USD')).toEqual({ currency: 'USD', fees: 150, reseller_share: 0, plans: 0, customer_payments: 5000 });
    expect(line(m, 'GHS')).toMatchObject({ fees: 360, customer_payments: 12000 });
    expect(line(m, 'EUR')).toMatchObject({ fees: 30, customer_payments: 1000 });
    expect(line(m, null)).toEqual({ currency: null, fees: 3900, reseller_share: 0, plans: 0, customer_payments: 90000 });
    expect(line(m, 'GBP')).toEqual({ currency: 'GBP', fees: 1350, reseller_share: 0, plans: 5000, customer_payments: 72500 });
    expect(m.currencies.map(l => l.currency)).toEqual(['EUR', 'GBP', 'GHS', 'NGN', 'USD', null]);
  });

  it('windows are half-open; the next month is separate', async () => {
    expect(line(await money(...APR), 'NGN')).toEqual({ currency: 'NGN', fees: 2000, reseller_share: 0, plans: 0, customer_payments: 200000 });
    const all = await money(null, '2031-05-01T00:00:00Z');
    expect(line(all, 'NGN')!.fees).toBeGreaterThanOrEqual(1155000 + 2000);
  });

  it('weekly buckets start on Monday on the given clock', async () => {
    const utc = await money(...MAR, 'UTC', 'week');
    const lagos = await money(...MAR, 'Africa/Lagos', 'week');
    const gbp = (m: SqlMoney, week: string) => m.buckets.find(b => b.currency === 'GBP' && b.bucket === week)?.fees ?? 0;
    // 23:30 Sun 9 Mar UTC is Sunday's week in UTC, Monday 10 Mar's week in Lagos.
    expect(gbp(utc, '2031-03-03')).toBe(100);
    expect(gbp(lagos, '2031-03-10')).toBe(100);
    expect(gbp(lagos, '2031-03-03')).toBe(0);
    for (const b of utc.buckets) expect(new Date(`${b.bucket}T00:00:00Z`).getUTCDay()).toBe(1);
    expect(utc.buckets.filter(b => b.currency === 'NGN').reduce((s, b) => s + b.fees, 0)).toBe(1155000);
  });

  it('top shops per currency by fees + plans', async () => {
    const m = await money(...MAR, 'UTC', null, 1);
    const ngn = m.shops.filter(s => s.currency === 'NGN');
    // Lagos Salon: fees 1,550 + plans 50,000 beats Big Shop's fees 10,000.
    expect(ngn).toEqual([{ business_id: ng, name: 'Lagos Salon', currency: 'NGN', fees: 155000, plans: 5000000, customer_payments: 22100000 }]);
    const two = (await money(...MAR, 'UTC', null, 2)).shops.filter(s => s.currency === 'NGN').map(s => s.business_id);
    expect(two).toEqual([ng, big]);
    expect(JSON.stringify(m.shops)).not.toMatch(/phone|email|user_id/);
  });

  it('refuses a bad window, bucket, top count or time zone', async () => {
    await expect(money(MAR[1], MAR[0])).rejects.toThrow(/invalid window/);
    await expect(money(...MAR, 'UTC', 'year')).rejects.toThrow(/invalid bucket/);
    await expect(money(...MAR, 'UTC', null, 51)).rejects.toThrow(/invalid top shops/);
    await expect(money(...MAR, 'Mars/Base')).rejects.toThrow(/invalid time zone/);
  });
});

describe('M592 exact at volume (S5)', () => {
  it('2,500 fee rows sum to the row-by-row total, to the cent', async () => {
    await q(`WITH p AS (
        INSERT INTO public.payments (id, business_id, amount, currency, gateway, gateway_reference, status, created_at)
        SELECT gen_random_uuid(), $1, 100 + g, 'CAD', 'stripe', 'm592-vol-' || g, 'success', '2032-01-05T00:00:00Z'::timestamptz + g * interval '1 minute'
          FROM generate_series(1, 2500) g RETURNING id, amount, created_at)
      INSERT INTO public.platform_fees (business_id, payment_id, is_direct_transfer, transaction_amount, fee_percentage, fee_flat, fee_total, waived, tier, created_at)
      SELECT $1, p.id, false, p.amount, 3, 0, round(p.amount * 0.0333, 2), false, 'free', p.created_at FROM p`, [gb]);
    const [{ fees, pays }] = await q<{ fees: string; pays: string }>(`SELECT sum(f.fee_total * 100)::bigint AS fees, sum(p.amount * 100)::bigint AS pays
      FROM public.platform_fees f JOIN public.payments p ON p.id = f.payment_id WHERE p.gateway_reference LIKE 'm592-vol-%'`);
    const cad = line(await money('2032-01-01T00:00:00Z', '2032-02-01T00:00:00Z'), 'CAD')!;
    expect(cad.fees).toBe(Number(fees));
    expect(cad.customer_payments).toBe(Number(pays));
  });
});

describe('the app shape on the real answer (F16, F16b, S4)', () => {
  it('four fixed cards (CAD at 0), other currencies apart, not recorded apart, total = fees + plans, nothing added across currencies', async () => {
    const db = createPgSupabase(pool) as never;
    const window = { from: Date.parse(MAR[0]), to: Date.parse(MAR[1]) };
    const current = await readPlatformMoney(db, { window, tz: 'Africa/Lagos', topShops: 5 });
    const previous = await readPlatformMoney(db, { window: { from: Date.parse('2031-02-01T00:00:00Z'), to: Date.parse(MAR[0]) }, tz: 'Africa/Lagos' });
    const cards = moneyCards(current, previous);
    expect(cards.currencies.map(c => [c.currency, c.total, c.fees, c.plans, c.messaging, c.reseller_share])).toEqual([
      ['NGN', 61550, 11550, 50000, null, 400],
      ['USD', 1.5, 1.5, 0, null, 0],
      ['GBP', 63.5, 13.5, 50, null, 0],
      ['CAD', 0, 0, 0, null, 0],
    ]);
    expect(cards.currencies[0].reseller_share_basis).toBe('recorded_before_refunds');
    expect(cards.currencies[0].trend!.total).toEqual({ direction: 'new' });
    expect(cards.other_currencies.map(c => [c.currency, c.fees])).toEqual([['EUR', 0.3], ['GHS', 3.6]]);
    expect(cards.not_recorded).toMatchObject({ currency: null, fees: 39 });
    expect(topShops(current).NGN.map(s => s.name)).toEqual(['Lagos Salon', 'Big Shop']);
    const weeks = ['2031-03-03', '2031-03-10'];
    const series = await readPlatformMoney(db, { window, tz: 'Africa/Lagos', bucket: 'week' });
    expect(weeklySeries(series, weeks).GBP).toEqual([
      { week: '2031-03-03', total: 50, fees: 0, plans: 50, customer_payments: 0 },
      { week: '2031-03-10', total: 1, fees: 1, plans: 0, customer_payments: 100 },
    ]);
  });
});
