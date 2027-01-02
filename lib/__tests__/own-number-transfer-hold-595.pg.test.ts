/**
 * M595 own-number 7-day transfer hold on real PostgreSQL 17 (a clone of the catalog oracle's database: every
 * migration replayed). Own-number slice S6b; Owner Card A; contract #736 §5.4.
 *
 *   rule          hold_until = first own-number connect (own_number_audit 'connect') or retirement of the shop
 *                 AFTER the transfer was made + 7 days; never renewed; another shop's event ignored
 *   M479 parity   for a shop with no event, the restated cancel_stale_order_atomic gives exactly M479's answer
 *                 and effects on every reason (M479 body installed beside it as a copy, each case rolled back)
 *   hold          own_number_hold while held, after proof protection and the paid gate; one audit row per
 *                 transfer; after the 7 days (or when the transfer's own deadline is later) exactly as today
 *   non-order     svc_own_number_expire_transfer expires only when not held, locked, once
 *   list          svc_own_number_held_transfers needs a filter; returns held pending transfers only
 *   race          connect before vs after the timer: either held or ended as today, never a half state
 *   catalog       attributes (DB-002), ACL service_role only, one overload each, drift guard, applies twice,
 *                 rollback restores the M479 body and drops only M595's functions, DB-006 untouched
 *
 * Fails, never skips, without a disposable local database.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the M595 tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8');
const MIGRATION_IN_TX = read('supabase/migrations/595_own_number_transfer_hold.sql').replace(/^(BEGIN|COMMIT);$/gm, '');
const ROLLBACK_IN_TX = read('docs/ops/595-own-number-transfer-hold-rollback.sql').replace(/^(BEGIN|COMMIT);$/gm, '');
const M479 = read('supabase/migrations/479_offline_merchant_approval.sql');
const M479_BODY = (() => {
  const start = M479.indexOf('CREATE OR REPLACE FUNCTION public.cancel_stale_order_atomic(');
  const end = M479.indexOf('END; $$;', start) + 'END; $$;'.length;
  return M479.slice(start, end);
})();
const M479_MD5 = '92bd96b189406c837028685cee21bfd1';
const M532_COA_MD5 = '2f256ac2930f8a06aa7124ecd5a9ae0c';
// M606 (pay on delivery stage 1) later restates cancel_stale_order_atomic. A rollback runs newest first, so the
// M595 catalog checks undo M606 first, inside the same rolled-back transaction, when the database has it.
const M606_ROLLBACK_IN_TX = read('docs/ops/606-pod-unpaid-order-protection-rollback.sql').replace(/^(BEGIN|COMMIT);$/gm, '');
const M640_ROLLBACK_IN_TX = read('docs/ops/640-web-bank-tender-authority-rollback.sql').replace(/^(BEGIN|COMMIT);$/gm, '');
const M644_ROLLBACK_IN_TX = read('docs/ops/644-web-bank-proof-authority-rollback.sql').replace(/^(BEGIN|COMMIT);$/gm, '');
const M647_ROLLBACK_IN_TX = read('docs/ops/647-web-bank-service-authority-rollback.sql').replace(/^(BEGIN|COMMIT);$/gm, '');
const M650_ROLLBACK_IN_TX = read('docs/ops/650-web-bank-proof-maintenance-rollback.sql').replace(/^(BEGIN|COMMIT);$/gm, '');
const M651_ROLLBACK_IN_TX = read('docs/ops/651-web-bank-provider-credential-fence-rollback.sql').replace(/^(BEGIN|COMMIT);$/gm, '');
const M711_ROLLBACK_IN_TX = read('docs/ops/711-customer-fee-web-shop-card-rollback.sql').replace(/^(BEGIN|COMMIT);$/gm, '');
const M723_ROLLBACK_IN_TX = read('docs/ops/723-waaiio-pay-table-bills-rollback.sql').replace(/^(BEGIN|COMMIT);$/gm, '');
const M727_ROLLBACK_IN_TX = read('docs/ops/727-waaiio-pay-table-ordering-rollback.sql').replace(/^(BEGIN|COMMIT);$/gm, '');
async function undoLaterMigrations(c: pg.PoolClient) {
  // M727 rewrote cancel_order_immediate (checked by M640's rollback) and builds on M723: it goes first.
  const ordering = await c.query("SELECT to_regprocedure('private.table_order_place_727(text,uuid,uuid,jsonb)') IS NOT NULL AS present");
  if (ordering.rows[0].present) await c.query(M727_ROLLBACK_IN_TX);
  // M723 rewrote cancel_stale_order_atomic in place after M640; its rollback goes first (newest first).
  const bills = await c.query("SELECT to_regclass('public.table_bills') IS NOT NULL AS present");
  if (bills.rows[0].present) await c.query(M723_ROLLBACK_IN_TX);
  // M711 rewrote the prepare chain in place; M651's rollback grants EXECUTE on an overload M711
  // drops, so M711's rollback goes first when the database has it (#1608@r6 S3.1c).
  const lined = await c.query("SELECT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace"
    + " WHERE n.nspname='public' AND p.proname='svc_web_bank_card_prepare_651'"
    + " AND pg_get_function_identity_arguments(p.oid) LIKE '%p_customer_fee numeric%') AS present");
  if (lined.rows[0].present) await c.query(M711_ROLLBACK_IN_TX);
  const fence = await c.query("SELECT to_regclass('private.web_bank_card_credential_fences_651') IS NOT NULL AS present");
  if (fence.rows[0].present) await c.query(M651_ROLLBACK_IN_TX);
  const maintenance = await c.query("SELECT to_regclass('private.web_bank_upload_maintenance_650') IS NOT NULL AS present");
  if (maintenance.rows[0].present) await c.query(M650_ROLLBACK_IN_TX);
  const facade = await c.query("SELECT to_regclass('private.web_bank_admission_647') IS NOT NULL AS present");
  if (facade.rows[0].present) await c.query(M647_ROLLBACK_IN_TX);
  const proof = await c.query("SELECT to_regclass('private.web_bank_proofs_644') IS NOT NULL AS present");
  if (proof.rows[0].present) await c.query(M644_ROLLBACK_IN_TX);
  const later = await c.query("SELECT to_regclass('public.web_order_tenders') IS NOT NULL AS present");
  if (later.rows[0].present) {
    const empty = await c.query('SELECT NOT EXISTS (SELECT 1 FROM public.web_order_tenders) AS empty');
    expect(empty.rows[0].empty).toBe(true);
    await c.query(M640_ROLLBACK_IN_TX);
  }
  const { rows } = await c.query(`SELECT 1 FROM pg_attribute WHERE attrelid = 'public.orders'::regclass AND attname = 'payment_due' AND NOT attisdropped`);
  if (rows.length) await c.query(M606_ROLLBACK_IN_TX);
}
const COA = 'public.confirm_order_transfer_atomic(uuid,uuid,uuid,uuid,boolean)';

let pool: pg.Pool;
type Row = Record<string, any>;
const q = async <T = Row>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];

/** As the app calls it: service_role, named arguments. */
async function asService<T = Row>(sql: string, args: unknown[] = []): Promise<T[]> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL ROLE service_role');
    const { rows } = await c.query(sql, args);
    await c.query('COMMIT');
    return rows as T[];
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
const cso = async (orderId: string) => (await asService<{ r: Row }>('SELECT public.cancel_stale_order_atomic(p_order_id => $1) AS r', [orderId]))[0].r;
const expire = async (id: string) => (await asService<{ r: Row }>('SELECT public.svc_own_number_expire_transfer(p_transfer_id => $1) AS r', [id]))[0].r;
const holdUntil = async (shopId: string | null, at: string | null) =>
  (await asService<{ v: Date | null }>('SELECT public.svc_own_number_transfer_hold_until(p_business_id => $1, p_created_at => $2::timestamptz) AS v', [shopId, at]))[0].v;
const heldList = async (args: { shop?: string; transfers?: string[]; bookings?: string[] }) =>
  asService<{ transfer_id: string; booking_id: string | null; held_until: Date }>(
    'SELECT * FROM public.svc_own_number_held_transfers(p_business_id => $1, p_transfer_ids => $2::uuid[], p_booking_ids => $3::uuid[])',
    [args.shop ?? null, args.transfers ?? null, args.bookings ?? null]);

let serial = 0;
async function shop(): Promise<string> {
  const owner = randomUUID(), id = randomUUID();
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@m595.test`]);
  await q(`INSERT INTO public.profiles (id, first_name, last_name, email) VALUES ($1, 'M595', 'Test', $2) ON CONFLICT (id) DO NOTHING`, [owner, `${owner}@m595.test`]);
  await q(`INSERT INTO public.businesses (id, name, slug, owner_id, country_code, address, city, neighborhood, phone, status, wa_method)
    VALUES ($1, 'm595', $2, $3, 'NG', '1 Test', 'T', 'T', '+1', 'active', 'transfer')`, [id, `m595-${id}`, owner]);
  return id;
}
const ownerOf = async (shopId: string) => (await q<{ owner_id: string }>('SELECT owner_id FROM public.businesses WHERE id = $1', [shopId]))[0].owner_id;
const ago = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();
const ahead = (h: number) => new Date(Date.now() + h * 3600_000).toISOString();

async function connectAt(shopId: string, at: string) {
  await q(`INSERT INTO public.own_number_audit (action, business_id, actor, created_at) VALUES ('connect', $1, 'test', $2)`, [shopId, at]);
}
async function retireAt(shopId: string, at: string) {
  await q(`INSERT INTO public.own_number_retirements (channel_id, business_id, reason, retired_at, digits, phone_number_id)
    VALUES ($1, $2, 'own_number_leave', $3, $4, $5)`, [randomUUID(), shopId, at, `23491${String(serial++).padStart(8, '0')}`, String(1e14 + serial)]);
}

type OrderOpts = { createdH?: number; status?: string; marker?: 'instant' | 'bank_transfer' | 'committed' | 'prepayment' | null;
  markerExpiresH?: number; transfer?: boolean; transferCreatedH?: number; transferExpiresH?: number; proof?: 'timely' | 'legacy' | 'protected' | null;
  payment?: 'success' | 'pending' | null; stock?: number };
async function order(shopId: string, o: OrderOpts = {}) {
  const id = randomUUID(), owner = await ownerOf(shopId);
  const createdH = o.createdH ?? 72;
  await q(`INSERT INTO public.orders (id, business_id, user_id, reference_code, status, created_at, total_amount)
    VALUES ($1, $2, $3, $4, $5, $6, 1000)`, [id, shopId, owner, `OR-${id.slice(0, 8)}`, o.status ?? 'pending', ago(createdH)]);
  let productId: string | null = null;
  if (o.stock !== undefined) {
    productId = randomUUID();
    await q(`INSERT INTO public.products (id, business_id, name, price, track_inventory, stock_quantity) VALUES ($1, $2, 'P', 1000, true, $3)`, [productId, shopId, o.stock]);
    await q(`INSERT INTO public.order_items (order_id, product_id, unit_price, quantity) VALUES ($1, $2, 1000, 2)`, [id, productId]);
  }
  if (o.marker) {
    await q(`INSERT INTO public.order_stock_applications (order_id, reservation_class, expires_at) VALUES ($1, $2, $3)`,
      [id, o.marker, o.markerExpiresH === undefined ? ago(1) : (o.markerExpiresH >= 0 ? ahead(o.markerExpiresH) : ago(-o.markerExpiresH))]);
  }
  let transferId: string | null = null;
  if (o.transfer !== false) {
    transferId = randomUUID();
    const expiresH = o.transferExpiresH ?? -1;
    await q(`INSERT INTO public.pending_transfers (id, business_id, order_id, customer_phone, expected_amount, currency, reference_code, status, created_at, expires_at,
        proof_submitted_at, proof_text, proof_protected)
      VALUES ($1, $2, $3, '+2348000000000', 100000, 'NGN', $4, 'pending', $5, $6, $7, $8, $9)`,
      [transferId, shopId, id, `WA-${transferId.slice(0, 6)}`, ago(o.transferCreatedH ?? createdH), expiresH >= 0 ? ahead(expiresH) : ago(-expiresH),
        o.proof === 'timely' ? ago(createdH - 1) : null, o.proof === 'timely' || o.proof === 'legacy' ? 'paid' : null, o.proof === 'protected']);
  }
  if (o.payment) {
    await q(`INSERT INTO public.payments (business_id, order_id, amount, currency, status, gateway_reference, gateway)
      VALUES ($1, $2, 1000, 'NGN', $3, $4, 'paystack')`, [shopId, id, o.payment, `p-${randomUUID()}`]);
  }
  return { id, transferId, productId };
}
async function transferNonOrder(shopId: string, o: { createdH?: number; expiresH?: number; status?: string; booking?: string | null } = {}) {
  const id = randomUUID();
  await q(`INSERT INTO public.pending_transfers (id, business_id, booking_id, customer_phone, expected_amount, currency, reference_code, status, created_at, expires_at)
    VALUES ($1, $2, $3, '+2348000000001', 100000, 'NGN', $4, $5, $6, $7)`,
    [id, shopId, o.booking ?? null, `WB-${id.slice(0, 6)}`, o.status ?? 'pending', ago(o.createdH ?? 30), (o.expiresH ?? -1) >= 0 ? ahead(o.expiresH!) : ago(-(o.expiresH ?? -1))]);
  return id;
}
async function booking(shopId: string) {
  const id = randomUUID();
  await q(`INSERT INTO public.bookings (id, business_id, user_id, status, reference_code, date, time, party_size, created_at)
    VALUES ($1, $2, $3, 'pending', $4, CURRENT_DATE, '10:00', 1, $5)`, [id, shopId, await ownerOf(shopId), `BK-${id.slice(0, 8)}`, ago(72)]);
  return id;
}
const state = async (o: { id: string; transferId: string | null; productId: string | null }) => ({
  order: (await q('SELECT status FROM public.orders WHERE id = $1', [o.id]))[0].status,
  transfer: o.transferId ? (await q('SELECT status, proof_protected FROM public.pending_transfers WHERE id = $1', [o.transferId]))[0] : null,
  stock: o.productId ? (await q('SELECT stock_quantity FROM public.products WHERE id = $1', [o.productId]))[0].stock_quantity : null,
  marker: (await q('SELECT count(*)::int AS n FROM public.order_stock_applications WHERE order_id = $1', [o.id]))[0].n,
  payments: (await q(`SELECT status FROM public.payments WHERE order_id = $1 ORDER BY status`, [o.id])).map(r => r.status),
});
const heldAudits = async (transferId: string) =>
  q(`SELECT business_id, details FROM public.own_number_audit WHERE action = 'own_number_transfer_held' AND details->>'transfer_id' = $1`, [transferId]);

/** Runs fn in a transaction that is always rolled back, as postgres (to call the M479 copy) or service_role. */
async function inRolledBack<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try { await c.query('BEGIN'); return await fn(c); } finally { await c.query('ROLLBACK'); c.release(); }
}
async function parity(o: { id: string; transferId: string | null; productId: string | null }) {
  const run = (fn: string) => inRolledBack(async c => {
    const { rows } = await c.query(`SELECT ${fn}($1) AS r`, [o.id]);
    const after = {
      order: (await c.query('SELECT status FROM public.orders WHERE id = $1', [o.id])).rows[0]?.status ?? null,
      transfer: o.transferId ? (await c.query('SELECT status, proof_protected FROM public.pending_transfers WHERE id = $1', [o.transferId])).rows[0] : null,
      stock: o.productId ? (await c.query('SELECT stock_quantity FROM public.products WHERE id = $1', [o.productId])).rows[0].stock_quantity : null,
      marker: (await c.query('SELECT count(*)::int AS n FROM public.order_stock_applications WHERE order_id = $1', [o.id])).rows[0].n,
      payments: (await c.query('SELECT status FROM public.payments WHERE order_id = $1 ORDER BY status', [o.id])).rows.map(r => r.status),
      audits: (await c.query(`SELECT count(*)::int AS n FROM public.own_number_audit WHERE action = 'own_number_transfer_held'`)).rows[0].n,
    };
    return { r: rows[0].r, after };
  });
  return { old: await run('public.m595_test_m479_cso'), now: await run('public.cancel_stale_order_atomic') };
}

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: url, max: 8, options: '-c timezone=UTC' });
  // The M479 body, installed beside the M595 one under another name, to compare answers and effects.
  await q(M479_BODY.replace('public.cancel_stale_order_atomic(', 'public.m595_test_m479_cso('));
}, 120_000);
afterAll(async () => {
  await q('DROP FUNCTION IF EXISTS public.m595_test_m479_cso(uuid)');
  await pool?.end();
});

describe('M595 rule: hold_until', () => {
  it('no event, null input, event before the transfer, or another shop\'s event → NULL', async () => {
    const a = await shop(), b = await shop();
    await connectAt(a, ago(50));
    await connectAt(b, ago(5));
    await retireAt(b, ago(4));
    expect(await holdUntil(a, ago(10))).toBeNull(); // a's connect was before
    expect(await holdUntil(await shop(), ago(10))).toBeNull();
    expect(await holdUntil(null, ago(10))).toBeNull();
    expect(await holdUntil(a, null)).toBeNull();
  });

  it('first connect or retirement after the transfer + 7 days; earliest wins; a later event never renews it', async () => {
    const s = await shop();
    const created = ago(30), first = ago(20), later = ago(2);
    await retireAt(s, first);
    await connectAt(s, later);
    const v = await holdUntil(s, created);
    expect(v!.getTime()).toBe(new Date(first).getTime() + 7 * 86400_000);
    const s2 = await shop();
    await connectAt(s2, first);
    await retireAt(s2, later);
    expect((await holdUntil(s2, created))!.getTime()).toBe(new Date(first).getTime() + 7 * 86400_000);
    // An event made exactly at creation is not "after".
    const s3 = await shop();
    await connectAt(s3, created);
    expect(await holdUntil(s3, created)).toBeNull();
  });
});

describe('M595 cancel_stale_order_atomic: identical to M479 for a shop with no own-number event', () => {
  const cases: [string, OrderOpts | 'missing', string | true][] = [
    ['not_found', 'missing', 'not_found'],
    ['confirmed order', { status: 'confirmed', marker: 'bank_transfer' }, 'confirmed'],
    ['committed marker', { marker: 'committed' }, 'committed_not_cancellable'],
    ['bank_transfer marker not expired', { marker: 'bank_transfer', markerExpiresH: 5, transferExpiresH: 5 }, 'bank_transfer_not_expired'],
    ['instant marker not expired', { marker: 'instant', markerExpiresH: 5, transfer: false }, 'instant_not_expired'],
    ['prepayment not stale', { marker: 'prepayment', createdH: 2, transfer: false }, 'prepayment_not_stale'],
    ['legacy no marker not stale', { createdH: 2 }, 'legacy_no_marker_not_stale'],
    ['already protected proof', { marker: 'bank_transfer', proof: 'protected' }, 'proof_protected'],
    ['timely proof', { marker: 'bank_transfer', proof: 'timely' }, 'proof_protected'],
    ['legacy proof', { marker: 'bank_transfer', proof: 'legacy' }, 'legacy_proof_held'],
    ['successful payment', { marker: 'bank_transfer', payment: 'success' }, 'has_successful_payment'],
    ['expired, cancelled with stock restored and pending payment voided', { marker: 'bank_transfer', stock: 3, payment: 'pending' }, true],
    ['legacy stale order with no transfer', { transfer: false }, true],
  ];
  for (const [name, opts, expected] of cases) {
    it(name, async () => {
      const s = await shop();
      const o = opts === 'missing' ? { id: randomUUID(), transferId: null, productId: null } : await order(s, opts);
      const { old, now } = await parity(o);
      expect(now).toEqual(old);
      if (expected === true) expect(now.r.cancelled).toBe(true);
      else expect(now.r).toMatchObject({ cancelled: false, reason: expected });
    });
  }

  it('a shop whose connect came BEFORE the transfer: identical to M479 (cancelled)', async () => {
    const s = await shop();
    await connectAt(s, ago(100));
    const o = await order(s, { marker: 'bank_transfer', stock: 2 });
    const { old, now } = await parity(o);
    expect(now).toEqual(old);
    expect(now.r.cancelled).toBe(true);
  });
});

describe('M595 cancel_stale_order_atomic: the hold', () => {
  it('connect after the transfer → own_number_hold with held_until; nothing ended; one audit row however often it runs', async () => {
    const s = await shop();
    const o = await order(s, { marker: 'bank_transfer', stock: 4, payment: 'pending' });
    const event = ago(10);
    await connectAt(s, event);
    const r1 = await cso(o.id);
    const r2 = await cso(o.id);
    expect(r1).toMatchObject({ cancelled: false, reason: 'own_number_hold' });
    expect(new Date(r1.held_until).getTime()).toBe(new Date(event).getTime() + 7 * 86400_000);
    expect(r2.reason).toBe('own_number_hold');
    expect(await state(o)).toEqual({ order: 'pending', transfer: { status: 'pending', proof_protected: false }, stock: 4, marker: 1, payments: ['pending'] });
    const audits = await heldAudits(o.transferId!);
    expect(audits).toHaveLength(1);
    expect(audits[0].business_id).toBe(s);
    expect(audits[0].details).toMatchObject({ transfer_id: o.transferId, order_id: o.id });
  });

  it('a retirement after the transfer holds it the same way', async () => {
    const s = await shop();
    const o = await order(s, { marker: 'bank_transfer' });
    await retireAt(s, ago(3));
    expect((await cso(o.id)).reason).toBe('own_number_hold');
  });

  it('proof protection and a successful payment still win over the hold (same answers as M479)', async () => {
    for (const opts of [{ proof: 'timely' as const }, { proof: 'legacy' as const }, { payment: 'success' as const }]) {
      const s = await shop();
      const o = await order(s, { marker: 'bank_transfer', ...opts });
      await connectAt(s, ago(10));
      const { old, now } = await parity(o);
      expect(now).toEqual(old);
      expect(now.r.reason).not.toBe('own_number_hold');
    }
  });

  it('after the 7 days → cancelled exactly as M479', async () => {
    const s = await shop();
    const o = await order(s, { createdH: 24 * 10, marker: 'bank_transfer', stock: 1 });
    await connectAt(s, ago(24 * 9)); // hold ended 2 days ago
    const { old, now } = await parity(o);
    expect(now).toEqual(old);
    expect(now.r.cancelled).toBe(true);
  });

  it('when the transfer\'s own deadline is later than the hold, the own deadline applies (no hold; M479 answer)', async () => {
    const s = await shop();
    // Legacy no-marker order older than 48 h whose transfer deadline is 10 days ahead.
    const o = await order(s, { transferExpiresH: 24 * 10 });
    await connectAt(s, ago(1));
    const { old, now } = await parity(o);
    expect(now).toEqual(old);
    expect(now.r.reason).not.toBe('own_number_hold');
  });

  it('another shop\'s connect does not hold this shop\'s order', async () => {
    const s = await shop(), other = await shop();
    const o = await order(s, { marker: 'bank_transfer' });
    await connectAt(other, ago(1));
    expect((await cso(o.id)).cancelled).toBe(true);
  });

  it('race, both orders: connect first → held; timer first → ended as today, and a later connect changes nothing', async () => {
    const s1 = await shop();
    const o1 = await order(s1, { marker: 'bank_transfer' });
    await connectAt(s1, new Date().toISOString());
    expect((await cso(o1.id)).reason).toBe('own_number_hold');
    expect(await state(o1)).toMatchObject({ order: 'pending', transfer: { status: 'pending' } });

    const s2 = await shop();
    const o2 = await order(s2, { marker: 'bank_transfer' });
    expect((await cso(o2.id)).cancelled).toBe(true);
    await connectAt(s2, new Date().toISOString());
    expect(await state(o2)).toMatchObject({ order: 'cancelled', transfer: { status: 'expired' } });
    expect(await heldList({ shop: s2 })).toEqual([]);
    expect((await cso(o2.id)).reason).toBe('cancelled');
  });
});

describe('M595 non-order expiry and the held list', () => {
  it('svc_own_number_expire_transfer: not held → expired once; held → kept with held_until and one audit row', async () => {
    const s = await shop();
    const free = await transferNonOrder(s);
    expect(await expire(free)).toEqual({ expired: true });
    expect(await expire(free)).toEqual({ expired: false, reason: 'status_expired' });

    const held = await transferNonOrder(s);
    await connectAt(s, ago(2));
    const r = await expire(held);
    expect(r).toMatchObject({ expired: false, reason: 'own_number_hold' });
    await expire(held);
    expect((await q('SELECT status FROM public.pending_transfers WHERE id = $1', [held]))[0].status).toBe('pending');
    const audits = await heldAudits(held);
    expect(audits).toHaveLength(1);
    expect(audits[0].details.order_id).toBeNull();
  });

  it('svc_own_number_expire_transfer refuses unknown, settled and order transfers', async () => {
    const s = await shop();
    expect(await expire(randomUUID())).toEqual({ expired: false, reason: 'not_found' });
    expect(await expire(await transferNonOrder(s, { status: 'confirmed' }))).toEqual({ expired: false, reason: 'status_confirmed' });
    const o = await order(s, { marker: 'bank_transfer' });
    expect(await expire(o.transferId!)).toEqual({ expired: false, reason: 'order_linked' });
    expect((await state(o)).transfer!.status).toBe('pending');
  });

  it('svc_own_number_held_transfers: held pending transfers only, by shop, transfer or booking; no filter → nothing', async () => {
    const s = await shop(), other = await shop();
    const bk = await booking(s);
    const heldT = await transferNonOrder(s, { booking: bk });
    const notExpired = await transferNonOrder(s, { expiresH: 24 * 10 });
    const settled = await transferNonOrder(s, { status: 'rejected' });
    const otherT = await transferNonOrder(other);
    await connectAt(s, ago(1));
    const byShop = await heldList({ shop: s });
    expect(byShop.map(h => h.transfer_id)).toEqual([heldT]);
    expect(byShop[0].booking_id).toBe(bk);
    expect((await heldList({ bookings: [bk] })).map(h => h.transfer_id)).toEqual([heldT]);
    expect((await heldList({ transfers: [heldT, notExpired, settled, otherT] })).map(h => h.transfer_id)).toEqual([heldT]);
    expect(await heldList({})).toEqual([]);
  });
});

describe('M595 catalog', () => {
  const FNS = ['private.own_number_transfer_hold_until(uuid, timestamptz)', 'private.own_number_note_transfer_held(uuid, uuid, timestamptz)',
    'private.own_number_held_transfers(uuid, uuid[], uuid[])', 'private.own_number_expire_transfer(uuid)',
    'public.svc_own_number_transfer_hold_until(uuid, timestamptz)', 'public.svc_own_number_held_transfers(uuid, uuid[], uuid[])',
    'public.svc_own_number_expire_transfer(uuid)'];

  it('attributes: private definer with search_path "", wrappers invoker, cancel_stale_order_atomic keeps M479\'s (DB-002)', async () => {
    const rows = await q(`SELECT n.nspname || '.' || p.proname AS f, p.prosecdef, p.proconfig, p.provolatile, pg_get_userbyid(p.proowner) AS owner
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE (n.nspname = 'private' AND p.proname IN ('own_number_transfer_hold_until', 'own_number_note_transfer_held', 'own_number_held_transfers', 'own_number_expire_transfer'))
         OR (n.nspname = 'public' AND p.proname IN ('svc_own_number_transfer_hold_until', 'svc_own_number_held_transfers', 'svc_own_number_expire_transfer', 'cancel_stale_order_atomic'))
      ORDER BY 1`);
    expect(rows.map(r => r.f)).toEqual(['private.own_number_expire_transfer', 'private.own_number_held_transfers', 'private.own_number_note_transfer_held',
      'private.own_number_transfer_hold_until', 'public.cancel_stale_order_atomic', 'public.svc_own_number_expire_transfer',
      'public.svc_own_number_held_transfers', 'public.svc_own_number_transfer_hold_until']);
    for (const r of rows) {
      if (r.f.startsWith('private.')) expect(r).toMatchObject({ prosecdef: true, proconfig: ['search_path=""'], owner: 'postgres' });
      else if (r.f.startsWith('public.svc_')) expect(r).toMatchObject({ prosecdef: false, proconfig: ['search_path=public, pg_temp'] });
      else expect(r).toMatchObject({ prosecdef: true, proconfig: ['search_path=public'], provolatile: 'v', owner: 'postgres' });
    }
    const [coa] = await q(`SELECT p.prosecdef, p.proconfig, p.provolatile, pg_get_userbyid(p.proowner) AS owner, obj_description(p.oid, 'pg_proc') AS comment,
      pg_get_function_result(p.oid) AS result, p.prosrc LIKE '%private.own_number_transfer_hold_until%' AS reads_hold
      FROM pg_proc p WHERE p.oid = $1::regprocedure`, [COA]);
    expect(coa).toEqual({ prosecdef: true, proconfig: ['search_path=public'], provolatile: 'v', owner: 'postgres', comment: null, result: 'jsonb', reads_hold: true });
    // The hold is read on the server, never passed in: the signature is unchanged.
    const [{ args }] = await q(`SELECT pg_get_function_identity_arguments($1::regprocedure) AS args`, [COA]);
    expect(args).toBe('p_transfer_id uuid, p_order_id uuid, p_business_id uuid, p_confirmed_by uuid, p_approve_fulfillment boolean');
  });

  it('ACL: service_role only; nobody runs the audit helper; anon and authenticated run none', async () => {
    for (const f of [...FNS, 'public.cancel_stale_order_atomic(uuid)', COA]) {
      const [r] = await q(`SELECT has_function_privilege('anon', $1, 'EXECUTE') AS anon, has_function_privilege('authenticated', $1, 'EXECUTE') AS auth,
        has_function_privilege('service_role', $1, 'EXECUTE') AS svc,
        EXISTS (SELECT 1 FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = $1::regprocedure AND a.grantee = 0) AS pub`, [f]);
      expect([f, r.anon, r.auth, r.pub]).toEqual([f, false, false, false]);
      expect([f, r.svc]).toEqual([f, !f.startsWith('private.own_number_note_transfer_held')]);
    }
    await expect(inRolledBack(async c => { await c.query('SET LOCAL ROLE authenticated'); await c.query('SELECT public.cancel_stale_order_atomic($1)', [randomUUID()]); }))
      .rejects.toThrow(/permission denied/);
  });

  it('applies again with the same result; the drift guard refuses an unknown body', async () => {
    const md5 = async (c: pg.PoolClient) => (await c.query(`SELECT md5(pg_get_functiondef('public.cancel_stale_order_atomic(uuid)'::regprocedure)) AS m`)).rows[0].m;
    await inRolledBack(async c => {
      await undoLaterMigrations(c);
      const before = await md5(c);
      await c.query(MIGRATION_IN_TX);
      expect(await md5(c)).toBe(before);
    });
    await expect(inRolledBack(async c => {
      await undoLaterMigrations(c);
      await c.query(M479_BODY.replace('-- 1. Lock order row', '-- 1. Lock order row (drifted)'));
      await c.query(MIGRATION_IN_TX);
    })).rejects.toThrow(/M595 cancel_stale_order_atomic source drift/);
    await expect(inRolledBack(async c => {
      await undoLaterMigrations(c);
      const def = (await c.query(`SELECT pg_get_functiondef($1::regprocedure) AS d`, [COA])).rows[0].d as string;
      await c.query(def.replace('-- 1. Lock order', '-- 1. Lock order (drifted)'));
      await c.query(MIGRATION_IN_TX);
    })).rejects.toThrow(/M595 confirm_order_transfer_atomic source drift/);
  });

  it('rollback restores the exact M479 body and drops only M595\'s functions; DB-006 and every other function unchanged', async () => {
    await inRolledBack(async c => {
      await undoLaterMigrations(c);
      const defs = async () => Object.fromEntries((await c.query(`SELECT n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS f,
        md5(pg_get_functiondef(p.oid)) AS m FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname IN ('public', 'private') AND p.prokind = 'f' AND p.proname <> 'm595_test_m479_cso'`)).rows.map(r => [r.f, r.m]));
      const withM595 = await defs();
      await c.query(ROLLBACK_IN_TX);
      expect((await c.query(`SELECT md5(pg_get_functiondef('public.cancel_stale_order_atomic(uuid)'::regprocedure)) AS m`)).rows[0].m).toBe(M479_MD5);
      expect((await c.query(`SELECT md5(pg_get_functiondef($1::regprocedure)) AS m`, [COA])).rows[0].m).toBe(M532_COA_MD5);
      const without = await defs();
      expect(Object.keys(withM595).filter(f => !(f in without)).sort()).toEqual([
        'private.own_number_expire_transfer(p_transfer_id uuid)',
        'private.own_number_held_transfers(p_business_id uuid, p_transfer_ids uuid[], p_booking_ids uuid[])',
        'private.own_number_note_transfer_held(p_transfer_id uuid, p_order_id uuid, p_held_until timestamp with time zone)',
        'private.own_number_transfer_hold_until(p_business_id uuid, p_created_at timestamp with time zone)',
        'public.svc_own_number_expire_transfer(p_transfer_id uuid)',
        'public.svc_own_number_held_transfers(p_business_id uuid, p_transfer_ids uuid[], p_booking_ids uuid[])',
        'public.svc_own_number_transfer_hold_until(p_business_id uuid, p_created_at timestamp with time zone)',
      ]);
      expect(Object.keys(without).filter(f => withM595[f] !== without[f]).sort()).toEqual(['public.cancel_stale_order_atomic(p_order_id uuid)',
        'public.confirm_order_transfer_atomic(p_transfer_id uuid, p_order_id uuid, p_business_id uuid, p_confirmed_by uuid, p_approve_fulfillment boolean)']);
      await c.query(MIGRATION_IN_TX);
      expect(await defs()).toEqual(withM595);
      const db006 = (await c.query(`SELECT proname, proconfig FROM pg_proc WHERE proname IN ('initialize_terminal_effects', 'finalize_payment_confirmation')`)).rows;
      expect(db006.length).toBeGreaterThan(0);
      for (const r of db006) expect(r.proconfig).toEqual(['search_path=public, extensions']);
    });
  });
});
