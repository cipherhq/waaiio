/**
 * M594 on real PostgreSQL 17 (a clone of the catalog oracle's database: every
 * migration replayed with production default privileges). Item 2 SF-1/SF-2;
 * Owner "I accept the recommendation": Q1 A one shared function, Q2 A country
 * = shops of that country, Q3 A waived fees are not Waaiio fees.
 *
 *   parity       fees, reseller share, plans and customer payments equal M592
 *                for the same window, per currency, to the cent
 *   currency     the money's own: USD at a Nigerian shop is USD, lower case is
 *                normalised, an invalid code, a fee with no payment and a
 *                payout with no currency are "not recorded"; never the shop's
 *                country, never summed across currencies
 *   fees         waived and fully refunded fees are not Waaiio fees; provider
 *                fees count every fee row not refunded
 *   routes       a Waaiio-held sale (fee not direct) and a connected split sale
 *                (fee direct) both land in their own currency and split right
 *   payouts      paid and outstanding (pending, approved, processing) by the
 *                payout's own currency; other statuses only in the breakdown
 *   filters      one shop; one country (shops of that country, Q2 A)
 *   breakdowns   months on the given clock, payment status, payout status,
 *                gateway, shop category, shop country
 *   exact        2,500 payments and fees sum to the row-by-row total
 *   errors       bad window, time zone or country: 22023
 *   app shape    lib/admin/platform-money readFinanceMoney + majorUnits
 *
 * Every fixture is dated in 2033-2034, so nothing else falls in the windows;
 * the "all time" checks filter to this file's shops. Fails, never skips,
 * without a disposable local database.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createPgSupabase } from './helpers/pg-supabase';
import { majorUnits, readFinanceMoney, type FinanceMoney, type FinanceTotals } from '@/lib/admin/platform-money';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the M594 finance money tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const owner = randomUUID();
const held = randomUUID(), split = randomUUID(), gb = randomUUID(), big = randomUUID();
let pool: pg.Pool;
const q = async <T = Record<string, unknown>>(text: string, values: unknown[] = []) => (await pool.query(text, values)).rows as T[];

/** Runs SQL as the app does: service_role, read-only transaction. */
async function asService<T>(text: string, values: unknown[]): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN READ ONLY'); await c.query('SET LOCAL ROLE service_role');
    const { rows } = await c.query(text, values);
    await c.query('COMMIT');
    return rows[0].r as T;
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
const finance = (from: string | null, to: string | null, o: { tz?: string; biz?: string | null; country?: string | null } = {}) =>
  asService<FinanceMoney>('SELECT public.svc_admin_finance_money($1, $2, $3, $4, $5) AS r', [from, to, o.tz ?? 'UTC', o.biz ?? null, o.country ?? null]);
const platform = (from: string | null, to: string) =>
  asService<{ currencies: Array<Record<string, unknown>> }>('SELECT public.svc_admin_platform_money($1, $2, $3, NULL, 0) AS r', [from, to, 'UTC']);
const cur = (m: FinanceMoney, c: string | null) => m.currencies.find(l => l.currency === c);

async function shop(id: string, country: string, category: string, mode: string) {
  await q(`INSERT INTO public.businesses (id, owner_id, name, slug, address, city, phone, status, subscription_tier, country_code, payout_mode, category)
    VALUES ($1, $2, $3, $4, '1 St', 'City', '+2348000000594', 'active', 'free', $5, $6, $7)`, [id, owner, `M594 ${category}`, `m594-${id}`, country, mode, category]);
}
/**
 * An older fee row (from before M500), whose guard now refuses a fee with no
 * payment or with a payment currency that is not three capital letters. Such
 * rows exist, so the sum must put them on "not recorded"; the guard is off for
 * this one insert only, in its own transaction.
 */
async function legacy(text: string, values: unknown[]) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('ALTER TABLE public.platform_fees DISABLE TRIGGER guard_accounting_fee_provenance');
    await c.query(text, values);
    await c.query('ALTER TABLE public.platform_fees ENABLE TRIGGER guard_accounting_fee_provenance');
    await c.query('COMMIT');
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
/** A payment and (optionally) its fee row. Amounts in major units. */
async function sale(o: { biz: string; at: string; amount: number; currency: string; status?: string; refund?: number; gateway?: string;
  fee?: number; gw?: number; direct?: boolean; waived?: boolean; feeRefunded?: boolean; share?: number; legacy?: boolean }) {
  const pay = randomUUID();
  await q(`INSERT INTO public.payments (id, business_id, amount, currency, gateway, gateway_reference, status, paid_at, created_at, refund_amount)
    VALUES ($1, $2, $3, $4, $5, $6, $7::payment_status, $8, $8, $9)`,
  [pay, o.biz, o.amount, o.currency, o.gateway ?? 'paystack', `m594-${pay}`, o.status ?? 'success', o.at, o.refund ?? 0]);
  if (o.fee !== undefined) {
    const text = `INSERT INTO public.platform_fees (business_id, payment_id, is_direct_transfer, transaction_amount, fee_percentage, fee_flat,
      fee_total, gateway_fee, waived, tier, created_at, reseller_commission, refunded_at)
      VALUES ($1, $2, $3, $4, 1, 0, $5, $6, $7, 'free', $8, $9, CASE WHEN $10 THEN $8::timestamptz END)`;
    const values = [o.biz, pay, o.direct ?? false, o.amount, o.fee, o.gw ?? 0, o.waived ?? false, o.at, o.share ?? 0, o.feeRefunded ?? false];
    await (o.legacy ? legacy(text, values) : q(text, values));
  }
  return pay;
}
async function payout(biz: string, status: string, net: number, currency: string | null, at: string) {
  await q(`INSERT INTO public.business_payouts (business_id, period_start, period_end, gross_amount, platform_fee, net_amount, status, currency, created_at)
    VALUES ($1, $2::date, $2::date + 6, $3, 0, $3, $4, $5, $2::date::timestamptz)`, [biz, at, net, status, currency]);
}

const MAR = ['2033-03-01T00:00:00Z', '2033-04-01T00:00:00Z'] as const;
const MINE = 'p.business_id = ANY($1::uuid[])';

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: url, max: 3 });
  pg.types.setTypeParser(1700, Number);
  const [{ v }] = await q<{ v: number }>(`SELECT current_setting('server_version_num')::int AS v`);
  if (v < 170000 && process.env.M594_ALLOW_PG16 !== '1') throw new Error('PostgreSQL 17 required (production runs 17)');
  await q(`ALTER TABLE auth.users DISABLE TRIGGER ALL`);
  await q(`INSERT INTO auth.users (id) VALUES ($1) ON CONFLICT DO NOTHING`, [owner]);
  await q(`ALTER TABLE auth.users ENABLE TRIGGER ALL`);
  await q(`INSERT INTO public.profiles (id, first_name, last_name, email) VALUES ($1, 'Finance', 'Owner', $2) ON CONFLICT DO NOTHING`, [owner, `m594-${owner}@test.local`]);
  await shop(held, 'NG', 'salon', 'platform_managed');   // Waaiio-owned gateway: Waaiio holds the money
  await shop(split, 'NG', 'restaurant', 'direct_split');         // merchant-connected split: the provider pays the shop
  await shop(gb, 'GB', 'cafe', 'platform_managed');
  await shop(big, 'NG', 'salon', 'platform_managed');

  // March 2033.
  await sale({ biz: held, at: '2033-03-10T10:00:00Z', amount: 100000, currency: 'NGN', fee: 3000, gw: 1600, share: 300 });           // held sale
  await sale({ biz: split, at: '2033-03-10T11:00:00Z', amount: 50000, currency: 'NGN', fee: 1500, gw: 800, direct: true });            // split sale
  const part = await sale({ biz: held, at: '2033-03-11T10:00:00Z', amount: 20000, currency: 'NGN', refund: 5000, fee: 450, gw: 300 }); // part refunded
  await sale({ biz: held, at: '2033-03-12T10:00:00Z', amount: 10000, currency: 'NGN', status: 'refunded', refund: 10000, fee: 0, gw: 160, feeRefunded: true }); // full refund
  await sale({ biz: held, at: '2033-03-13T10:00:00Z', amount: 7000, currency: 'NGN', fee: 210, gw: 100, waived: true });               // waived
  await sale({ biz: held, at: '2033-03-14T10:00:00Z', amount: 40, currency: 'USD', fee: 1.2, gateway: 'stripe' });                      // USD at an NG shop
  await sale({ biz: gb, at: '2033-03-14T12:00:00Z', amount: 25, currency: 'gbp', fee: 0.75, gw: 0.5, gateway: 'stripe', legacy: true }); // lower case (older row)
  await sale({ biz: held, at: '2033-03-15T10:00:00Z', amount: 900, currency: '12X', fee: 9, legacy: true });                           // invalid code (older row)
  await legacy(`INSERT INTO public.platform_fees (business_id, payment_id, is_direct_transfer, transaction_amount, fee_percentage, fee_flat,
    fee_total, gateway_fee, waived, tier, created_at) VALUES ($1, NULL, false, 3000, 1, 0, 30, 5, false, 'free', '2033-03-16T10:00:00Z')`, [held]); // fee with no payment (older row)
  await sale({ biz: held, at: '2033-03-17T10:00:00Z', amount: 5000, currency: 'NGN', status: 'failed' });                             // failed
  await sale({ biz: held, at: '2033-03-18T10:00:00Z', amount: 3000, currency: 'NGN', status: 'pending', fee: 90 });                    // pending, fee counted
  // Lagos clock: 23:30 on 31 Mar UTC is 00:30 on 1 Apr in Lagos.
  await sale({ biz: gb, at: '2033-03-31T23:30:00Z', amount: 100, currency: 'GBP', fee: 3 });
  // Refunds (success only; in their payment's currency).
  await q(`INSERT INTO public.refunds (id, payment_id, business_id, amount, status, gateway, refund_type, initiated_by, dispatched_at, created_at)
    VALUES (gen_random_uuid(), $1, $2, 5000, 'success', 'paystack', 'partial', $3, now(), '2033-03-11T12:00:00Z')`, [part, held, owner]);
  await q(`INSERT INTO public.refunds (id, payment_id, business_id, amount, status, gateway, refund_type, initiated_by, created_at)
    VALUES (gen_random_uuid(), $1, $2, 999, 'pending', 'paystack', 'partial', $3, '2033-03-11T13:00:00Z')`, [part, held, owner]);
  // Plans (minor units).
  await q(`INSERT INTO public.subscription_payments (business_id, amount, currency, gateway, plan, action, status, created_at)
    VALUES ($1, 2500000, 'NGN', 'paystack', 'growth', 'upgrade', 'success', '2033-03-05T10:00:00Z'),
           ($1, 2500000, 'NGN', 'paystack', 'growth', 'upgrade', 'failed', '2033-03-06T10:00:00Z'),
           ($2, 1500, 'GBP', 'stripe', 'growth', 'upgrade', 'success', '2033-03-07T10:00:00Z')`, [held, gb]);
  // Payouts: own currency; a legacy row without one is not recorded.
  await payout(held, 'paid', 90000, 'NGN', '2033-03-20');
  await payout(held, 'pending', 1000, 'NGN', '2033-03-21');
  await payout(held, 'approved', 2000, 'NGN', '2033-03-22');
  await payout(held, 'processing', 3000, 'NGN', '2033-03-23');
  await payout(held, 'rejected', 4000, 'NGN', '2033-03-24');
  await payout(gb, 'paid', 20, 'GBP', '2033-03-20');
  await payout(gb, 'paid', 7, null, '2033-03-21');
  // The big shop (other NG shop) for the filter checks.
  await sale({ biz: big, at: '2033-03-25T10:00:00Z', amount: 1000000, currency: 'NGN', fee: 10000 });
});
afterAll(async () => { await pool?.end(); });

describe('M594 totals (SF-1, SF-2)', () => {
  it('NGN: waived and fully refunded fees left out; provider fees from every fee not refunded; gross, refunds and counts', async () => {
    const m = await finance(...MAR);
    // fees: held 3,000 + split 1,500 + part 450 + pending 90 + big 10,000 = 15,040 (full refund and waived out)
    expect(cur(m, 'NGN')).toEqual({
      currency: 'NGN', fees: 1504000, reseller_share: 30000, plans: 2500000,
      // success, amount - refund: 100,000 + 50,000 + 15,000 + 7,000 + 1,000,000
      customer_payments: 117200000,
      fees_direct: 150000, fees_gateway: 1354000,
      // provider: 1,600 + 800 + 300 + 100 (waived: the provider kept it) + 0 + 0 (pending, big)
      provider_fees: 280000,
      // success or refunded: 100,000 + 50,000 + 20,000 + 10,000 + 7,000 + 1,000,000; six payments
      gross: 118700000, payments: 6, refunded_on_payments: 1500000,
      refunds: 500000, delivery_refunds: 0,
    } satisfies FinanceTotals);
  });

  it('currency is the money\'s own: USD at an NG shop, lower case normalised, invalid code and no payment not recorded', async () => {
    const m = await finance(...MAR);
    expect(cur(m, 'USD')).toMatchObject({ fees: 120, gross: 4000, payments: 1 });
    expect(cur(m, 'GBP')).toMatchObject({ fees: 375, provider_fees: 50, plans: 1500, gross: 12500, payments: 2 });
    expect(cur(m, null)).toMatchObject({ currency: null, fees: 3900, provider_fees: 500, gross: 90000, payments: 1 });
    expect(m.currencies.map(l => l.currency)).toEqual(['GBP', 'NGN', 'USD', null]);
  });

  it('payouts by their own currency: paid and outstanding; rejected only in the status breakdown; no currency = not recorded', async () => {
    const m = await finance(...MAR);
    expect(m.payouts).toEqual([
      { currency: 'GBP', paid_out: 2000, outstanding: 0 },
      { currency: 'NGN', paid_out: 9000000, outstanding: 600000 },
      { currency: null, paid_out: 700, outstanding: 0 },
    ]);
    expect(m.payout_status.filter(s => s.currency === 'NGN')).toEqual([
      { status: 'approved', currency: 'NGN', count: 1, amount: 200000 },
      { status: 'paid', currency: 'NGN', count: 1, amount: 9000000 },
      { status: 'pending', currency: 'NGN', count: 1, amount: 100000 },
      { status: 'processing', currency: 'NGN', count: 1, amount: 300000 },
      { status: 'rejected', currency: 'NGN', count: 1, amount: 400000 },
    ]);
  });
});

describe('M594 parity with M592 (Q1 A: one set of rules)', () => {
  const four = (l: Record<string, unknown>) => ({ currency: l.currency, fees: l.fees, reseller_share: l.reseller_share, plans: l.plans, customer_payments: l.customer_payments });
  it.each([['March', MAR[0], MAR[1]], ['open start', null, '2100-01-01T00:00:00Z']])('%s: fees, reseller share, plans and customer payments equal M592 per currency', async (_n, from, to) => {
    const [a, b] = await Promise.all([finance(from, to), platform(from, to)]);
    const nonzero = (l: ReturnType<typeof four>) => l.fees || l.reseller_share || l.plans || l.customer_payments;
    expect(a.currencies.map(four).filter(nonzero)).toEqual(b.currencies.map(four).filter(nonzero));
    expect(a.currencies.length).toBeGreaterThan(0);
  });
});

describe('M594 both custody routes (Owner custody policy)', () => {
  it('a Waaiio-held sale and a connected split sale each count in their own currency, split by direct transfer', async () => {
    const h = cur(await finance(...MAR, { biz: held }), 'NGN')!;
    const s = cur(await finance(...MAR, { biz: split }), 'NGN')!;
    expect(s).toMatchObject({ fees: 150000, fees_direct: 150000, fees_gateway: 0, provider_fees: 80000, gross: 5000000, payments: 1 });
    expect(h).toMatchObject({ fees: 354000, fees_direct: 0, fees_gateway: 354000, gross: 13700000, payments: 4, refunds: 500000 });
    // The split shop has no payouts here: the provider paid it; Waaiio never settles that sale.
    expect((await finance(...MAR, { biz: split })).payouts).toEqual([]);
  });
});

describe('M594 filters', () => {
  it('one shop: another shop\'s money is never counted', async () => {
    const m = await finance(...MAR, { biz: gb });
    expect(m.currencies.map(l => l.currency)).toEqual(['GBP']);
    expect(m.payouts.map(p => p.currency)).toEqual(['GBP', null]);
    expect(m.countries).toEqual([{ country: 'GB', currency: 'GBP', count: 2, amount: 12500 }]);
  });

  it('one country = the shops of that country, money still per currency (Q2 A)', async () => {
    const ng = await finance(...MAR, { country: 'NG' });
    expect(ng.currencies.map(l => l.currency)).toEqual(['NGN', 'USD', null]);
    expect(cur(ng, 'NGN')!.gross).toBe(118700000);
    const gbOnly = await finance(...MAR, { country: 'GB' });
    expect(gbOnly.currencies.map(l => l.currency)).toEqual(['GBP']);
    expect(gbOnly.payouts.map(p => p.currency)).toEqual(['GBP', null]);
    expect((await finance(...MAR, { country: 'ZA' })).currencies).toEqual([]);
  });
});

describe('M594 breakdowns', () => {
  it('months on the given clock', async () => {
    const window = ['2033-03-01T00:00:00Z', '2033-05-01T00:00:00Z'] as const;
    const gbp = (m: FinanceMoney) => m.months.filter(x => x.currency === 'GBP').map(x => [x.month, x.transactions, x.gross]);
    expect(gbp(await finance(...window, { biz: gb }))).toEqual([['2033-03-01', 2, 12500]]);
    expect(gbp(await finance(...window, { biz: gb, tz: 'Africa/Lagos' }))).toEqual([['2033-04-01', 1, 10000], ['2033-03-01', 1, 2500]]);
  });

  it('payment status (all), gateway, category and country (success and refunded)', async () => {
    const m = await finance(...MAR, { biz: held });
    // In the payment_status enum's own order (pending, success, failed, refunded).
    expect(m.payment_status.filter(s => s.currency === 'NGN')).toEqual([
      { status: 'pending', currency: 'NGN', count: 1, amount: 300000 },
      { status: 'success', currency: 'NGN', count: 3, amount: 12700000 },
      { status: 'failed', currency: 'NGN', count: 1, amount: 500000 },
      { status: 'refunded', currency: 'NGN', count: 1, amount: 1000000 },
    ]);
    expect(m.gateways).toEqual([
      { gateway: 'paystack', currency: 'NGN', count: 4, amount: 13700000 },
      { gateway: 'paystack', currency: null, count: 1, amount: 90000 },
      { gateway: 'stripe', currency: 'USD', count: 1, amount: 4000 },
    ]);
    expect(m.categories).toEqual([
      { category: 'salon', currency: 'NGN', count: 4, amount: 13700000 },
      { category: 'salon', currency: 'USD', count: 1, amount: 4000 },
      { category: 'salon', currency: null, count: 1, amount: 90000 },
    ]);
    expect(m.countries.map(c => [c.country, c.currency])).toEqual([['NG', 'NGN'], ['NG', 'USD'], ['NG', null]]);
  });
});

describe('M594 exact at volume', () => {
  it('2,500 payments and fees sum to the row-by-row total, to the cent', async () => {
    await q(`WITH p AS (
        INSERT INTO public.payments (id, business_id, amount, currency, gateway, gateway_reference, status, created_at)
        SELECT gen_random_uuid(), $1, 100 + g, 'CAD', 'stripe', 'm594-vol-' || g, 'success', '2034-01-05T00:00:00Z'::timestamptz + g * interval '1 minute'
          FROM generate_series(1, 2500) g RETURNING id, amount, created_at)
      INSERT INTO public.platform_fees (business_id, payment_id, is_direct_transfer, transaction_amount, fee_percentage, fee_flat, fee_total, gateway_fee, waived, tier, created_at)
      SELECT $1, p.id, false, p.amount, 3, 0, round(p.amount * 0.0333, 2), 0.3, false, 'free', p.created_at FROM p`, [gb]);
    const [o] = await q<{ fees: string; pays: string; n: string }>(`SELECT sum(f.fee_total * 100)::bigint AS fees, sum(p.amount * 100)::bigint AS pays, count(*) AS n
      FROM public.platform_fees f JOIN public.payments p ON p.id = f.payment_id WHERE p.gateway_reference LIKE 'm594-vol-%'`);
    const cad = cur(await finance('2034-01-01T00:00:00Z', '2034-02-01T00:00:00Z', { biz: gb }), 'CAD')!;
    expect(cad).toMatchObject({ fees: Number(o.fees), gross: Number(o.pays), customer_payments: Number(o.pays), payments: 2500, provider_fees: 75000 });
    expect(Number(o.n)).toBe(2500);
  });
});

describe('M594 refuses bad input (22023) and reads only', () => {
  it.each([
    ['a reversed window', () => finance(MAR[1], MAR[0]), /invalid window/],
    ['an unknown time zone', () => finance(...MAR, { tz: 'Mars/Base' }), /invalid time zone/],
    ['a lower-case country', () => finance(...MAR, { country: 'ng' }), /invalid country/],
    ['an injected country', () => finance(...MAR, { country: "N'" }), /invalid country/],
  ])('%s', async (_n, call, msg) => {
    const err = await call().then(() => null, (e: { code?: string; message: string }) => e);
    expect(err?.code).toBe('22023');
    expect(err?.message).toMatch(msg);
  });

  it('runs inside a read-only transaction and changes no row', async () => {
    const count = async () => (await q<{ n: string }>(`SELECT (SELECT count(*) FROM public.payments p WHERE ${MINE})
      + (SELECT count(*) FROM public.business_payouts p WHERE ${MINE}) AS n`, [[held, split, gb, big]]))[0].n;
    const before = await count();
    await finance(null, null);
    expect(await count()).toBe(before);
  });
});

describe('the app shape on the real answer', () => {
  it('readFinanceMoney + majorUnits: money in major units, counts kept, not recorded as null', async () => {
    const db = createPgSupabase(pool) as never;
    const m = await readFinanceMoney(db, { from: MAR[0], to: MAR[1], tz: 'UTC', businessId: gb });
    expect(majorUnits(m.currencies, ['fees', 'gross', 'provider_fees', 'plans'])).toEqual([
      expect.objectContaining({ currency: 'GBP', fees: 3.75, gross: 125, provider_fees: 0.5, plans: 15, payments: 2 }),
    ]);
    expect(majorUnits(m.payouts, ['paid_out', 'outstanding'])).toEqual([
      { currency: 'GBP', paid_out: 20, outstanding: 0 }, { currency: null, paid_out: 7, outstanding: 0 },
    ]);
  });
});
