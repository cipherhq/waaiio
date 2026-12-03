/**
 * Shared fixture for the M576 late payment tests (real PostgreSQL, every
 * migration applied). Each call makes its own shop, order and payments with
 * fresh ids, so tests never see each other's rows.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const url = process.env.TEST_DATABASE_URL || '';
if (!url) throw new Error('TEST_DATABASE_URL is required for the M576 late payment tests');

pg.types.setTypeParser(1700, Number);
export const pool = new pg.Pool({ connectionString: url, max: 10 });
export const q = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows;

export type Outcome = { ok: true; rows: Record<string, unknown>[] } | { ok: false; code?: string; message: string };
export const settle = (p: Promise<pg.QueryResult>): Promise<Outcome> =>
  p.then(r => ({ ok: true as const, rows: r.rows }), (e: { code?: string; message: string }) => ({ ok: false as const, code: e.code, message: e.message }));

/** Run `sql` in its own transaction as `role` ('owner' = the connection's own role). */
export async function as(role: string, sql: string, values: unknown[] = [], claims?: Record<string, unknown>): Promise<Outcome> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    if (claims) await c.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claims)]);
    if (role !== 'owner') await c.query(`SET LOCAL ROLE ${role}`);
    const out = await settle(c.query(sql, values));
    await c.query(out.ok ? 'COMMIT' : 'ROLLBACK');
    return out;
  } finally { c.release(); }
}

/** A user with a profile (shop owner). */
export async function user(): Promise<string> {
  const id = randomUUID();
  await q(`ALTER TABLE auth.users DISABLE TRIGGER ALL;
    INSERT INTO auth.users (id, raw_app_meta_data) VALUES ('${id}', '{}'::jsonb);
    ALTER TABLE auth.users ENABLE TRIGGER ALL;
    INSERT INTO public.profiles (id, first_name, last_name, email) VALUES ('${id}', 'M576', 'Owner', 'm576-${id}@test.local');`);
  return id;
}

export async function shop(owner: string): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO public.businesses (id, name, slug, owner_id, address, city, neighborhood, phone, status, country_code)
    VALUES ($1::uuid, 'M576 shop', 'm576-' || $1::text, $2, '1 Test', 'Lagos', 'VI', '+0000', 'active', 'NG')`, [id, owner]);
  return id;
}

export async function order(biz: string, owner: string, status: string, o: { balance?: number } = {}): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO public.orders (id, business_id, user_id, status, reference_code, balance_amount)
    VALUES ($1::uuid, $2, $3, $4::order_status, $5, $6)`,
  [id, biz, owner, status, 'L' + id.replace(/-/g, '').slice(0, 9), o.balance ?? 0]);
  return id;
}

export async function payment(biz: string, o: { status: string; orderId?: string | null; metaOrderId?: string | null;
  gateway?: string; amount?: number }): Promise<string> {
  const id = randomUUID();
  const meta = o.metaOrderId ? { order_id: o.metaOrderId } : {};
  await q(`INSERT INTO public.payments (id, business_id, amount, currency, gateway, gateway_reference, status, order_id, metadata)
    VALUES ($1::uuid, $2, $3, 'NGN', $4, 'm576-' || $1::text, $5::payment_status, $6, $7::jsonb)`,
  [id, biz, o.amount ?? 10000, o.gateway ?? 'paystack', o.status, o.orderId ?? null, JSON.stringify(meta)]);
  return id;
}

export async function marker(orderId: string, paymentId: string, cls: string): Promise<void> {
  await q(`INSERT INTO public.order_stock_applications (order_id, payment_id, item_count, reservation_class) VALUES ($1, $2, 1, $3)`,
    [orderId, paymentId, cls]);
}

export const STAGE1 = `SELECT public.svc_record_order_payment_stage1($1::uuid, 'success', $2, '{}'::jsonb, 'txn_1', 250, NULL, 'webhook') AS r`;

/** The Stage 1 function as the app calls it (service_role through the wrapper). */
export async function stage1(paymentId: string, custody = 'waaiio_held'): Promise<Record<string, unknown>> {
  const out = await as('service_role', STAGE1, [paymentId, custody]);
  if (!out.ok) throw new Error(`stage1 failed: ${out.code} ${out.message}`);
  return out.rows[0].r as Record<string, unknown>;
}

export const paymentStatus = async (id: string) =>
  (await q(`SELECT status::text AS status, gateway_status FROM public.payments WHERE id = $1`, [id]))[0] as { status: string; gateway_status: string | null };
export const record = async (paymentId: string) =>
  (await q(`SELECT * FROM public.late_payments WHERE payment_id = $1`, [paymentId]))[0] as Record<string, unknown> | undefined;
