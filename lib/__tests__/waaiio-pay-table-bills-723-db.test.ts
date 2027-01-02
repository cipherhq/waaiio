/**
 * M723 — Waaiio Pay slice 1 (#1757, inert schema), on real PostgreSQL after the full replay.
 *
 * Proves:
 * - the three tables: RLS on, exact grants (SELECT to authenticated and service_role only), the owner reads
 *   their own rows, another owner and anon read nothing, and no browser role can write;
 * - the constraints: token length, one live code and one open bill per table, a table and a bill bound to
 *   their business, held/paid payment rules, paid never above total, closed_at only when not open;
 * - orders: a bill must belong to the order's business, a table order is never pay-on-delivery, and the
 *   fields guard (browser roles can't set table fields; nobody moves an order to another bill; an
 *   accepted table order stays accepted);
 * - cancel_stale_order_atomic skips a bill-linked order (reason table_bill, not cancelled) and still
 *   cancels an ordinary stale pending order;
 * - capture_merchant_notification queues no "sale" alert for a bill-linked order and still does for an
 *   ordinary one;
 * - the rollback refuses while table-bill state exists, then runs twice and restores both function bodies
 *   exactly; re-applying M723 restores the head catalog. M727 (slice 2a), when present, is rolled back
 *   before it and reapplied after it.
 *
 * Run: TEST_DATABASE_URL=postgresql://postgres@localhost:5432/m723_test npx vitest run lib/__tests__/waaiio-pay-table-bills-723-db.test.ts
 */
import { randomBytes, randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool, q, as, user, shop, order } from './fixtures/late-payment-world';

const ROOT = join(__dirname, '..', '..');
const M723 = readFileSync(join(ROOT, 'supabase/migrations/723_waaiio_pay_table_bills.sql'), 'utf8');
const ROLLBACK = readFileSync(join(ROOT, 'docs/ops/723-waaiio-pay-table-bills-rollback.sql'), 'utf8');
// M727 (slice 2a) builds on these tables and columns: it is rolled back before M723 and reapplied after it.
const M727 = readFileSync(join(ROOT, 'supabase/migrations/727_waaiio_pay_table_ordering.sql'), 'utf8');
const M727_ROLLBACK = readFileSync(join(ROOT, 'docs/ops/727-waaiio-pay-table-ordering-rollback.sql'), 'utf8');
const TABLES = ['table_codes', 'table_bills', 'table_bill_payments'];
// The bodies M723 was written against: M640's cancel_stale_order_atomic and M721's capture_merchant_notification.
const PRE_M723 = {
  cancel: '55263f3735a05e10e511aaf44f1d280a05aef1c376cf88f444dbd20aae324320',
  capture: '4462beb8111955a1e6b322f69ee0508932eb44237123d2825f673a02fd7ee9c1',
};

const token = () => randomBytes(16).toString('base64url'); // 128 bits, 22 characters
const claims = (sub: string) => ({ sub, role: 'authenticated' });
async function table(biz: string): Promise<string> {
  return (await q(`INSERT INTO public.seating_resources (business_id, name) VALUES ($1, 'T1') RETURNING id`, [biz]))[0].id as string;
}
async function bill(biz: string, seat: string): Promise<string> {
  return (await q(`INSERT INTO public.table_bills (business_id, seating_resource_id) VALUES ($1, $2) RETURNING id`, [biz, seat]))[0].id as string;
}
/** A pending order on a bill, written as the server (table_bill_id is set at insert). */
async function billOrder(biz: string, owner: string, billId: string, status = 'pending'): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO public.orders (id, business_id, user_id, status, reference_code, table_bill_id, table_orderer_first_name)
    VALUES ($1::uuid, $2, $3, $4::order_status, $5, $6, 'Ada')`, [id, biz, owner, status, 'T' + id.replace(/-/g, '').slice(0, 9), billId]);
  return id;
}
const fnSha = async (sig: string) =>
  (await q(`SELECT encode(sha256(convert_to(prosrc, 'UTF8')), 'hex') AS h FROM pg_proc WHERE oid = $1::regprocedure`, [sig]))[0].h as string;

let owner = '';
let other = '';
let biz = '';
let otherBiz = '';
beforeAll(async () => {
  // The CI database does not replay Supabase's default privileges; mirror what the browser roles hold on
  // orders, so a refusal below comes from M723's guard, not from a missing grant.
  await q(`GRANT SELECT, INSERT, UPDATE ON public.orders TO authenticated, anon`);
  owner = await user();
  other = await user();
  biz = await shop(owner);
  otherBiz = await shop(other);
});
afterAll(async () => { await pool.end(); });

describe('M723 Waaiio Pay table bills (real PostgreSQL)', () => {
  it('has RLS on every new table and grants SELECT only, to authenticated and service_role', async () => {
    for (const t of TABLES) {
      const [c] = await q(`SELECT relrowsecurity AS on FROM pg_class WHERE oid = ('public.' || $1)::regclass`, [t]);
      expect(c.on).toBe(true);
      for (const [role, priv, want] of [
        ['anon', 'SELECT', false], ['anon', 'INSERT', false], ['authenticated', 'SELECT', true],
        ['authenticated', 'INSERT', false], ['authenticated', 'UPDATE', false], ['authenticated', 'DELETE', false],
        ['service_role', 'SELECT', true], ['service_role', 'INSERT', false], ['service_role', 'UPDATE', false],
      ] as const) {
        const [r] = await q(`SELECT has_table_privilege($1, ('public.' || $2)::regclass, $3) AS ok`, [role, t, priv]);
        expect(`${t} ${role} ${priv} ${r.ok}`).toBe(`${t} ${role} ${priv} ${want}`);
      }
    }
  });

  it('lets the owner read their own rows; another owner and anon read nothing; browser roles cannot write', async () => {
    const seat = await table(biz);
    const b = await bill(biz, seat);
    await q(`INSERT INTO public.table_codes (business_id, seating_resource_id, token) VALUES ($1, $2, $3)`, [biz, seat, token()]);
    await q(`INSERT INTO public.table_bill_payments (bill_id, business_id, mode, share_amount, hold_expires_at)
      VALUES ($1, $2, 'whole_bill', 10, now() + interval '10 minutes')`, [b, biz]);
    for (const t of TABLES) {
      const mine = await as('authenticated', `SELECT count(*)::int AS n FROM public.${t} WHERE business_id = $1`, [biz], claims(owner));
      expect(mine).toMatchObject({ ok: true, rows: [{ n: 1 }] });
      const theirs = await as('authenticated', `SELECT count(*)::int AS n FROM public.${t} WHERE business_id = $1`, [biz], claims(other));
      expect(theirs).toMatchObject({ ok: true, rows: [{ n: 0 }] });
      expect(await as('anon', `SELECT 1 FROM public.${t}`)).toMatchObject({ ok: false, code: '42501' });
      expect(await as('authenticated', `DELETE FROM public.${t} WHERE business_id = $1`, [biz], claims(owner)))
        .toMatchObject({ ok: false, code: '42501' });
    }
    expect(await as('authenticated', `INSERT INTO public.table_bills (business_id, seating_resource_id) VALUES ($1, $2)`, [biz, seat], claims(owner)))
      .toMatchObject({ ok: false, code: '42501' });
  });

  it('enforces the table code rules: 128-bit token, one live code per table, the table of the same business', async () => {
    const seat = await table(biz);
    await expect(q(`INSERT INTO public.table_codes (business_id, seating_resource_id, token) VALUES ($1, $2, 'short')`, [biz, seat]))
      .rejects.toMatchObject({ code: '23514' });
    const first = (await q(`INSERT INTO public.table_codes (business_id, seating_resource_id, token) VALUES ($1, $2, $3) RETURNING id`, [biz, seat, token()]))[0].id;
    await expect(q(`INSERT INTO public.table_codes (business_id, seating_resource_id, token) VALUES ($1, $2, $3)`, [biz, seat, token()]))
      .rejects.toMatchObject({ code: '23505' });
    // Replace code: the old row is switched off, then a new live one is allowed.
    await q(`UPDATE public.table_codes SET is_active = false, replaced_at = now() WHERE id = $1`, [first]);
    await q(`INSERT INTO public.table_codes (business_id, seating_resource_id, token) VALUES ($1, $2, $3)`, [biz, seat, token()]);
    await expect(q(`UPDATE public.table_codes SET replaced_at = NULL WHERE id = $1`, [first])).rejects.toMatchObject({ code: '23514' });
    // Another business can't put a code on this shop's table (a fresh table, so only the business binding is tested).
    await expect(q(`INSERT INTO public.table_codes (business_id, seating_resource_id, token) VALUES ($1, $2, $3)`, [otherBiz, await table(biz), token()]))
      .rejects.toMatchObject({ code: '23503' });
  });

  it('enforces the bill rules: one open bill per table, same business, paid never above total, closed_at only when closed', async () => {
    const seat = await table(biz);
    const b = await bill(biz, seat);
    await expect(bill(biz, seat)).rejects.toMatchObject({ code: '23505' });
    await expect(q(`INSERT INTO public.table_bills (business_id, seating_resource_id) VALUES ($1, $2)`, [otherBiz, await table(biz)]))
      .rejects.toMatchObject({ code: '23503' });
    await expect(q(`UPDATE public.table_bills SET total_amount = 10, paid_amount = 10.01 WHERE id = $1`, [b])).rejects.toMatchObject({ code: '23514' });
    await expect(q(`UPDATE public.table_bills SET status = 'paid' WHERE id = $1`, [b])).rejects.toMatchObject({ code: '23514' });
    await expect(q(`UPDATE public.table_bills SET closed_at = now() WHERE id = $1`, [b])).rejects.toMatchObject({ code: '23514' });
    await expect(q(`UPDATE public.table_bills SET status = 'gone', closed_at = now() WHERE id = $1`, [b])).rejects.toMatchObject({ code: '23514' });
    await q(`UPDATE public.table_bills SET total_amount = 10, paid_amount = 10, status = 'paid', closed_at = now() WHERE id = $1`, [b]);
    await bill(biz, seat); // the next scan opens a new bill once the old one is closed
    const [m] = await q(`SELECT format_type(atttypid, atttypmod) AS t FROM pg_attribute WHERE attrelid = 'public.table_bills'::regclass AND attname = 'total_amount'`);
    expect(m.t).toBe('numeric(20,2)');
  });

  it('enforces the bill payment rules: a hold expires, a paid row has its payment, one row per payment, same business', async () => {
    const seat = await table(biz);
    const b = await bill(biz, seat);
    const insert = (cols: string, vals: unknown[]) => q(`INSERT INTO public.table_bill_payments (bill_id, business_id, mode, ${cols})
      VALUES ($1, $2, 'equal_split', ${vals.map((_, i) => `$${i + 3}`).join(', ')})`, [b, biz, ...vals]);
    await expect(insert('share_amount, status', [5, 'held'])).rejects.toMatchObject({ code: '23514' }); // a hold needs its expiry
    await expect(insert('share_amount, status', [5, 'paid'])).rejects.toMatchObject({ code: '23514' }); // paid needs payment and paid_at
    await expect(insert('share_amount, hold_expires_at', [0, new Date()])).rejects.toMatchObject({ code: '23514' });
    await expect(q(`INSERT INTO public.table_bill_payments (bill_id, business_id, mode, share_amount, hold_expires_at)
      VALUES ($1, $2, 'equal_split', 5, now())`, [b, otherBiz])).rejects.toMatchObject({ code: '23503' });
    const pay = (await q(`INSERT INTO public.payments (business_id, amount, currency, gateway, gateway_reference, status)
      VALUES ($1, 5, 'NGN', 'paystack', 'm723-' || gen_random_uuid(), 'success') RETURNING id`, [biz]))[0].id;
    await q(`INSERT INTO public.table_bill_payments (bill_id, business_id, payment_id, mode, share_amount, status, paid_at)
      VALUES ($1, $2, $3, 'whole_bill', 5, 'paid', now())`, [b, biz, pay]);
    await expect(q(`INSERT INTO public.table_bill_payments (bill_id, business_id, payment_id, mode, share_amount, status, paid_at)
      VALUES ($1, $2, $3, 'whole_bill', 5, 'paid', now())`, [b, biz, pay])).rejects.toMatchObject({ code: '23505' });
  });

  it('binds an order to a bill of its own business, never as pay-on-delivery', async () => {
    const seat = await table(biz);
    const b = await bill(biz, seat);
    const ordinary = await order(biz, owner, 'pending');
    expect((await q(`SELECT table_bill_id, table_orderer_first_name, table_accepted_at FROM public.orders WHERE id = $1`, [ordinary]))[0])
      .toEqual({ table_bill_id: null, table_orderer_first_name: null, table_accepted_at: null });
    await billOrder(biz, owner, b);
    await expect(billOrder(otherBiz, other, b)).rejects.toMatchObject({ code: '23503' });
    const id = randomUUID();
    await expect(q(`INSERT INTO public.orders (id, business_id, user_id, status, reference_code, table_bill_id, payment_due)
      VALUES ($1::uuid, $2, $3, 'pending', $4, $5, 'on_delivery')`, [id, biz, owner, 'T' + id.slice(0, 8), b]))
      .rejects.toMatchObject({ code: '23514' });
  });

  it('guards the table fields: browser roles cannot set them, nobody moves an order to another bill, an accept is final', async () => {
    const seat = await table(biz);
    const b = await bill(biz, seat);
    const id = randomUUID();
    const browser = await as('authenticated', `INSERT INTO public.orders (id, business_id, user_id, status, reference_code, table_bill_id)
      VALUES ($1::uuid, $2, $3, 'pending', $4, $5)`, [id, biz, owner, 'B' + id.slice(0, 8), b], claims(owner));
    expect(browser).toMatchObject({ ok: false, code: '42501', message: 'Table order fields are set by Waaiio only' });

    const o = await billOrder(biz, owner, b);
    const b2 = await bill(biz, await table(biz));
    await expect(q(`UPDATE public.orders SET table_bill_id = $2 WHERE id = $1`, [o, b2]))
      .rejects.toMatchObject({ code: '42501', message: 'A table order stays on the bill it was sent to' });
    await expect(q(`UPDATE public.orders SET table_bill_id = NULL WHERE id = $1`, [o])).rejects.toMatchObject({ code: '42501' });
    const ordinary = await order(biz, owner, 'pending');
    await expect(q(`UPDATE public.orders SET table_bill_id = $2 WHERE id = $1`, [ordinary, b])).rejects.toMatchObject({ code: '42501' });

    const accept = await as('authenticated', `UPDATE public.orders SET table_accepted_at = now(), table_accepted_by = $2 WHERE id = $1`,
      [o, owner], claims(owner));
    expect(accept).toMatchObject({ ok: false, code: '42501' });
    await q(`UPDATE public.orders SET table_accepted_at = now(), table_accepted_by = $2 WHERE id = $1`, [o, owner]);
    await expect(q(`UPDATE public.orders SET table_accepted_at = now() + interval '1 minute' WHERE id = $1`, [o]))
      .rejects.toMatchObject({ code: '42501', message: 'An accepted table order stays accepted' });
    await expect(q(`UPDATE public.orders SET table_accepted_by = NULL, table_accepted_at = NULL WHERE id = $1`, [o]))
      .rejects.toMatchObject({ code: '42501' });
  });

  it('stale cleanup never cancels a bill-linked order, and still cancels an ordinary stale pending order', async () => {
    const b = await bill(biz, await table(biz));
    const onBill = await billOrder(biz, owner, b);
    const ordinary = await order(biz, owner, 'pending');
    await q(`UPDATE public.orders SET created_at = now() - interval '3 days' WHERE id = ANY($1::uuid[])`, [[onBill, ordinary]]);
    expect((await q(`SELECT public.cancel_stale_order_atomic($1) AS r`, [onBill]))[0].r).toEqual({ cancelled: false, reason: 'table_bill' });
    expect((await q(`SELECT status::text AS s FROM public.orders WHERE id = $1`, [onBill]))[0].s).toBe('pending');
    expect((await q(`SELECT public.cancel_stale_order_atomic($1) AS r`, [ordinary]))[0].r).toMatchObject({ cancelled: true });
    expect((await q(`SELECT status::text AS s FROM public.orders WHERE id = $1`, [ordinary]))[0].s).toBe('cancelled');
  });

  it('queues no "sale" alert for a bill-linked order, and still does for an ordinary order', async () => {
    const s = await shop(owner);
    await q(`INSERT INTO public.merchant_notification_recipients (business_id, label, channel, address, events, verified_at, consent_version)
      VALUES ($1::uuid, 'Books', 'email', 'books-723-' || $1::text || '@example.com', ARRAY['sale']::text[], clock_timestamp(), 'merchant-alerts-v1')`, [s]);
    const b = await bill(s, await table(s));
    const onBill = await billOrder(s, owner, b);
    const ordinary = await order(s, owner, 'pending');
    // M727's status guard lets a table order leave "pending" only with its bill's mark, taken in the same
    // transaction (later slices' bill functions do this); on a database without M727 the mark is skipped.
    await q(`DO $t$ BEGIN
      IF to_regprocedure('private.table_allow_status_change_727(uuid)') IS NOT NULL THEN
        PERFORM private.table_allow_status_change_727('${onBill}'::uuid);
      END IF;
      UPDATE public.orders SET status = 'confirmed' WHERE id IN ('${onBill}'::uuid, '${ordinary}'::uuid);
    END $t$`);
    const alerts = async (id: string) => (await q(`SELECT count(*)::int AS n FROM public.merchant_notification_deliveries
      WHERE source_table = 'orders' AND source_id = $1 AND event = 'sale'`, [id]))[0].n;
    expect(await alerts(onBill)).toBe(0);
    expect(await alerts(ordinary)).toBe(1);
  });

  it('keeps every attribute of the two rewritten functions; the guard is SECURITY INVOKER with an empty search_path', async () => {
    const attrs = (sig: string) => q(`SELECT prosecdef, proconfig, has_function_privilege('anon', oid, 'EXECUTE') AS anon,
      has_function_privilege('authenticated', oid, 'EXECUTE') AS auth, has_function_privilege('service_role', oid, 'EXECUTE') AS svc
      FROM pg_proc WHERE oid = $1::regprocedure`, [sig]);
    expect((await attrs('public.cancel_stale_order_atomic(uuid)'))[0])
      .toEqual({ prosecdef: true, proconfig: ['search_path=public'], anon: false, auth: false, svc: true });
    expect((await attrs('public.capture_merchant_notification()'))[0])
      .toEqual({ prosecdef: true, proconfig: ['search_path=public, extensions'], anon: false, auth: false, svc: false });
    expect((await attrs('private.orders_table_fields_guard_723()'))[0])
      .toEqual({ prosecdef: false, proconfig: ['search_path=""'], anon: false, auth: false, svc: false });
  });

  it('the rollback refuses while table-bill state exists, then runs twice and restores both bodies; re-applying M723 restores the head (run last)', async () => {
    const head = { cancel: await fnSha('public.cancel_stale_order_atomic(uuid)'), capture: await fnSha('public.capture_merchant_notification()') };
    await expect(q(ROLLBACK)).rejects.toThrow(/M723 rollback refused/);
    await q(`ALTER TABLE public.orders DISABLE TRIGGER orders_table_fields_guard_723;
      UPDATE public.orders SET table_bill_id = NULL, table_orderer_first_name = NULL, table_accepted_at = NULL, table_accepted_by = NULL
        WHERE table_bill_id IS NOT NULL;
      ALTER TABLE public.orders ENABLE TRIGGER orders_table_fields_guard_723;
      DELETE FROM public.table_bill_payments; DELETE FROM public.table_codes; DELETE FROM public.table_bills;`);
    const hasM727 = (await q(`SELECT to_regprocedure('private.table_order_place_727(text,uuid,uuid,jsonb)') IS NOT NULL AS p`))[0].p as boolean;
    if (hasM727) await q(M727_ROLLBACK);
    await q(ROLLBACK);
    await q(ROLLBACK);
    expect({ cancel: await fnSha('public.cancel_stale_order_atomic(uuid)'), capture: await fnSha('public.capture_merchant_notification()') })
      .toEqual(PRE_M723);
    expect((await q(`SELECT to_regclass('public.table_bills')::text AS t, to_regclass('public.seating_resources_id_business_723')::text AS i`))[0])
      .toEqual({ t: null, i: null });
    expect((await q(`SELECT count(*)::int AS n FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'orders' AND column_name LIKE 'table\\_%'`))[0].n).toBe(0);
    await q(M723);
    await q(M723);
    if (hasM727) await q(M727);
    expect({ cancel: await fnSha('public.cancel_stale_order_atomic(uuid)'), capture: await fnSha('public.capture_merchant_notification()') }).toEqual(head);
  });
});
