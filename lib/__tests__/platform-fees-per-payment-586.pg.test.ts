/**
 * M586: one platform fee row per payment, for bookings, orders and stays that
 * take more than one payment (a deposit, then a balance).
 * M587: a stay accepts a later payment only from a Waaiio balance link
 * (metadata.balance_request) and never above the amount still owed.
 *
 * Real PostgreSQL with every migration replayed (CI: a clone of the catalog
 * oracle's database). The real processSuccessfulPayment -> recordPlatformFee
 * runs over a minimal Supabase client on SQL, and the real fee calculation
 * reads the real platform settings. The payout figures come from the real
 * private.payout_figures. Fixtures and the client run as the database owner:
 * table grants are not under test here (the CI bootstrap replays history
 * without Supabase's default privileges).
 *
 * Both custody routes (docs/MERCHANT_PAYMENT_CUSTODY_POLICY.md): Waaiio-held
 * (platform) payments enter the payout figures; merchant-connected (connect)
 * payments never do and keep a direct fee row for fee invoicing.
 *
 * Stays run through the real confirm_reservation_payment_atomic (M587).
 *
 * Fails, never skips, without a disposable local database.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import type { SupabaseClient } from '@supabase/supabase-js';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the M586 platform fee tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const h = vi.hoisted(() => ({ client: null as unknown, sentry: [] as string[] }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => h.client }));
vi.mock('@sentry/nextjs', () => ({ captureException: (e: unknown) => { h.sentry.push(String(e)); }, captureMessage: vi.fn() }));
vi.mock('@/lib/logger', () => {
  const quiet = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
  return { logger: { ...quiet, withContext: () => quiet } };
});
// Side effects outside fee recording (not under test).
vi.mock('@/lib/waitlist/auto-notify', () => ({ markWaitlistConverted: vi.fn() }));
vi.mock('@/lib/payments/stale-transfers', () => ({ supersedeUnusedTransfers: vi.fn() }));
vi.mock('@/lib/payments/ticket-business-state', () => ({ ensurePaidTicketState: async () => ({ success: true, outcome: 'not_ticket' }) }));
vi.mock('@/lib/bot/automation/rules-engine', () => ({ evaluateRules: vi.fn() }));

type Row = Record<string, any>;
pg.types.setTypeParser(1700, Number);
const pool = new pg.Pool({ connectionString: url, max: 4 });
const q = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows;
const owner = randomUUID();
let configId = '';

/** Just enough of the Supabase client over real SQL: reads only the named columns, as PostgREST does. */
function supabaseOver(): SupabaseClient {
  const id = (s: string) => { if (!/^[a-z_][a-z_0-9]*$/.test(s)) throw new Error(`identifier ${s}`); return `"${s}"`; };
  const from = (table: string) => {
    const where: string[] = []; const args: unknown[] = [];
    let op = 'select', values: Row = {}, one: boolean | 'maybe' = false, picked = '*';
    const run = async () => {
      try {
        const cond = where.length ? ` WHERE ${where.join(' AND ')}` : '';
        const cols = Object.keys(values), vals = Object.values(values).map(v => (v && typeof v === 'object' ? JSON.stringify(v) : v));
        const sel = picked === '*' ? '*' : picked.split(',').map(c => id(c.trim())).join(',');
        const sql = op === 'select' ? `SELECT ${sel} FROM public.${id(table)}${cond}`
          : op === 'update' ? `UPDATE public.${id(table)} SET ${cols.map((c, i) => `${id(c)}=$${args.length + i + 1}`).join(',')}${cond} RETURNING ${sel}`
          : `INSERT INTO public.${id(table)} (${cols.map(id).join(',')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(',')}) RETURNING ${sel}`;
        const rows = await q(sql, op === 'select' ? args : op === 'update' ? [...args, ...vals] : vals);
        if (one === 'maybe' && rows.length === 0) return { data: null, error: null };
        if (one && rows.length !== 1) return { data: null, error: { code: 'PGRST116', message: `expected one row, got ${rows.length}` } };
        return { data: one ? rows[0] : rows, error: null };
      } catch (error) {
        // PostgREST error shape: the constraint name is only in the message.
        return { data: null, error: { code: (error as Row).code, message: (error as Error).message } };
      }
    };
    const chain: any = {
      select: (c?: string) => { if (c) picked = c; return chain; }, limit: () => chain, order: () => chain,
      eq: (c: string, v: unknown) => { args.push(v); where.push(`${id(c)}=$${args.length}`); return chain; },
      in: (c: string, v: unknown[]) => { args.push(v.map(String)); where.push(`${id(c)}::text=ANY($${args.length})`); return chain; },
      is: (c: string) => { where.push(`${id(c)} IS NULL`); return chain; },
      update: (v: Row) => { op = 'update'; values = v; return chain; },
      insert: (v: Row) => { op = 'insert'; values = v; return chain; },
      single: () => { one = true; return run(); }, maybeSingle: () => { one = 'maybe'; return run(); },
      then: (a: never, b: never) => run().then(a, b),
    };
    return chain;
  };
  // Effects after the fee (spend, stock, promo) are not under test; the stay confirmation is real.
  const stubs: Row = {
    apply_payment_spend_once: { applied: true }, apply_order_stock_once: { applied: true },
    finalize_promo_reservation: { reason: 'no_reservation' }, apply_customer_spend_once: { applied: true },
  };
  const rpc = async (name: string, params: Row) => {
    if (name === 'confirm_reservation_payment_atomic') {
      try {
        const [row] = await q('SELECT public.confirm_reservation_payment_atomic(p_reservation_id => $1, p_payment_id => $2) AS r',
          [params.p_reservation_id, params.p_payment_id]);
        return { data: row.r, error: null };
      } catch (error) { return { data: null, error: { code: (error as Row).code, message: (error as Error).message } }; }
    }
    return name in stubs ? { data: stubs[name], error: null } : { data: null, error: { message: `unexpected rpc ${name}` } };
  };
  return { from, rpc } as unknown as SupabaseClient;
}

beforeAll(async () => {
  h.client = supabaseOver();
  await q(`ALTER TABLE auth.users DISABLE TRIGGER ALL;
    INSERT INTO auth.users (id) VALUES ('${owner}') ON CONFLICT DO NOTHING;
    ALTER TABLE auth.users ENABLE TRIGGER ALL;
    INSERT INTO public.profiles (id, first_name, last_name, email) VALUES ('${owner}', 'Fees', 'Owner', 'fees-${owner}@test.local') ON CONFLICT DO NOTHING;`);
  // Starter fee is 3% with no flat fee (Owner standing order 2026-11-08). The CI
  // bootstrap seeds an older value, so this disposable database is set to it here.
  await q(`UPDATE public.platform_settings SET value = jsonb_set(value, '{free}', value->'free' || '{"feePercentage": 3, "feeFlat": 0}')
    WHERE key = 'pricing_tiers'`);
  [{ id: configId }] = await q(`INSERT INTO public.platform_config_versions (config_snapshot, effective_from)
    VALUES ($1, now() - (random() * interval '3650 days')) RETURNING id`,
  [JSON.stringify({ pricing_tiers: { free: { feePercentage: 3, feeFlat: 0 } }, category_fee_rates: {} })]);
});
afterAll(async () => { await pool.end(); });

type Kind = 'booking' | 'order' | 'reservation';
type Route = 'platform' | 'connect';
const COLUMN: Record<Kind, string> = { booking: 'booking_id', order: 'order_id', reservation: 'reservation_id' };

async function shop(label: string): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO public.businesses (id, owner_id, name, slug, address, city, phone, status, subscription_tier, country_code, payout_mode)
    VALUES ($1::uuid, $2, $3, 'fees-' || $1::text, '1 St', 'Lagos', '+2348000000586', 'active', 'free', 'NG', 'platform_managed')`, [id, owner, label]);
  return id;
}

async function item(kind: Kind, shopId: string): Promise<string> {
  const id = randomUUID(), ref = `F586${id.slice(0, 8)}`;
  if (kind === 'booking') await q(`INSERT INTO public.bookings (id, reference_code, business_id, user_id, date, time, party_size, status, deposit_amount, deposit_status, total_amount)
    VALUES ($1, $4, $2, $3, current_date + 7, '12:00', 2, 'pending', 30, 'pending', 100)`, [id, shopId, owner, ref]);
  if (kind === 'order') await q(`INSERT INTO public.orders (id, reference_code, business_id, user_id, status, total_amount)
    VALUES ($1, $4, $2, $3, 'pending', 100)`, [id, shopId, owner, ref]);
  if (kind === 'reservation') await q(`INSERT INTO public.reservations (id, business_id, user_id, check_in, check_out, guests, nightly_rate, total_amount, status)
    VALUES ($1, $2, $3, current_date + 7, current_date + 8, 1, 100, 100, 'pending')`, [id, shopId, owner]);
  return id;
}

/**
 * A successful payment on the item. v0 = legacy fee path (what a balance request creates); v1 = pinned fee policy.
 * balance = created by a Waaiio balance link (metadata.balance_request, M587).
 */
async function paid(kind: Kind, itemId: string, shopId: string, amount: number, route: Route, policy: 0 | 1 = 0, balance = false): Promise<Row> {
  const id = randomUUID();
  const metadata = { ...(route === 'connect' ? { payment_origin: 'connect' } : {}), ...(balance ? { balance_request: true } : {}) };
  const v1 = policy === 1
    ? { fee_policy_version: 1, provider_init_state: 'pre_dispatch', config_version_id: configId, transaction_category: 'scheduling',
        fee_basis: { payment_routing: route, tier: 'free', is_in_trial: false, custom_fee_percentage: null, custom_fee_flat: null } }
    : { fee_policy_version: 0 };
  const row: Row = { id, business_id: shopId, [COLUMN[kind]]: itemId, amount, currency: 'NGN', gateway: 'paystack',
    gateway_reference: `fee586_${id}`, status: 'success', metadata, ...v1 };
  const cols = Object.keys(row);
  const [stored] = await q(`INSERT INTO public.payments (${cols.join(',')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(',')}) RETURNING *`,
    Object.values(row).map(v => (v && typeof v === 'object' ? JSON.stringify(v) : v)));
  return stored;
}

const finish = async (payment: Row) =>
  (await import('@/lib/payments/process-success')).processSuccessfulPayment(h.client as SupabaseClient, payment as never);
const feeRows = (shopId: string) => q(`SELECT payment_id, booking_id, order_id, reservation_id, transaction_amount, fee_percentage, fee_total, is_direct_transfer
  FROM public.platform_fees WHERE business_id = $1 ORDER BY transaction_amount`, [shopId]);
const figures = async (shopId: string) => (await q(`SELECT private.payout_figures($1, 'NGN') AS f`, [shopId]))[0].f as Row;

describe('M586 final state', () => {
  it('drops the per-item fee indexes and keeps the per-payment key', async () => {
    const rows = await q(`SELECT c.relname, i.indisunique, pg_get_indexdef(i.indexrelid) AS def
      FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE i.indrelid = 'public.platform_fees'::regclass AND i.indisunique ORDER BY 1`);
    expect(rows.map(r => r.relname)).toEqual(['idx_platform_fees_payment_unique', 'platform_fees_pkey']);
    expect(rows[0].def).toBe('CREATE UNIQUE INDEX idx_platform_fees_payment_unique ON public.platform_fees USING btree (payment_id) WHERE (payment_id IS NOT NULL)');
    // The plain lookup indexes stay.
    const lookups = await q(`SELECT relname FROM pg_class WHERE relname = ANY($1) ORDER BY 1`,
      [['idx_platform_fees_booking_id', 'idx_platform_fees_order_id', 'idx_platform_fees_reservation_id']]);
    expect(lookups).toHaveLength(3);
  });
});

describe('deposit then balance on the same item: one fee row per payment', () => {
  for (const route of ['platform', 'connect'] as const) {
    for (const kind of ['booking', 'order', 'reservation'] as const) {
      it(`${route} route, ${kind}`, async () => {
        const s = await shop(`${route} ${kind}`);
        const i = await item(kind, s);
        h.sentry.length = 0;
        const deposit = await paid(kind, i, s, 30, route);
        expect(await finish(deposit)).toEqual({ criticalSuccess: true });
        const balance = await paid(kind, i, s, 70, route, 0, true);
        expect(await finish(balance)).toEqual({ criticalSuccess: true });
        expect(h.sentry).toEqual([]);

        const fees = await feeRows(s);
        expect(fees).toHaveLength(2);
        expect(fees.map(f => [f.payment_id, f[COLUMN[kind]], f.transaction_amount, f.fee_percentage, f.fee_total, f.is_direct_transfer])).toEqual([
          [deposit.id, i, 30, 3, 0.9, route === 'connect'],
          [balance.id, i, 70, 3, 2.1, route === 'connect'],
        ]);
        const f = await figures(s);
        if (route === 'platform') {
          // Waaiio holds the money: the shop is owed both payments, less Waaiio's 3% on both.
          expect(f).toMatchObject({ sales: 100, platform_fees: 3, gateway_fees: 0, owed_now: 97 });
        } else {
          // Merchant-connected: the provider paid the shop, so nothing enters the payout figures.
          expect(f).toMatchObject({ sales: 0, platform_fees: 0, owed_now: 0 });
        }
      });
    }
  }

  it('pinned (v1) deposit and v1 balance on a booking get one fee row each', async () => {
    const s = await shop('v1 booking');
    const i = await item('booking', s);
    const deposit = await paid('booking', i, s, 30, 'platform', 1);
    expect(await finish(deposit)).toEqual({ criticalSuccess: true });
    const balance = await paid('booking', i, s, 70, 'platform', 1);
    expect(await finish(balance)).toEqual({ criticalSuccess: true });
    expect((await feeRows(s)).map(f => [f.payment_id, f.fee_total])).toEqual([[deposit.id, 0.9], [balance.id, 2.1]]);
    expect(await figures(s)).toMatchObject({ sales: 100, platform_fees: 3, owed_now: 97 });
  });
});

describe('duplicates and failures', () => {
  it('finishing the same payment again (webhook and "I\'ve Paid") keeps one fee row for it, on both fee paths', async () => {
    for (const policy of [0, 1] as const) {
      const s = await shop(`replay v${policy}`);
      const i = await item('booking', s);
      const deposit = await paid('booking', i, s, 30, 'platform', policy);
      const balance = await paid('booking', i, s, 70, 'platform', policy);
      for (const p of [deposit, balance, balance, deposit, balance]) expect(await finish(p)).toEqual({ criticalSuccess: true });
      expect((await feeRows(s)).map(f => f.payment_id)).toEqual([deposit.id, balance.id]);
      expect(await figures(s)).toMatchObject({ sales: 100, platform_fees: 3, owed_now: 97 });
    }
  });

  it('a unique violation that is not this payment\'s fee row fails the fee step instead of passing as recorded', async () => {
    for (const policy of [0, 1] as const) {
      const s = await shop(`strict v${policy}`);
      // Put back a per-item rule for this shop only: the balance fee insert now hits it.
      const index = `m586_test_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      await q(`CREATE UNIQUE INDEX ${index} ON public.platform_fees (booking_id) WHERE business_id = '${s}' AND refunded_at IS NULL`);
      try {
        const i = await item('booking', s);
        expect(await finish(await paid('booking', i, s, 30, 'platform', policy))).toEqual({ criticalSuccess: true });
        h.sentry.length = 0;
        const result = await finish(await paid('booking', i, s, 70, 'platform', policy));
        expect(result).toEqual({ criticalSuccess: false, errors: ['booking_platform_fee_failed'] });
        expect(h.sentry.some(e => e.includes(index))).toBe(true);
        expect(await feeRows(s)).toHaveLength(1);
      } finally {
        await q(`DROP INDEX public.${index}`);
      }
    }
  });

  it('a full refund of the balance reverses only its own fee, exactly as for a separate single-payment sale', async () => {
    /** Refund finished by the provider and finalized through the app's function, as service_role. */
    const refundInFull = async (p: Row) => {
      const id = randomUUID();
      await q(`INSERT INTO public.refunds (id, payment_id, business_id, amount, status, gateway, refund_type, initiated_by, dispatched_at, gateway_refund_reference)
        VALUES ($1::uuid, $2, $3, $4, 'provider_success_unfinalized', 'paystack', 'full', $5, now(), 'rf-' || $1::text)`, [id, p.id, p.business_id, p.amount, owner]);
      const c = await pool.connect();
      try {
        await c.query('BEGIN'); await c.query('SET LOCAL ROLE service_role');
        const { rows } = await c.query('SELECT public.finalize_refund_execution($1) AS r', [id]);
        await c.query('COMMIT');
        expect(rows[0].r.finalized).toBe(true);
      } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
    };
    // Shop A: deposit 30 then balance 70 on one booking; the balance is refunded in full.
    const a = await shop('refund two payments');
    const ia = await item('booking', a);
    const deposit = await paid('booking', ia, a, 30, 'platform');
    const balance = await paid('booking', ia, a, 70, 'platform');
    for (const p of [deposit, balance]) expect(await finish(p)).toEqual({ criticalSuccess: true });
    await refundInFull(balance);
    // Shop B: the same two amounts as two separate bookings; the 70 is refunded in full.
    const b = await shop('refund two sales');
    const [b1, b2] = [await item('booking', b), await item('booking', b)];
    const sale30 = await paid('booking', b1, b, 30, 'platform');
    const sale70 = await paid('booking', b2, b, 70, 'platform');
    for (const p of [sale30, sale70]) expect(await finish(p)).toEqual({ criticalSuccess: true });
    await refundInFull(sale70);

    const shape = async (s: string) => (await q(`SELECT transaction_amount, fee_total, refunded_at IS NOT NULL AS refunded
      FROM public.platform_fees WHERE business_id = $1 ORDER BY transaction_amount`, [s]));
    expect(await shape(a)).toEqual([
      { transaction_amount: 30, fee_total: 0.9, refunded: false },
      { transaction_amount: 70, fee_total: 0, refunded: true },
    ]);
    expect(await shape(a)).toEqual(await shape(b));
    expect(await figures(a)).toEqual(await figures(b));
    expect(await figures(a)).toMatchObject({ sales: 30, platform_fees: 0.9 });
  });

  it('two shops paying in turn keep separate fee rows and payout figures', async () => {
    const [a, b] = [await shop('shop a'), await shop('shop b')];
    const [ia, ib] = [await item('order', a), await item('order', b)];
    const payments = [await paid('order', ia, a, 30, 'platform'), await paid('order', ib, b, 50, 'platform'),
      await paid('order', ia, a, 70, 'platform'), await paid('order', ib, b, 150, 'platform')];
    for (const p of payments) expect(await finish(p)).toEqual({ criticalSuccess: true });
    expect((await feeRows(a)).map(f => f.payment_id)).toEqual([payments[0].id, payments[2].id]);
    expect((await feeRows(b)).map(f => f.payment_id)).toEqual([payments[1].id, payments[3].id]);
    expect(await figures(a)).toMatchObject({ sales: 100, platform_fees: 3, owed_now: 97 });
    expect(await figures(b)).toMatchObject({ sales: 200, platform_fees: 6, owed_now: 194 });
  });
});

describe('M587: a later payment on a stay', () => {
  const stayPaymentId = async (stay: string) => (await q('SELECT payment_id, status, deposit_status FROM public.reservations WHERE id = $1', [stay]))[0];
  const conflict = { criticalSuccess: false, errors: ['reservation_payment_conflict'] };
  const overpay = { criticalSuccess: false, errors: ['reservation_confirmation_rejected:balance_exceeds_amount_owed'] };

  async function paidStay(route: Route = 'platform') {
    const s = await shop(`stay ${route}`);
    const i = await item('reservation', s);
    const deposit = await paid('reservation', i, s, 30, route);
    expect(await finish(deposit)).toEqual({ criticalSuccess: true });
    return { s, i, deposit };
  }

  it('keeps the function SECURITY DEFINER with search_path public and EXECUTE for service_role only', async () => {
    const [fn] = await q(`SELECT p.prosecdef, p.proconfig,
        ARRAY(SELECT DISTINCT COALESCE(pg_get_userbyid(a.grantee)::text, 'PUBLIC') FROM aclexplode(p.proacl) a
              WHERE a.privilege_type = 'EXECUTE' AND a.grantee <> p.proowner ORDER BY 1) AS executors
      FROM pg_proc p WHERE p.oid = 'public.confirm_reservation_payment_atomic(uuid,uuid)'::regprocedure`);
    expect(fn).toEqual({ prosecdef: true, proconfig: ['search_path=public'], executors: ['service_role'] });
  });

  it('an accidental second deposit (not from a balance link) is still refused, with no fee and no payout', async () => {
    for (const route of ['platform', 'connect'] as const) {
      const { s, i, deposit } = await paidStay(route);
      const second = await paid('reservation', i, s, 30, route);
      expect(await finish(second)).toEqual(conflict);
      expect((await feeRows(s)).map(f => f.payment_id)).toEqual([deposit.id]);
      expect((await stayPaymentId(i)).payment_id).toBe(deposit.id);
      if (route === 'platform') expect(await figures(s)).toMatchObject({ sales: 30, platform_fees: 0.9, owed_now: 29.1 });
    }
  });

  it('a balance link above the amount still owed is refused, with no fee', async () => {
    const { s, i, deposit } = await paidStay();
    const tooMuch = await paid('reservation', i, s, 80, 'platform', 0, true);
    expect(await finish(tooMuch)).toEqual(overpay);
    expect((await feeRows(s)).map(f => f.payment_id)).toEqual([deposit.id]);
    expect(await figures(s)).toMatchObject({ sales: 30, platform_fees: 0.9, owed_now: 29.1 });
  });

  it('balance links are accepted up to the amount owed, the deposit stays the stay\'s payment, and the next one is refused', async () => {
    const { s, i, deposit } = await paidStay();
    const first = await paid('reservation', i, s, 40, 'platform', 0, true);
    const second = await paid('reservation', i, s, 30, 'platform', 0, true);
    expect(await finish(first)).toEqual({ criticalSuccess: true });
    expect(await finish(second)).toEqual({ criticalSuccess: true });
    const extra = await paid('reservation', i, s, 10, 'platform', 0, true);
    expect(await finish(extra)).toEqual(overpay);
    const fees = (await feeRows(s)).map(f => [f.payment_id, f.fee_total]);
    expect(fees).toHaveLength(3);
    expect(fees).toEqual(expect.arrayContaining([[deposit.id, 0.9], [first.id, 1.2], [second.id, 0.9]]));
    expect(await stayPaymentId(i)).toEqual({ payment_id: deposit.id, status: 'confirmed', deposit_status: 'paid' });
    expect(await figures(s)).toMatchObject({ sales: 100, platform_fees: 3, owed_now: 97 });
  });

  it('the amount owed counts recorded refunds, like the app\'s balance (#381)', async () => {
    const { s, i } = await paidStay();
    await q('UPDATE public.payments SET refund_amount = 10 WHERE reservation_id = $1', [i]);
    const balance = await paid('reservation', i, s, 80, 'platform', 0, true);
    expect(await finish(balance)).toEqual({ criticalSuccess: true });
  });

  it('a stay accepts its balance link in the same states as a booking (#381): not when cancelled or a no-show', async () => {
    for (const status of ['completed', 'checked_in', 'checked_out'] as const) {
      const { s, i } = await paidStay();
      await q('UPDATE public.reservations SET status = $2 WHERE id = $1', [i, status]);
      const balance = await paid('reservation', i, s, 70, 'platform', 0, true);
      expect(await finish(balance)).toEqual({ criticalSuccess: true });
      expect((await stayPaymentId(i)).status).toBe(status);
      expect(await feeRows(s)).toHaveLength(2);
    }
    const { s, i } = await paidStay();
    await q("UPDATE public.reservations SET status = 'cancelled' WHERE id = $1", [i]);
    const late = await paid('reservation', i, s, 70, 'platform', 0, true);
    expect(await finish(late)).toEqual({ criticalSuccess: false, errors: ['reservation_cancelled_at_payment'] });
    expect(await feeRows(s)).toHaveLength(1);
    const noShow = await paidStay();
    await q("UPDATE public.reservations SET status = 'no_show' WHERE id = $1", [noShow.i]);
    const after = await paid('reservation', noShow.i, noShow.s, 70, 'platform', 0, true);
    expect(await finish(after)).toEqual(conflict);
    expect(await feeRows(noShow.s)).toHaveLength(1);
  });

  it('the same balance payment finished twice (webhook and "I\'ve Paid") is accepted once with one fee row', async () => {
    const { s, i, deposit } = await paidStay();
    const balance = await paid('reservation', i, s, 70, 'platform', 0, true);
    for (let n = 0; n < 3; n++) expect(await finish(balance)).toEqual({ criticalSuccess: true });
    expect((await feeRows(s)).map(f => f.payment_id)).toEqual([deposit.id, balance.id]);
    expect(await figures(s)).toMatchObject({ sales: 100, platform_fees: 3, owed_now: 97 });
  });
});
