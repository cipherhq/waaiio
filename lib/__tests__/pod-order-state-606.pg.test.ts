/**
 * M606 on real PostgreSQL (every migration applied): pay on delivery, stage 1, unpaid-order protection
 * (requirements r3.1 PS1, PS4; acceptance `pod-order-state-db` part 1, the DB parts of `pod-navigation-cancel`,
 * the early-payment case). Fails, never skips, without a database.
 *
 *   fields   CHECK on the new order fields; browsers/anon can't set them; nobody changes the method after
 *            checkout; an acceptance is recorded once.
 *   status   an unpaid pay-on-delivery order changes status only through the payment authority or the cancel
 *            functions, for every role (service_role, the owner's RLS write, postgres itself).
 *   cancel   cancel_stale_order_atomic as each timer calls it (48 h, stock hold expiry, expired transfer,
 *            ordering re-entry) never ends one; cancel_order_immediate takes only the three pay-on-delivery
 *            reasons, before pickup; every reason the app sends today (navigation words, ordering) is refused.
 *   pay      apply_order_stock_once confirms it on a successful payment of this order (early payment) and
 *            never without one.
 *   tracking update_order_tracking refuses before touching the row.
 *   today    orders without payment_due behave exactly as before; re-running M606 is a no-op.
 */
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env.TEST_DATABASE_URL || '';
if (!url) throw new Error('TEST_DATABASE_URL is required for the M606 pay-on-delivery tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

pg.types.setTypeParser(1700, Number);
// Run as postgres (the owner of every migration object) even where the local login role differs.
const pool = new pg.Pool({ connectionString: url, max: 10, options: '-c role=postgres' });
type Row = Record<string, any>;
const q = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows as Row[];
const M606 = readFileSync('supabase/migrations/606_pod_unpaid_order_protection.sql', 'utf8');

type Outcome = { ok: true; rows: Row[] } | { ok: false; code?: string; message: string };
/**
 * Run `sql` in its own transaction as `role` ('owner' = the connection's own role). With `ordersGrant`,
 * service_role gets the orders table privileges production gives it (the replayed test catalog has none)
 * for this transaction only: granted before, revoked before commit.
 */
async function as(role: string, sql: string, values: unknown[] = [], claims?: Row, ordersGrant = false): Promise<Outcome> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    if (ordersGrant) await c.query(`GRANT SELECT, INSERT, UPDATE ON public.orders TO ${role}`);
    if (claims) await c.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claims)]);
    if (role !== 'owner') await c.query(`SET LOCAL ROLE ${role}`);
    const out: Outcome = await c.query(sql, values).then(r => ({ ok: true as const, rows: r.rows }),
      (e: { code?: string; message: string }) => ({ ok: false as const, code: e.code, message: e.message }));
    if (out.ok && ordersGrant) { await c.query('RESET ROLE'); await c.query(`REVOKE SELECT, INSERT, UPDATE ON public.orders FROM ${role}`); }
    await c.query(out.ok ? 'COMMIT' : 'ROLLBACK');
    return out;
  } finally { c.release(); }
}
/** The app's service client writing orders directly (update-status, bulk, request-balance). */
const asService = (sql: string, values: unknown[] = []) => as('service_role', sql, values, { role: 'service_role' }, true);
/**
 * The shop owner's browser writing orders directly (PostgREST, RLS on). Production keeps Supabase's default
 * table grants for `authenticated`; the replayed test catalog does not, so they are granted inside this
 * transaction only. Always rolled back: the outcome is what PostgreSQL said.
 */
async function asBrowser(sql: string, values: unknown[] = []): Promise<Outcome> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('GRANT SELECT, INSERT, UPDATE ON public.orders TO authenticated');
    await c.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: owner, role: 'authenticated' })]);
    await c.query('SET LOCAL ROLE authenticated');
    return await c.query(sql, values).then(r => ({ ok: true as const, rows: r.rows }),
      (e: { code?: string; message: string }) => ({ ok: false as const, code: e.code, message: e.message }));
  } finally { await c.query('ROLLBACK'); c.release(); }
}
const svc = async (sql: string, values: unknown[] = []) => {
  const out = await as('service_role', sql, values, { role: 'service_role' });
  if (!out.ok) throw new Error(`${out.code} ${out.message}`);
  return out.rows[0];
};

let owner = '', biz = '';
async function newUser(): Promise<string> {
  const id = randomUUID();
  await q(`ALTER TABLE auth.users DISABLE TRIGGER ALL;
    INSERT INTO auth.users (id, raw_app_meta_data) VALUES ('${id}', '{}'::jsonb);
    ALTER TABLE auth.users ENABLE TRIGGER ALL;
    INSERT INTO public.profiles (id, first_name, last_name, email) VALUES ('${id}', 'M606', 'Owner', 'm606-${id}@test.local');`);
  return id;
}
async function newShop(o: string): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO public.businesses (id, name, slug, owner_id, address, city, neighborhood, phone, status, country_code)
    VALUES ($1::uuid, 'M606 shop', 'm606-' || $1::text, $2, '1 Test', 'Lagos', 'VI', '+0000', 'active', 'NG')`, [id, o]);
  return id;
}

type OrderOpts = { pod?: 'on_delivery' | 'at_pickup' | null; methods?: string[]; accepted?: boolean; status?: string;
  ageHours?: number; stock?: number; marker?: 'instant' | 'bank_transfer' | 'prepayment' | null; markerExpired?: boolean };
/** An order with one tracked product (stock 10 by default, 2 reserved), optionally pay-on-delivery. */
async function order(o: OrderOpts = {}): Promise<{ id: string; product: string }> {
  const id = randomUUID(), product = randomUUID();
  const pod = o.pod === undefined ? 'on_delivery' : o.pod;
  await q(`INSERT INTO public.products (id, business_id, name, price, track_inventory, stock_quantity)
    VALUES ($1, $2, 'Jollof', 5000, true, $3)`, [product, biz, o.stock ?? 8]);
  await q(`INSERT INTO public.orders (id, business_id, user_id, status, reference_code, total_amount, created_at,
      payment_due, door_methods, shop_accepted_at, shop_accepted_by)
    VALUES ($1, $2, $3, $4::order_status, $5, 10000, now() - make_interval(hours => $6), $7, $8::text[],
      CASE WHEN $9 THEN now() END, CASE WHEN $9 THEN $3::uuid END)`,
  [id, biz, owner, o.status ?? 'pending', 'P' + id.replace(/-/g, '').slice(0, 9), o.ageHours ?? 0,
    pod, pod ? (o.methods ?? ['link', 'cash']) : null, !!pod && (o.accepted ?? true)]);
  await q(`INSERT INTO public.order_items (order_id, product_id, quantity, unit_price) VALUES ($1, $2, 2, 5000)`, [id, product]);
  if (o.marker !== null) {
    const cls = o.marker ?? 'instant';
    await q(`INSERT INTO public.order_stock_applications (order_id, item_count, reservation_class, expires_at)
      VALUES ($1, 1, $2, CASE WHEN $3 THEN now() - interval '1 minute' ELSE now() + interval '30 minutes' END)`,
    [id, cls, o.markerExpired ?? true]);
  }
  return { id, product };
}
async function payment(orderId: string, status: string): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO public.payments (id, business_id, amount, currency, gateway, gateway_reference, status, order_id)
    VALUES ($1::uuid, $2, 10000, 'NGN', 'paystack', 'm606-' || $1::text, $3::payment_status, $4)`, [id, biz, status, orderId]);
  return id;
}
const state = async (orderId: string) => (await q(`SELECT o.status::text AS status,
    (SELECT stock_quantity FROM public.products p JOIN public.order_items i ON i.product_id = p.id WHERE i.order_id = o.id) AS stock,
    (SELECT count(*)::int FROM public.order_stock_applications a WHERE a.order_id = o.id) AS markers
  FROM public.orders o WHERE o.id = $1`, [orderId]))[0];
const cancelStale = (id: string) => svc(`SELECT public.cancel_stale_order_atomic($1) AS r`, [id]).then(r => r.r);
const cancelNow = (id: string, reason: string | null) => svc(`SELECT public.cancel_order_immediate($1, $2) AS r`, [id, reason]).then(r => r.r);
async function pickedUp(orderId: string) {
  await q(`INSERT INTO public.delivery_jobs (business_id, order_id, status, picked_up_at) VALUES ($1, $2, 'picked_up', now())`, [biz, orderId]);
}

beforeAll(async () => { owner = await newUser(); biz = await newShop(owner); });
afterAll(async () => { await pool.end(); });

describe('M606 PS1: the order fields', () => {
  it('CHECK: a method list needs payment_due and is a non-empty subset of link/cash; acceptance needs payment_due', async () => {
    const bad = [
      [`'on_delivery'`, `NULL`, `NULL`],
      [`'on_delivery'`, `ARRAY[]::text[]`, `NULL`],
      [`'on_delivery'`, `ARRAY['card']`, `NULL`],
      [`'on_delivery'`, `ARRAY['link', NULL]`, `NULL`],
      [`'cod'`, `ARRAY['cash']`, `NULL`],
      [`NULL`, `ARRAY['cash']`, `NULL`],
      [`NULL`, `NULL`, `now()`],
    ];
    for (const [due, methods, at] of bad) {
      const out = await as('owner', `INSERT INTO public.orders (business_id, user_id, status, reference_code, payment_due, door_methods, shop_accepted_at)
        VALUES ($1, $2, 'pending', 'X' || floor(random() * 1e9)::text, ${due}, ${methods}, ${at})`, [biz, owner]);
      expect(out.ok, `${due} ${methods} ${at}`).toBe(false);
      if (!out.ok) expect(out.code).toBe('23514');
    }
    const ok = await as('owner', `INSERT INTO public.orders (business_id, user_id, status, reference_code, payment_due, door_methods)
      VALUES ($1, $2, 'pending', 'X' || floor(random() * 1e9)::text, 'at_pickup', ARRAY['cash']) RETURNING id`, [biz, owner]);
    expect(ok.ok).toBe(true);
  });

  it('browsers and anon cannot set or change the fields; nobody changes the method; acceptance is recorded once', async () => {
    const ins = await asBrowser(`INSERT INTO public.orders (business_id, user_id, status, reference_code, payment_due, door_methods)
      VALUES ($1, $2, 'pending', 'X' || floor(random() * 1e9)::text, 'on_delivery', ARRAY['cash'])`, [biz, owner]);
    expect(ins.ok).toBe(false);
    if (!ins.ok) expect(ins.code).toBe('42501');

    const o = await order({ accepted: false });
    const acceptAsOwner = await asBrowser(`UPDATE public.orders SET shop_accepted_at = now() WHERE id = $1`, [o.id]);
    expect(acceptAsOwner).toMatchObject({ ok: false, code: '42501' });
    for (const set of [`payment_due = 'at_pickup'`, `door_methods = ARRAY['link']`]) {
      expect(await asService(`UPDATE public.orders SET ${set} WHERE id = $1`, [o.id]))
        .toMatchObject({ ok: false, code: '42501' });
      expect(await as('owner', `UPDATE public.orders SET ${set} WHERE id = $1`, [o.id])).toMatchObject({ ok: false, code: '42501' });
    }
    // The server (service_role) records the acceptance once; it can't be changed afterwards.
    expect((await asService(`UPDATE public.orders SET shop_accepted_at = now(), shop_accepted_by = $2 WHERE id = $1`,
      [o.id, owner])).ok).toBe(true);
    expect(await asService(`UPDATE public.orders SET shop_accepted_at = NULL WHERE id = $1`, [o.id]))
      .toMatchObject({ ok: false, code: '42501' });
    // An ordinary order: the owner's browser keeps editing its other columns as today.
    const plain = await order({ pod: null });
    expect(await asBrowser(`UPDATE public.orders SET notes = 'ring twice' WHERE id = $1 RETURNING id`, [plain.id])).toEqual({ ok: true, rows: [{ id: plain.id }] });
  });
});

describe('M606 PS4 item 4: the status guard', () => {
  it('no role can move an unpaid pay-on-delivery order out of pending by writing the status', async () => {
    const o = await order();
    for (const to of ['confirmed', 'processing', 'ready', 'shipped', 'delivered', 'cancelled', 'paid_pending_approval']) {
      expect(await asService(`UPDATE public.orders SET status = $2::order_status WHERE id = $1`, [o.id, to]),
        `service_role -> ${to}`).toMatchObject({ ok: false, code: '42501' });
      expect(await asBrowser(`UPDATE public.orders SET status = $2::order_status WHERE id = $1`, [o.id, to]),
        `owner browser -> ${to}`).toMatchObject({ ok: false, code: '42501' });
      expect(await as('owner', `UPDATE public.orders SET status = $2::order_status WHERE id = $1`, [o.id, to]),
        `postgres -> ${to}`).toMatchObject({ ok: false, code: '42501' });
    }
    expect((await state(o.id)).status).toBe('pending');
    // Writing the same status, or other columns, is not a status change.
    expect((await asService(`UPDATE public.orders SET status = 'pending', notes = 'x' WHERE id = $1`, [o.id])).ok).toBe(true);
  });

  it('an unaccepted order is guarded too; a paid (confirmed) pay-on-delivery order and an ordinary order are not', async () => {
    const unaccepted = await order({ accepted: false });
    expect(await asService(`UPDATE public.orders SET status = 'cancelled' WHERE id = $1`, [unaccepted.id]))
      .toMatchObject({ ok: false, code: '42501' });
    const paid = await order({ status: 'confirmed' });
    expect((await asService(`UPDATE public.orders SET status = 'processing' WHERE id = $1`, [paid.id])).ok).toBe(true);
    const plain = await order({ pod: null });
    expect((await asService(`UPDATE public.orders SET status = 'confirmed' WHERE id = $1`, [plain.id])).ok).toBe(true);
  });

  it('the allow-mark can be neither written nor read by any app role', async () => {
    const o = await order();
    for (const role of ['service_role', 'authenticated', 'anon']) {
      expect((await as(role, `SELECT private.pod_allow_status_change_606($1)`, [o.id])).ok, role).toBe(false);
      expect((await as(role, `INSERT INTO private.pod_status_marks (txid, order_id) VALUES (txid_current(), $1)`, [o.id])).ok, role).toBe(false);
      expect((await as(role, `SELECT count(*) FROM private.pod_status_marks`)).ok, role).toBe(false);
    }
  });
});

describe('M606 PS4 item 1: cancel_stale_order_atomic as each timer calls it', () => {
  it('48 h cleanup (no marker, 49 h old): refused, nothing changes; an ordinary order is cancelled as today', async () => {
    const o = await order({ marker: null, ageHours: 49 });
    const p = await payment(o.id, 'pending');
    expect(await cancelStale(o.id)).toEqual({ cancelled: false, reason: 'pay_on_delivery' });
    expect(await state(o.id)).toMatchObject({ status: 'pending', stock: 8 });
    expect((await q(`SELECT status::text FROM public.payments WHERE id = $1`, [p]))[0].status).toBe('pending');
    const plain = await order({ pod: null, marker: null, ageHours: 49 });
    expect(await cancelStale(plain.id)).toMatchObject({ cancelled: true });
  });

  it('30-minute stock hold expired (instant and prepayment markers): refused, stock stays reserved', async () => {
    for (const marker of ['instant', 'prepayment'] as const) {
      const o = await order({ marker, ageHours: 72 });
      expect(await cancelStale(o.id)).toEqual({ cancelled: false, reason: 'pay_on_delivery' });
      expect(await state(o.id)).toMatchObject({ status: 'pending', stock: 8, markers: 1 });
    }
    const plain = await order({ pod: null, marker: 'instant' });
    expect(await cancelStale(plain.id)).toMatchObject({ cancelled: true, stock_restored: true });
    expect(await state(plain.id)).toMatchObject({ status: 'cancelled', stock: 10, markers: 0 });
  });

  it('expire-transfers (an expired pending transfer) and the ordering re-entry: refused for an accepted and an unaccepted order', async () => {
    for (const accepted of [true, false]) {
      const o = await order({ marker: 'bank_transfer', accepted });
      await q(`INSERT INTO public.pending_transfers (business_id, order_id, expected_amount, reference_code, customer_phone, status, expires_at)
        VALUES ($1, $2, 10000, 'T' || floor(random() * 1e9)::text, '2348000000000', 'pending', now() - interval '1 hour')`, [biz, o.id]);
      expect(await cancelStale(o.id)).toEqual({ cancelled: false, reason: 'pay_on_delivery' });
      expect((await q(`SELECT status FROM public.pending_transfers WHERE order_id = $1`, [o.id]))[0].status).toBe('pending');
      expect((await state(o.id)).status).toBe('pending');
    }
  });
});

describe('M606 PS4 item 1 / B r2 P1-3: cancel_order_immediate', () => {
  it('every reason the app sends today (navigation words, ordering, saved card) and NULL is refused', async () => {
    const o = await order();
    for (const reason of ['customer_cancel', 'legacy_no_marker_recreate', 'saved_card_cancelled', 'anything', null]) {
      expect(await cancelNow(o.id, reason), String(reason)).toEqual({ cancelled: false, reason: 'pay_on_delivery' });
    }
    expect(await state(o.id)).toMatchObject({ status: 'pending', stock: 8, markers: 1 });
  });

  it('[Cancel order] and the shop decline before pickup: cancelled, stock restored, pending payment voided', async () => {
    for (const reason of ['customer_pod_cancel', 'shop_pod_decline']) {
      const o = await order();
      const p = await payment(o.id, 'pending');
      expect(await cancelNow(o.id, reason)).toMatchObject({ cancelled: true, reason, stock_restored: true });
      expect(await state(o.id)).toMatchObject({ status: 'cancelled', stock: 10, markers: 0 });
      expect((await q(`SELECT status::text, gateway_status FROM public.payments WHERE id = $1`, [p]))[0])
        .toEqual({ status: 'failed', gateway_status: reason });
    }
  });

  it('the accept time-out cancels only an order the shop never accepted', async () => {
    const waiting = await order({ accepted: false });
    expect(await cancelNow(waiting.id, 'pod_accept_timeout')).toMatchObject({ cancelled: true });
    const accepted = await order({ accepted: true });
    expect(await cancelNow(accepted.id, 'pod_accept_timeout')).toEqual({ cancelled: false, reason: 'pay_on_delivery' });
    expect((await state(accepted.id)).status).toBe('pending');
  });

  it('after pickup nothing cancels it, not even [Cancel order] or the shop decline', async () => {
    const o = await order();
    await pickedUp(o.id);
    for (const reason of ['customer_pod_cancel', 'shop_pod_decline', 'customer_cancel']) {
      expect(await cancelNow(o.id, reason), reason).toEqual({ cancelled: false, reason: 'pay_on_delivery' });
    }
    expect(await state(o.id)).toMatchObject({ status: 'pending', stock: 8 });
  });

  it('an ordinary order is cancelled by the navigation reason exactly as today', async () => {
    const plain = await order({ pod: null });
    expect(await cancelNow(plain.id, 'customer_cancel')).toMatchObject({ cancelled: true, reason: 'customer_cancel', stock_restored: true });
  });
});

describe('M606 PS4: the payment authority', () => {
  it('early payment: a successful payment of this order confirms it through apply_order_stock_once', async () => {
    const o = await order();
    const p = await payment(o.id, 'success');
    expect(await svc(`SELECT public.apply_order_stock_once($1, $2, false) AS r`, [o.id, p]).then(r => r.r))
      .toMatchObject({ applied: true, order_confirmed: true });
    expect(await state(o.id)).toMatchObject({ status: 'confirmed', markers: 1 });
    expect((await q(`SELECT payment_id FROM public.orders WHERE id = $1`, [o.id]))[0].payment_id).toBe(p);
    // Paid: the generic status writes behave as for any paid order.
    expect((await asService(`UPDATE public.orders SET status = 'processing' WHERE id = $1`, [o.id])).ok).toBe(true);
  });

  it('never without one: a pending payment, another order\'s payment, or no payment leaves it pending', async () => {
    const o = await order();
    const pending = await payment(o.id, 'pending');
    expect((await svc(`SELECT public.apply_order_stock_once($1, $2, false) AS r`, [o.id, pending])).r)
      .toEqual({ applied: false, reason: 'payment_not_successful' });
    const other = await order();
    const othersPayment = await payment(other.id, 'success');
    expect((await svc(`SELECT public.apply_order_stock_once($1, $2, false) AS r`, [o.id, othersPayment])).r)
      .toEqual({ applied: false, reason: 'payment_order_mismatch' });
    // No payment: the non-committed-marker branch would confirm an ordinary order; the guard refuses it here.
    expect(await as('service_role', `SELECT public.apply_order_stock_once($1, NULL, false)`, [o.id], { role: 'service_role' }))
      .toMatchObject({ ok: false, code: '42501' });
    expect((await state(o.id)).status).toBe('pending');
    const plain = await order({ pod: null });
    expect((await svc(`SELECT public.apply_order_stock_once($1, NULL, false) AS r`, [plain.id])).r).toMatchObject({ order_confirmed: true });
  });
});

describe('M606 PS4 item 4: update_order_tracking', () => {
  it('refuses an unpaid pay-on-delivery order before touching it; an ordinary order is shipped as today', async () => {
    const o = await order();
    const before = (await q(`SELECT tracking_revision, tracking_number FROM public.orders WHERE id = $1`, [o.id]))[0];
    expect((await svc(`SELECT public.update_order_tracking($1, $2, $3, 'GIG', 'TRK1', true) AS r`, [o.id, biz, owner])).r)
      .toEqual({ success: false, error: 'payment_due_unpaid' });
    expect((await q(`SELECT tracking_revision, tracking_number FROM public.orders WHERE id = $1`, [o.id]))[0]).toEqual(before);
    expect((await q(`SELECT count(*)::int AS n FROM public.order_tracking_notifications WHERE order_id = $1`, [o.id]))[0].n).toBe(0);
    expect((await state(o.id)).status).toBe('pending');
    const plain = await order({ pod: null });
    expect((await svc(`SELECT public.update_order_tracking($1, $2, $3, 'GIG', 'TRK2', false) AS r`, [plain.id, biz, owner])).r)
      .toMatchObject({ success: true, no_op: false });
    expect((await state(plain.id)).status).toBe('shipped');
  });
});

describe('M606 catalog', () => {
  it('re-running the migration is a no-op and its self-check passes; the guards are in place', async () => {
    const fn = `SELECT p.oid::regprocedure::text AS f, md5(pg_get_functiondef(p.oid)) AS h, p.proacl::text AS acl FROM pg_proc p
      WHERE p.proname IN ('apply_order_stock_once','cancel_stale_order_atomic','cancel_order_immediate','update_order_tracking',
        'orders_pod_status_guard_606','orders_pod_fields_guard_606','pod_allow_status_change_606') ORDER BY 1`;
    const fullHead = await q(fn);
    expect(fullHead).toHaveLength(7);
    // M640 later restates the M606 payment authorities. Prove the historical
    // idempotence on its own predecessor, then restore today's exact catalog.
    expect((await q('SELECT NOT EXISTS(SELECT 1 FROM public.web_order_tenders) AS empty'))[0].empty).toBe(true);
    // M727 first: it rewrote cancel_order_immediate in place after M640 and builds on M723; it is reapplied last.
    await q(readFileSync('docs/ops/727-waaiio-pay-table-ordering-rollback.sql', 'utf8'));
    // M723 next: it rewrote cancel_stale_order_atomic in place after M640 (newest first), and is reapplied after M651.
    await q(readFileSync('docs/ops/723-waaiio-pay-table-bills-rollback.sql', 'utf8'));
    // M711's rollback next: M651's grants EXECUTE on an overload M711 drops (#1608@r6 S3.1c).
    await q(readFileSync('docs/ops/711-customer-fee-web-shop-card-rollback.sql', 'utf8'));
    await q(readFileSync('docs/ops/651-web-bank-provider-credential-fence-rollback.sql', 'utf8'));
    await q(readFileSync('docs/ops/650-web-bank-proof-maintenance-rollback.sql', 'utf8'));
    await q(readFileSync('docs/ops/647-web-bank-service-authority-rollback.sql', 'utf8'));
    await q(readFileSync('docs/ops/644-web-bank-proof-authority-rollback.sql', 'utf8'));
    await q(readFileSync('docs/ops/640-web-bank-tender-authority-rollback.sql', 'utf8'));
    const before = await q(fn);
    expect(before).toHaveLength(7);
    await q(M606);
    expect(await q(fn)).toEqual(before);
    await q(readFileSync('supabase/migrations/640_web_bank_tender_authority.sql', 'utf8'));
    await q(readFileSync('supabase/migrations/644_web_bank_proof_authority.sql', 'utf8'));
    await q(readFileSync('supabase/migrations/647_web_bank_service_authority.sql', 'utf8'));
    await q(readFileSync('supabase/migrations/650_web_bank_proof_maintenance.sql', 'utf8'));
    await q(readFileSync('supabase/migrations/651_web_bank_provider_credential_fence.sql', 'utf8'));
    await q(readFileSync('supabase/migrations/723_waaiio_pay_table_bills.sql', 'utf8'));
    await q(readFileSync('supabase/migrations/727_waaiio_pay_table_ordering.sql', 'utf8'));
    expect(await q(fn)).toEqual(fullHead);
    expect((await q(`SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.orders'::regclass AND tgname LIKE '%606' ORDER BY 1`)).map(r => r.tgname))
      .toEqual(['orders_pod_fields_guard_606', 'orders_pod_status_guard_606']);
  });
});
