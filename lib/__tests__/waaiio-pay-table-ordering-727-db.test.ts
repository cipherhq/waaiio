/**
 * M727 — Waaiio Pay slice 2a (#1757): table codes, table ordering and accept, on real PostgreSQL after the
 * full replay.
 *
 * Proves:
 * - table codes: issue once, the same code on a repeat, replace stops the old code at once and the open
 *   bill stays; another shop's table and a short token are refused;
 * - placing a table order: the first order opens the bill, a second guest joins it; the order is pending,
 *   web, on the bill with the verified first name, not pay-on-delivery, not accepted; stock is taken once
 *   at send with a 'table' marker that never expires; the bill total grows; the token is used up;
 * - CTO Q2 A (c): a repeat and two concurrent sends with the same token make one order and take stock once;
 * - refusals: replaced code, switched-off table, unverified, expired, another shop's or already used token,
 *   out of stock (nothing changes);
 * - every existing path is refused for a table order: a status change, cancel_order_immediate ('table_bill',
 *   stock kept), stale cleanup, apply_order_stock_once (rolled back), a bank transfer reservation and a
 *   payment start (svc_dva_admit_order_payment_dispatch 'blocked'); an ordinary order is unchanged;
 * - accept: once, on a pending table order of the same shop;
 * - the first name can be cleared on a finished table order by the server only (customer delete);
 * - the rewritten functions keep their attributes; the writers are service_role only;
 * - the rollback refuses while table-order state exists, then runs twice, restores the three bodies and the
 *   marker CHECK exactly; re-applying M727 restores the head.
 *
 * Run: TEST_DATABASE_URL=postgresql://postgres@localhost:5432/m727_test npx vitest run lib/__tests__/waaiio-pay-table-ordering-727-db.test.ts
 */
import { randomBytes, randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pool, q, as, user } from './fixtures/late-payment-world';

const ROOT = join(__dirname, '..', '..');
const M727 = readFileSync(join(ROOT, 'supabase/migrations/727_waaiio_pay_table_ordering.sql'), 'utf8');
const ROLLBACK = readFileSync(join(ROOT, 'docs/ops/727-waaiio-pay-table-ordering-rollback.sql'), 'utf8');
// The bodies M727 was written against: M640, M671 and M723.
const PRE_M727 = {
  cancel: 'e59d0e14e087d753780954a2bc27436772b17ab32c960b7f3c24fd339b3fd5f5',
  admit: 'bd31a84f005fc0e8dbc9f17da06f49d1b67725488026b04cbdc1150596819eb8',
  guard: '67a9a2ff17d0d34ac61326f6acc1edfa926a3b1762bc2db2aaa62dd2c7a0ccf5',
};
const SIG = {
  cancel: 'public.cancel_order_immediate(uuid,text)',
  admit: 'public.svc_dva_admit_order_payment_dispatch(uuid,uuid,uuid)',
  guard: 'private.orders_table_fields_guard_723()',
};
const fnSha = async (sig: string) =>
  (await q(`SELECT encode(sha256(convert_to(prosrc, 'UTF8')), 'hex') AS h FROM pg_proc WHERE oid = $1::regprocedure`, [sig]))[0].h as string;
const shas = async () => ({ cancel: await fnSha(SIG.cancel), admit: await fnSha(SIG.admit), guard: await fnSha(SIG.guard) });
const classCheck = async () => (await q(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint
  WHERE conrelid = 'public.order_stock_applications'::regclass AND conname = 'order_stock_applications_reservation_class_check'`))[0].d as string;

const newToken = () => randomBytes(18).toString('base64url'); // 144 bits, 24 characters
type Shop = { biz: string; owner: string; product: string; seat: string; code: string };

async function shop(stock = 10): Promise<Shop> {
  const owner = await user();
  const biz = randomUUID();
  const product = randomUUID();
  await q(`INSERT INTO public.businesses (id, name, slug, owner_id, address, city, neighborhood, phone, status, country_code, category)
    VALUES ($1::uuid, 'M727 shop', 'm727-' || $1::text, $2, '1 Test', 'Lagos', 'VI', '+0000', 'active', 'NG', 'restaurant')`, [biz, owner]);
  await q(`INSERT INTO public.products (id, business_id, name, price, is_active, track_inventory, stock_quantity)
    VALUES ($1, $2, 'Jollof', 100, true, true, $3)`, [product, biz, stock]);
  const seat = (await q(`INSERT INTO public.seating_resources (business_id, name) VALUES ($1, 'Table 5') RETURNING id`, [biz]))[0].id as string;
  const code = newToken();
  const r = await issue(biz, seat, code, owner, false);
  expect(r).toEqual({ token: code, created: true, replaced: false });
  return { biz, owner, product, seat, code };
}
function issue(biz: string, seat: string, token: string, by: string, replace: boolean) {
  return q(`SELECT public.svc_table_code_issue_727($1, $2, $3, $4, $5) AS r`, [biz, seat, token, by, replace]).then(x => x[0].r);
}
async function checkoutToken(biz: string, o: { first?: string; verified?: boolean; expired?: boolean; phone?: string } = {}) {
  const phone = o.phone ?? '+234801' + String(Math.floor(Math.random() * 1_000_000)).padStart(6, '0');
  return (await q(`INSERT INTO public.web_checkout_tokens (business_id, phone_e164, phone_verified, name_first, name_last,
      code_hash, expires_at) VALUES ($1, $2, $3, $4, '', 'phone-hash', now() + $5::interval) RETURNING id`,
  [biz, phone, o.verified ?? true, o.first ?? 'Ada', o.expired ? '-1 minute' : '10 minutes']))[0].id as string;
}
const body = (s: Shop, qty = 2) => ({ total_amount: qty * 100, items: [{ product_id: s.product, quantity: qty, unit_price: 100 }] });
function place(code: string, tokenId: string, userId: string, payload: unknown) {
  return q(`SELECT public.svc_table_order_place_727($1, $2, $3, $4) AS r`, [code, tokenId, userId, JSON.stringify(payload)]).then(x => x[0].r);
}
const stock = async (s: Shop) => (await q(`SELECT stock_quantity AS n FROM public.products WHERE id = $1`, [s.product]))[0].n as number;
const openBill = async (s: Shop) => (await q(`SELECT id, total_amount, paid_amount FROM public.table_bills
  WHERE seating_resource_id = $1 AND status = 'open'`, [s.seat]))[0];

beforeAll(async () => {
  // The CI database does not replay Supabase's default privileges; mirror what the browser roles hold on
  // orders, so a refusal below comes from M723/M727's guards, not from a missing grant.
  await q(`GRANT SELECT, INSERT, UPDATE ON public.orders TO authenticated, anon`);
});
afterAll(async () => { await pool.end(); });

describe('M727 Waaiio Pay table ordering (real PostgreSQL)', () => {
  it('issues a table code once, replaces it at once keeping the open bill, and refuses another shop or a short token', async () => {
    const s = await shop();
    expect(await issue(s.biz, s.seat, newToken(), s.owner, false)).toEqual({ token: s.code, created: false });
    const placed = await place(s.code, await checkoutToken(s.biz), s.owner, body(s, 1));
    const next = newToken();
    expect(await issue(s.biz, s.seat, next, s.owner, true)).toEqual({ token: next, created: true, replaced: true });
    const codes = await q(`SELECT token, is_active, replaced_at IS NOT NULL AS replaced FROM public.table_codes
      WHERE seating_resource_id = $1 ORDER BY created_at`, [s.seat]);
    expect(codes).toEqual([{ token: s.code, is_active: false, replaced: true }, { token: next, is_active: true, replaced: false }]);
    expect((await openBill(s)).id).toBe(placed.bill_id);
    expect(await place(s.code, await checkoutToken(s.biz), s.owner, body(s, 1))).toEqual({ error: 'code_inactive' });
    const other = await shop();
    expect(await issue(other.biz, s.seat, newToken(), other.owner, true)).toEqual({ error: 'not_found' });
    expect(await issue(s.biz, s.seat, 'short', s.owner, true)).toEqual({ error: 'invalid' });
  });

  it('places a table order: opens the bill, takes stock once with a table marker, links the verified first name, uses the token', async () => {
    const s = await shop();
    const tok = await checkoutToken(s.biz, { first: 'Ada' });
    const r = await place(s.code, tok, s.owner, body(s, 2));
    expect(r).toMatchObject({ created: true, bill_id: expect.any(String), order_id: expect.any(String) });
    const [o] = await q(`SELECT status::text AS status, channel, table_bill_id, table_orderer_first_name AS name, payment_due,
        shop_accepted_at, table_accepted_at, total_amount, delivery_address FROM public.orders WHERE id = $1`, [r.order_id]);
    expect(o).toEqual({ status: 'pending', channel: 'web', table_bill_id: r.bill_id, name: 'Ada', payment_due: null,
      shop_accepted_at: null, table_accepted_at: null, total_amount: 200, delivery_address: null });
    expect(await stock(s)).toBe(8);
    expect((await q(`SELECT reservation_class AS c, expires_at, payment_id FROM public.order_stock_applications WHERE order_id = $1`,
      [r.order_id]))[0]).toEqual({ c: 'table', expires_at: null, payment_id: null });
    expect(await openBill(s)).toEqual({ id: r.bill_id, total_amount: 200, paid_amount: 0 });
    expect((await q(`SELECT used_at IS NOT NULL AS used, order_id FROM public.web_checkout_tokens WHERE id = $1`, [tok]))[0])
      .toEqual({ used: true, order_id: r.order_id });
    expect((await q(`SELECT count(*)::int AS n FROM private.table_order_intents_727`))[0].n).toBe(0);
  });

  it('a second guest joins the same open bill, and the total adds up', async () => {
    const s = await shop();
    const a = await place(s.code, await checkoutToken(s.biz, { first: 'Ada' }), s.owner, body(s, 1));
    const b = await place(s.code, await checkoutToken(s.biz, { first: 'Bola' }), s.owner, body(s, 3));
    expect(b.bill_id).toBe(a.bill_id);
    expect(await openBill(s)).toEqual({ id: a.bill_id, total_amount: 400, paid_amount: 0 });
    expect(await stock(s)).toBe(6);
  });

  it('a repeat with the same token returns the same order and takes no more stock', async () => {
    const s = await shop();
    const tok = await checkoutToken(s.biz);
    const first = await place(s.code, tok, s.owner, body(s, 2));
    const again = await place(s.code, tok, s.owner, body(s, 2));
    expect(again).toEqual({ replay: true, order_id: first.order_id, reference_code: first.reference_code, bill_id: first.bill_id });
    expect(await stock(s)).toBe(8);
    expect((await openBill(s)).total_amount).toBe(200);
  });

  it('CTO Q2 A (c): two concurrent sends with the same token make one order and take stock once', async () => {
    const s = await shop();
    const tok = await checkoutToken(s.biz);
    const [x, y] = await Promise.all([place(s.code, tok, s.owner, body(s, 2)), place(s.code, tok, s.owner, body(s, 2))]);
    expect(x.order_id).toBe(y.order_id);
    expect([x.created, y.created].filter(Boolean)).toEqual([true]);
    expect([x.replay, y.replay].filter(Boolean)).toEqual([true]);
    expect((await q(`SELECT count(*)::int AS n FROM public.orders WHERE table_bill_id = $1`, [x.bill_id]))[0].n).toBe(1);
    expect(await stock(s)).toBe(8);
    expect((await openBill(s)).total_amount).toBe(200);
  });

  it('refuses a switched-off table, an unverified, expired, another shop\'s or used token, and out of stock, changing nothing', async () => {
    const s = await shop(3);
    const other = await shop();
    expect((await q(`SELECT public.svc_table_order_place_727($1, $2, NULL, $3) AS r`,
      [s.code, await checkoutToken(s.biz), JSON.stringify(body(s, 1))]))[0].r).toEqual({ error: 'invalid' });
    expect(await place(s.code, await checkoutToken(s.biz, { verified: false }), s.owner, body(s, 1))).toEqual({ error: 'not_verified' });
    expect(await place(s.code, await checkoutToken(s.biz, { expired: true }), s.owner, body(s, 1))).toEqual({ error: 'token_expired' });
    expect(await place(s.code, await checkoutToken(other.biz), s.owner, body(s, 1))).toEqual({ error: 'token_not_found' });
    const used = await checkoutToken(s.biz);
    const ordinary = randomUUID();
    await q(`INSERT INTO public.orders (id, business_id, user_id, status, reference_code) VALUES ($1, $2, $3, 'pending', $4)`,
      [ordinary, s.biz, s.owner, 'W' + ordinary.replace(/-/g, '').slice(0, 9)]);
    await q(`UPDATE public.web_checkout_tokens SET used_at = now(), order_id = $2 WHERE id = $1`, [used, ordinary]);
    expect(await place(s.code, used, s.owner, body(s, 1))).toEqual({ error: 'token_already_used' });
    await expect(place(s.code, await checkoutToken(s.biz), s.owner, body(s, 4))).rejects.toThrow(/insufficient_stock/);
    await q(`UPDATE public.seating_resources SET is_active = false WHERE id = $1`, [s.seat]);
    expect(await place(s.code, await checkoutToken(s.biz), s.owner, body(s, 1))).toEqual({ error: 'table_off' });
    expect(await stock(s)).toBe(3);
    expect(await openBill(s)).toBeUndefined();
    expect((await q(`SELECT count(*)::int AS n FROM private.table_order_intents_727`))[0].n).toBe(0);
  });

  it('refuses every existing path that would end, confirm or pay a table order; an ordinary order is unchanged', async () => {
    const s = await shop();
    const r = await place(s.code, await checkoutToken(s.biz), s.owner, body(s, 2));
    const id = r.order_id as string;
    await expect(q(`UPDATE public.orders SET status = 'confirmed' WHERE id = $1`, [id])).rejects.toMatchObject({ code: '42501' });
    expect((await q(`SELECT public.cancel_order_immediate($1, 'customer_cancel') AS r`, [id]))[0].r)
      .toEqual({ cancelled: false, reason: 'table_bill' });
    await q(`UPDATE public.orders SET created_at = now() - interval '3 days' WHERE id = $1`, [id]);
    expect((await q(`SELECT public.cancel_stale_order_atomic($1) AS r`, [id]))[0].r).toEqual({ cancelled: false, reason: 'table_bill' });
    await expect(q(`SELECT public.apply_order_stock_once($1) AS r`, [id])).rejects.toThrow(/table_order_status_locked/);
    expect((await q(`SELECT public.create_transfer_with_reservation($1, $2, '+2348010000000', 'Ada', 'NG', 24) AS r`, [id, s.biz]))[0].r)
      .toMatchObject({ error: true });
    expect((await q(`SELECT public.svc_dva_admit_order_payment_dispatch($1, $2, NULL) AS r`, [s.biz, id]))[0].r).toEqual({ status: 'blocked' });
    expect((await q(`SELECT status::text AS s FROM public.orders WHERE id = $1`, [id]))[0].s).toBe('pending');
    expect((await q(`SELECT reservation_class AS c FROM public.order_stock_applications WHERE order_id = $1`, [id]))[0].c).toBe('table');
    expect(await stock(s)).toBe(8);

    // An ordinary web order with an instant reservation still cancels and gets its stock back.
    const tok = await checkoutToken(s.biz);
    const web = (await q(`SELECT public.svc_web_checkout_place_order($1, $2, $3, $4) AS r`,
      [tok, s.biz, s.owner, JSON.stringify(body(s, 1))]))[0].r;
    expect(web).toMatchObject({ order_id: expect.any(String) });
    expect(await stock(s)).toBe(7);
    expect((await q(`SELECT public.cancel_order_immediate($1, 'customer_cancel') AS r`, [web.order_id]))[0].r).toMatchObject({ cancelled: true });
    expect(await stock(s)).toBe(8);
  });

  it('web checkout counts no unpaid table order as the guest\'s waiting order or toward the busy limit; ordinary ones still count', async () => {
    const s = await shop(100);
    const phone = '+2348017' + String(Math.floor(Math.random() * 100_000)).padStart(5, '0');
    const t = await place(s.code, await checkoutToken(s.biz, { phone }), s.owner, body(s, 1));
    for (let i = 0; i < 10; i += 1) {
      const id = randomUUID();
      await q(`INSERT INTO public.orders (id, business_id, user_id, status, channel, reference_code, table_bill_id, table_orderer_first_name)
        VALUES ($1, $2, $3, 'pending', 'web', $4, $5, 'Guest')`, [id, s.biz, s.owner, 'B' + id.replace(/-/g, '').slice(0, 9), t.bill_id]);
    }
    const webPlace = async (p: string) => (await q(`SELECT public.svc_web_checkout_place_order($1, $2, $3, $4) AS r`,
      [await checkoutToken(s.biz, { phone: p }), s.biz, s.owner, JSON.stringify(body(s, 1))]))[0].r;
    const first = await webPlace(phone);
    expect(first).toMatchObject({ order_id: expect.any(String) });
    expect(await webPlace(phone)).toEqual({ error: 'unpaid_order_exists', order_id: first.order_id });
    for (let i = 0; i < 9; i += 1) {
      expect(await webPlace('+2348018' + String(i).padStart(5, '0') + String(Math.floor(Math.random() * 10)))).toMatchObject({ order_id: expect.any(String) });
    }
    expect(await webPlace('+2348019' + String(Math.floor(Math.random() * 1_000_000)).padStart(6, '0'))).toEqual({ error: 'shop_busy' });
  });

  it('accepts a pending table order once, only for its own shop and only for a table order', async () => {
    const s = await shop();
    const other = await shop();
    const r = await place(s.code, await checkoutToken(s.biz), s.owner, body(s, 1));
    expect((await q(`SELECT public.svc_table_order_accept_727($1, $2, $3) AS r`, [other.biz, r.order_id, other.owner]))[0].r)
      .toEqual({ error: 'not_found' });
    expect((await q(`SELECT public.svc_table_order_accept_727($1, $2, $3) AS r`, [s.biz, r.order_id, s.owner]))[0].r)
      .toEqual({ accepted: true, already: false });
    expect((await q(`SELECT public.svc_table_order_accept_727($1, $2, $3) AS r`, [s.biz, r.order_id, s.owner]))[0].r)
      .toEqual({ accepted: true, already: true });
    expect((await q(`SELECT table_accepted_by AS b, table_accepted_at IS NOT NULL AS at, shop_accepted_at FROM public.orders WHERE id = $1`,
      [r.order_id]))[0]).toEqual({ b: s.owner, at: true, shop_accepted_at: null });
    const ordinary = randomUUID();
    await q(`INSERT INTO public.orders (id, business_id, user_id, status, reference_code) VALUES ($1, $2, $3, 'pending', $4)`,
      [ordinary, s.biz, s.owner, 'A' + ordinary.replace(/-/g, '').slice(0, 9)]);
    expect((await q(`SELECT public.svc_table_order_accept_727($1, $2, $3) AS r`, [s.biz, ordinary, s.owner]))[0].r)
      .toEqual({ error: 'not_table_order' });
  });

  it('lets the server clear the first name on a finished table order only (customer delete); browsers never', async () => {
    const s = await shop();
    const r = await place(s.code, await checkoutToken(s.biz), s.owner, body(s, 1));
    await expect(q(`UPDATE public.orders SET table_orderer_first_name = NULL WHERE id = $1`, [r.order_id]))
      .rejects.toThrow(/stays on the bill/);
    // A later slice's bill function ends the order through the allow mark; here the test does the same.
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT private.table_allow_status_change_727($1)`, [r.order_id]);
      await c.query(`UPDATE public.orders SET status = 'cancelled' WHERE id = $1`, [r.order_id]);
      await c.query('COMMIT');
    } finally { c.release(); }
    const browser = await as('authenticated', `UPDATE public.orders SET table_orderer_first_name = NULL WHERE id = $1`, [r.order_id],
      { sub: s.owner, role: 'authenticated' });
    expect(browser.ok).toBe(false);
    await expect(q(`UPDATE public.orders SET table_orderer_first_name = 'Eve' WHERE id = $1`, [r.order_id])).rejects.toThrow(/stays on the bill/);
    await q(`UPDATE public.orders SET table_orderer_first_name = NULL WHERE id = $1`, [r.order_id]);
    expect((await q(`SELECT table_orderer_first_name AS n, table_bill_id FROM public.orders WHERE id = $1`, [r.order_id]))[0])
      .toEqual({ n: null, table_bill_id: r.bill_id });
  });

  it('keeps every attribute of the rewritten functions; writers are service_role only; guards run for no role', async () => {
    const attrs = (sig: string) => q(`SELECT prosecdef, proconfig, has_function_privilege('anon', oid, 'EXECUTE') AS anon,
      has_function_privilege('authenticated', oid, 'EXECUTE') AS auth, has_function_privilege('service_role', oid, 'EXECUTE') AS svc
      FROM pg_proc WHERE oid = $1::regprocedure`, [sig]).then(x => x[0]);
    expect(await attrs(SIG.cancel)).toEqual({ prosecdef: true, proconfig: ['search_path=public'], anon: false, auth: false, svc: true });
    expect(await attrs(SIG.admit)).toEqual({ prosecdef: true, proconfig: ['search_path=""'], anon: false, auth: false, svc: true });
    expect(await attrs(SIG.guard)).toEqual({ prosecdef: false, proconfig: ['search_path=""'], anon: false, auth: false, svc: false });
    for (const sig of ['private.table_code_issue_727(uuid,uuid,text,uuid,boolean)', 'private.table_order_place_727(text,uuid,uuid,jsonb)',
      'private.table_order_accept_727(uuid,uuid,uuid)']) {
      expect(await attrs(sig)).toEqual({ prosecdef: true, proconfig: ['search_path=""'], anon: false, auth: false, svc: true });
    }
    for (const sig of ['public.svc_table_code_issue_727(uuid,uuid,text,uuid,boolean)', 'public.svc_table_order_place_727(text,uuid,uuid,jsonb)',
      'public.svc_table_order_accept_727(uuid,uuid,uuid)']) {
      expect(await attrs(sig)).toEqual({ prosecdef: false, proconfig: ['search_path=""'], anon: false, auth: false, svc: true });
    }
    for (const sig of ['private.table_allow_status_change_727(uuid)', 'private.orders_table_status_guard_727()', 'private.orders_table_fill_727()']) {
      expect(await attrs(sig)).toMatchObject({ proconfig: ['search_path=""'], anon: false, auth: false, svc: false });
    }
    for (const t of ['private.table_status_marks_727', 'private.table_order_intents_727']) {
      for (const role of ['anon', 'authenticated', 'service_role']) {
        expect((await q(`SELECT has_table_privilege($1, $2, 'SELECT') OR has_table_privilege($1, $2, 'INSERT') AS ok`, [role, t]))[0].ok).toBe(false);
      }
    }
  });

  it('the rollback refuses while table-order state exists, then runs twice and restores the bodies and CHECK; re-applying M727 restores the head (run last)', async () => {
    const head = { ...(await shas()), check: await classCheck() };
    await expect(q(ROLLBACK)).rejects.toThrow(/M727 rollback refused/);
    await q(`ALTER TABLE public.orders DISABLE TRIGGER orders_table_fields_guard_723;
      UPDATE public.orders SET table_bill_id = NULL, table_orderer_first_name = NULL, table_accepted_at = NULL, table_accepted_by = NULL
        WHERE table_bill_id IS NOT NULL;
      ALTER TABLE public.orders ENABLE TRIGGER orders_table_fields_guard_723;
      UPDATE public.order_stock_applications SET reservation_class = 'committed' WHERE reservation_class = 'table';
      DELETE FROM public.table_bill_payments; DELETE FROM public.table_codes; DELETE FROM public.table_bills;`);
    await q(ROLLBACK);
    await q(ROLLBACK);
    expect(await shas()).toEqual(PRE_M727);
    expect(await classCheck()).not.toContain("'table'");
    expect((await q(`SELECT to_regprocedure('private.table_order_place_727(text,uuid,uuid,jsonb)')::text AS f,
      to_regclass('private.table_order_intents_727')::text AS t`))[0]).toEqual({ f: null, t: null });
    await q(M727);
    await q(M727);
    expect({ ...(await shas()), check: await classCheck() }).toEqual(head);
  });
});
