/**
 * M601 on real PostgreSQL (every migration applied): late payment records,
 * late payment part 1 (requirements r6.1, L1). Fails, never skips, without a
 * database.
 *
 * - §6.1 / S1: every row P1–P12 through the Stage 1 function, called as the app
 *   calls it (service_role through public.svc_record_order_payment_stage1).
 * - S3 / S6a: identity and money columns never change; only the allowed moves;
 *   events are append-only; nothing is deleted.
 * - S6 / S7 / CTO-16: service_role and client roles cannot write either table;
 *   a shop owner reads only its own late and payment_review records, never
 *   internal review and never the custody columns.
 * - S8 / S10: a deadlock ends the call and leaves nothing written (the caller,
 *   part 2, retries).
 * - S16 / S30: re-running the migration is a no-op and its self-check passes;
 *   the rollback file removes every M601 object.
 */
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { as, marker, order, payment, paymentStatus, pool, q, record, settle, shop, stage1, STAGE1, user } from './fixtures/late-payment-world';

const M601 = readFileSync('supabase/migrations/601_late_payment_records.sql', 'utf8');
// The ordinary M601 cases still exercise the fully replayed current catalog.
// Only the historical rerun/self-check/rollback proofs temporarily undo the
// later refund and DVA authorities via their exact reviewed, unused-authority rollbacks.
const HISTORICAL_ROLLBACKS = [
  '673-refund-recovery-lease-fence', '672-titan-dva-confirmation-provenance', '671-titan-dva-fee-held-recovery', '670-titan-dva-account-ready',
  '665-titan-dva-staging-administration', '664-titan-dva-notice-authority',
  '663-titan-dva-refund-ledger', '662-titan-dva-payable-exclusion',
  '661-titan-dva-finalization-claim', '660-titan-dva-apply-authority',
  '659-titan-dva-verified-receipts', '658-titan-dva-foundation',
].map(name => readFileSync(`docs/ops/${name}-rollback.sql`, 'utf8').replace(/^BEGIN;$/m, '').replace(/^COMMIT;$/m, ''));

let owner = '', biz = '';
beforeAll(async () => { owner = await user(); biz = await shop(owner); });
afterAll(async () => { await pool.end(); });

describe('M601 §6.1: Stage 1 for order payments', () => {
  it('P1: a payment with no order, or a bank-transfer payment, is not handled and not changed', async () => {
    const loose = await payment(biz, { status: 'pending' });
    expect(await stage1(loose)).toEqual({ outcome: 'not_handled' });
    expect((await paymentStatus(loose)).status).toBe('pending');
    const o = await order(biz, owner, 'pending');
    const direct = await payment(biz, { status: 'pending', orderId: o, gateway: 'direct' });
    expect(await stage1(direct)).toEqual({ outcome: 'not_handled' });
    expect(await record(direct)).toBeUndefined();
  });

  it('P2: two orders or another business: internal review, and the payment keeps today\'s result', async () => {
    const o1 = await order(biz, owner, 'cancelled'), o2 = await order(biz, owner, 'pending');
    const two = await payment(biz, { status: 'pending', orderId: o1, metaOrderId: o2 });
    const r = await stage1(two);
    expect(r.outcome).toBe('paid');
    expect((await paymentStatus(two)).status).toBe('success');
    expect(await record(two)).toMatchObject({ kind: 'internal_review', reason: 'two_orders', order_id: o1, state: 'open' });
    // Called again: same record, no second row, payment unchanged.
    expect(await stage1(two)).toEqual({ outcome: 'already_paid', internal_review_id: r.internal_review_id });

    const otherOwner = await user(), otherBiz = await shop(otherOwner);
    const o3 = await order(otherBiz, otherOwner, 'cancelled');
    const mismatch = await payment(biz, { status: 'failed', orderId: o3 });
    expect((await stage1(mismatch)).outcome).toBe('closed');
    expect((await paymentStatus(mismatch)).status).toBe('failed');
    expect(await record(mismatch)).toMatchObject({ kind: 'internal_review', reason: 'business_mismatch' });
  });

  it('P3, P4: refunded and paid payments are already settled', async () => {
    const o = await order(biz, owner, 'cancelled');
    expect(await stage1(await payment(biz, { status: 'refunded', orderId: o }))).toEqual({ outcome: 'already_resolved' });
    expect(await stage1(await payment(biz, { status: 'success', orderId: o }))).toEqual({ outcome: 'already_paid' });
  });

  it('P6 and P5: a cancelled order: late, payment closed, one record and one event; a repeat returns the same record', async () => {
    const o = await order(biz, owner, 'cancelled');
    const p = await payment(biz, { status: 'pending', orderId: o });
    const r = await stage1(p, 'merchant_own');
    expect(r).toMatchObject({ outcome: 'late', reason: 'order_closed' });
    expect(await paymentStatus(p)).toEqual({ status: 'failed', gateway_status: 'late_payment_recorded' });
    expect(await record(p)).toMatchObject({ kind: 'late', reason: 'order_closed', custody: 'merchant_own', amount: 10000,
      currency: 'NGN', provider: 'paystack', provider_transaction_id: 'txn_1', provider_fee: 250, state: 'open', detected_via: 'webhook' });
    expect(await stage1(p)).toEqual({ outcome: 'already_recorded', record_id: r.record_id, kind: 'late' });
    expect(await q(`SELECT role, from_state, to_state, reason FROM public.late_payment_events WHERE late_payment_id = $1`, [r.record_id]))
      .toEqual([{ role: 'system', from_state: null, to_state: 'open', reason: 'order_closed' }]);
    // An already closed payment of a cancelled order (cancel first) is late too, and stays failed.
    const closed = await payment(biz, { status: 'failed', orderId: o });
    expect((await stage1(closed)).outcome).toBe('late');
    expect((await paymentStatus(closed)).status).toBe('failed');
  });

  it('P6 wins over a balance payment: a balance on a cancelled, deposit-refunded order is late', async () => {
    const o = await order(biz, owner, 'cancelled', { balance: 5000 });
    await payment(biz, { status: 'refunded', orderId: o, amount: 5000 });
    const bal = await payment(biz, { status: 'pending', orderId: o, amount: 5000 });
    expect(await stage1(bal)).toMatchObject({ outcome: 'late', reason: 'order_closed' });
  });

  it('P7: a balance payment on a live order keeps today\'s result while pending; closed becomes payment review', async () => {
    const o = await order(biz, owner, 'confirmed', { balance: 5000 });
    await payment(biz, { status: 'success', orderId: o, amount: 5000 });
    const pending = await payment(biz, { status: 'pending', orderId: o, amount: 5000 });
    expect(await stage1(pending)).toEqual({ outcome: 'paid' });
    expect((await paymentStatus(pending)).status).toBe('success');
    const o2 = await order(biz, owner, 'confirmed', { balance: 5000 });
    await payment(biz, { status: 'success', orderId: o2, amount: 5000 });
    const closed = await payment(biz, { status: 'failed', orderId: o2, amount: 5000 });
    expect(await stage1(closed)).toMatchObject({ outcome: 'payment_review', reason: 'balance_closed' });
  });

  it('P8 (Q6 = A): already paid by transfer or online', async () => {
    const o = await order(biz, owner, 'paid_pending_approval');
    await payment(biz, { status: 'pending', orderId: o, gateway: 'direct' });
    expect(await stage1(await payment(biz, { status: 'pending', orderId: o })))
      .toMatchObject({ outcome: 'late', reason: 'paid_by_transfer' });
    const o2 = await order(biz, owner, 'confirmed');
    const first = await payment(biz, { status: 'success', orderId: o2 });
    await marker(o2, first, 'committed');
    const second = await payment(biz, { status: 'pending', orderId: o2 });
    expect(await stage1(second)).toMatchObject({ outcome: 'late', reason: 'paid_online' });
    expect((await paymentStatus(second)).status).toBe('failed');
    expect((await paymentStatus(first)).status).toBe('success');
  });

  it('P8: a committed marker naming another refunded payment of the order also wins', async () => {
    const o = await order(biz, owner, 'confirmed');
    const first = await payment(biz, { status: 'refunded' });
    await marker(o, first, 'committed');
    expect(await stage1(await payment(biz, { status: 'pending', orderId: o }))).toMatchObject({ outcome: 'late', reason: 'paid_online' });
  });

  it('P9: a pending payment of a live order with no winner is marked paid exactly as today', async () => {
    for (const status of ['draft', 'pending', 'confirmed']) {
      const o = await order(biz, owner, status);
      const p = await payment(biz, { status: 'pending', orderId: o });
      expect(await stage1(p)).toEqual({ outcome: 'paid' });
      const row = (await q(`SELECT status::text AS status, gateway_status, paid_at IS NOT NULL AS paid FROM public.payments WHERE id = $1`, [p]))[0];
      expect(row).toEqual({ status: 'success', gateway_status: 'success', paid: true });
      expect(await record(p)).toBeUndefined();
    }
  });

  it('P10–P12: a closed payment of an order that is not cancelled and has no winner is payment review', async () => {
    const held = await order(biz, owner, 'pending');
    const heldPay = await payment(biz, { status: 'failed', orderId: held });
    await marker(held, heldPay, 'prepayment');
    expect(await stage1(heldPay)).toMatchObject({ outcome: 'payment_review', reason: 'held_marker_closed' });
    const bare = await order(biz, owner, 'pending');
    expect(await stage1(await payment(biz, { status: 'failed', orderId: bare })))
      .toMatchObject({ outcome: 'payment_review', reason: 'pending_order_closed' });
    for (const status of ['draft', 'confirmed', 'delivered']) {
      const o = await order(biz, owner, status);
      expect(await stage1(await payment(biz, { status: 'failed', orderId: o })))
        .toMatchObject({ outcome: 'payment_review', reason: 'order_moved_closed' });
    }
  });

  it('the order link may come from metadata only; two closed payments on one order get one record each', async () => {
    const o = await order(biz, owner, 'cancelled');
    const a = await payment(biz, { status: 'failed', metaOrderId: o });
    const b = await payment(biz, { status: 'failed', metaOrderId: o });
    expect((await stage1(a)).outcome).toBe('late');
    expect((await stage1(b)).outcome).toBe('late');
    expect(Number((await q(`SELECT count(*) AS n FROM public.late_payments WHERE order_id = $1`, [o]))[0].n)).toBe(2);
  });

  it('refuses a bad custody value and an unknown payment', async () => {
    const o = await order(biz, owner, 'cancelled');
    const p = await payment(biz, { status: 'pending', orderId: o });
    const bad = await as('service_role', `SELECT public.svc_record_order_payment_stage1($1, 'success', 'shop', '{}'::jsonb, NULL, NULL, NULL, 'webhook')`, [p]);
    expect(bad).toMatchObject({ ok: false, code: '22023' });
    const missing = await as('service_role', `SELECT public.svc_record_order_payment_stage1($1, 'success', 'unknown', '{}'::jsonb, NULL, NULL, NULL, 'webhook')`, [randomUUID()]);
    expect(missing).toMatchObject({ ok: false, code: 'P0002' });
    expect((await paymentStatus(p)).status).toBe('pending');
  });

  it('S8/S10: a deadlock ends the call (40P01) and nothing is written; the function does not retry', async () => {
    const o = await order(biz, owner, 'cancelled');
    const p = await payment(biz, { status: 'pending', orderId: o });
    const before = await paymentStatus(p);
    const a = await pool.connect(), b = await pool.connect();
    try {
      // A holds the payment; B (Stage 1) takes the order and waits on the payment; A then asks for the order.
      // B checks for a deadlock first (short timeout) and is the one that fails.
      await a.query('BEGIN'); await a.query(`SET LOCAL deadlock_timeout = '10s'`);
      await a.query(`SELECT 1 FROM public.payments WHERE id = $1 FOR UPDATE`, [p]);
      await b.query('BEGIN'); await b.query(`SET LOCAL deadlock_timeout = '200ms'`); await b.query('SET LOCAL ROLE service_role');
      const [{ pid }] = (await b.query('SELECT pg_backend_pid() AS pid')).rows;
      const stageP = settle(b.query(STAGE1, [p, 'waaiio_held']));
      let waited = false;
      for (let i = 0; i < 100 && !waited; i++) {
        waited = (await pool.query(`SELECT wait_event_type = 'Lock' AS w FROM pg_stat_activity WHERE pid = $1`, [pid])).rows[0].w === true;
        if (!waited) await new Promise(r => setTimeout(r, 20));
      }
      expect(waited).toBe(true);
      const orderLock = a.query(`SELECT 1 FROM public.orders WHERE id = $1 FOR UPDATE`, [o]);
      const out = await stageP;
      await b.query('ROLLBACK');
      await orderLock;
      await a.query('ROLLBACK');
      expect(out).toMatchObject({ ok: false, code: '40P01' });
    } finally { a.release(); b.release(); }
    expect(await paymentStatus(p)).toEqual(before);
    expect(await record(p)).toBeUndefined();
  });
});

describe('M601 S3/S6a: the record guard', () => {
  async function late(custody = 'unknown') {
    const o = await order(biz, owner, 'cancelled');
    const p = await payment(biz, { status: 'pending', orderId: o });
    const r = await stage1(p, custody);
    return { id: r.record_id as string, payment: p };
  }
  const upd = (set: string, id: string) => as('owner', `UPDATE public.late_payments SET ${set} WHERE id = $1`, [id]);

  it('identity, money, refund id and delete are refused even for the table owner', async () => {
    const { id } = await late();
    for (const set of ['amount = 1', 'currency = \'USD\'', 'provider_fee = 1', 'waaiio_share_taken = 1', 'business_id = gen_random_uuid()',
      'provider = \'x\'', 'reason = \'paid_online\'', 'detected_via = \'sweep\'', 'refund_id = gen_random_uuid()']) {
      expect(await upd(set, id), set).toMatchObject({ ok: false, code: '42501' });
    }
    expect(await as('owner', `DELETE FROM public.late_payments WHERE id = $1`, [id])).toMatchObject({ ok: false, code: '42501' });
  });

  it('only the S6a moves are allowed', async () => {
    const { id } = await late();
    // A late record cannot become a review again; state cannot jump to refunded; refund_started needs a refund id.
    expect(await upd(`kind = 'payment_review'`, id)).toMatchObject({ ok: false, code: '42501' });
    expect(await upd(`state = 'refunded'`, id)).toMatchObject({ ok: false });
    expect(await upd(`state = 'refund_started'`, id)).toMatchObject({ ok: false });
    // Hand-close with a result; then nothing leaves closed_by_hand.
    expect(await upd(`state = 'closed_by_hand', close_result = 'no_action', closed_at = now()`, id)).toMatchObject({ ok: true });
    expect(await upd(`state = 'open', close_result = NULL, closed_at = NULL`, id)).toMatchObject({ ok: false, code: '42501' });
  });

  it('payment review becomes late once; a review record cannot be refunded', async () => {
    const o = await order(biz, owner, 'pending');
    const p = await payment(biz, { status: 'failed', orderId: o });
    const id = (await stage1(p)).record_id as string;
    expect(await upd(`state = 'refund_started', refund_id = NULL`, id)).toMatchObject({ ok: false });
    expect(await upd(`kind = 'late'`, id)).toMatchObject({ ok: true });
    expect(await upd(`kind = 'payment_review'`, id)).toMatchObject({ ok: false, code: '42501' });
  });

  it('custody: unknown becomes known once, only with new evidence', async () => {
    const { id } = await late('unknown');
    expect(await upd(`custody = 'waaiio_held'`, id)).toMatchObject({ ok: false, code: '42501' });
    expect(await upd(`custody = 'waaiio_held', custody_evidence = '{"provider_read":"x"}'`, id)).toMatchObject({ ok: true });
    expect(await upd(`custody = 'merchant_own', custody_evidence = '{"provider_read":"y"}'`, id)).toMatchObject({ ok: false, code: '42501' });
  });

  it('an internal review cannot be closed as money returned', async () => {
    const o1 = await order(biz, owner, 'cancelled'), o2 = await order(biz, owner, 'pending');
    const p = await payment(biz, { status: 'failed', orderId: o1, metaOrderId: o2 });
    const id = (await stage1(p)).internal_review_id as string;
    expect(await upd(`state = 'closed_by_hand', close_result = 'money_returned', closed_at = now()`, id)).toMatchObject({ ok: false, code: '23514' });
    expect(await upd(`state = 'closed_by_hand', close_result = 'no_action', closed_at = now()`, id)).toMatchObject({ ok: true });
  });

  it('events are append-only', async () => {
    const { id } = await late();
    expect(await as('owner', `UPDATE public.late_payment_events SET reason = 'x' WHERE late_payment_id = $1`, [id])).toMatchObject({ ok: false, code: '42501' });
    expect(await as('owner', `DELETE FROM public.late_payment_events WHERE late_payment_id = $1`, [id])).toMatchObject({ ok: false, code: '42501' });
  });
});

describe('M601 S6/S7: who may read and write', () => {
  it('service_role, authenticated and anon cannot write either table directly', async () => {
    const o = await order(biz, owner, 'cancelled');
    const p = await payment(biz, { status: 'pending', orderId: o });
    const id = (await stage1(p)).record_id as string;
    for (const role of ['service_role', 'authenticated', 'anon']) {
      expect(await as(role, `UPDATE public.late_payments SET state = 'closed_by_hand' WHERE id = $1`, [id]), role).toMatchObject({ ok: false, code: '42501' });
      expect(await as(role, `INSERT INTO public.late_payment_events (late_payment_id, role, to_state) VALUES ($1, 'admin', 'open')`, [id]), role)
        .toMatchObject({ ok: false, code: '42501' });
      expect(await as(role, `DELETE FROM public.late_payments WHERE id = $1`, [id]), role).toMatchObject({ ok: false, code: '42501' });
    }
    expect(await as('service_role', `SELECT count(*) FROM public.late_payments WHERE id = $1`, [id])).toMatchObject({ ok: true });
    expect(await as('authenticated', `SELECT public.svc_record_order_payment_stage1($1, 'success', 'unknown', '{}'::jsonb, NULL, NULL, NULL, 'webhook')`, [p]))
      .toMatchObject({ ok: false, code: '42501' });
  });

  it('a shop owner sees its own late and payment-review records, never internal review, never custody', async () => {
    const own = await user(), mine = await shop(own);
    const late = await payment(mine, { status: 'pending', orderId: await order(mine, own, 'cancelled') });
    const review = await payment(mine, { status: 'failed', orderId: await order(mine, own, 'pending') });
    const internal = await payment(mine, { status: 'failed', orderId: await order(mine, own, 'cancelled'), metaOrderId: await order(mine, own, 'pending') });
    for (const p of [late, review, internal]) await stage1(p);
    const claims = { sub: own, role: 'authenticated' };
    const seen = await as('authenticated', `SELECT payment_id, kind FROM public.late_payments ORDER BY kind`, [], claims);
    expect(seen.ok && seen.rows).toEqual([{ payment_id: late, kind: 'late' }, { payment_id: review, kind: 'payment_review' }]);
    expect(await as('authenticated', `SELECT custody FROM public.late_payments`, [], claims)).toMatchObject({ ok: false, code: '42501' });
    expect(await as('authenticated', `SELECT count(*) FROM public.late_payment_events`, [], claims)).toMatchObject({ ok: false, code: '42501' });
    const stranger = await as('authenticated', `SELECT payment_id FROM public.late_payments`, [], { sub: await user(), role: 'authenticated' });
    expect(stranger.ok && stranger.rows).toEqual([]);
  });

  it('function attributes: the writer is a definer with an empty search_path; trigger functions are invokers', async () => {
    const rows = await q(`SELECT p.oid::regprocedure::text AS sig, p.prosecdef AS definer, p.proconfig AS config,
        has_function_privilege('service_role', p.oid, 'EXECUTE') AS service, has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth,
        has_function_privilege('anon', p.oid, 'EXECUTE') AS anon
      FROM pg_proc p WHERE p.proname IN ('record_order_payment_stage1', 'svc_record_order_payment_stage1', 'late_payment_record_guard_601',
        'late_payment_events_append_only_601', 'late_payment_refund_guard_601') ORDER BY 1`);
    expect(rows).toEqual([
      { sig: 'private.late_payment_events_append_only_601()', definer: false, config: ['search_path=""'], service: false, auth: false, anon: false },
      { sig: 'private.late_payment_record_guard_601()', definer: false, config: ['search_path=""'], service: false, auth: false, anon: false },
      { sig: 'private.late_payment_refund_guard_601()', definer: false, config: ['search_path=""'], service: false, auth: false, anon: false },
      { sig: 'private.record_order_payment_stage1(uuid,text,text,jsonb,text,numeric,numeric,text)', definer: true, config: ['search_path=""'], service: true, auth: false, anon: false },
      { sig: 'svc_record_order_payment_stage1(uuid,text,text,jsonb,text,numeric,numeric,text)', definer: false, config: ['search_path=public, pg_temp'], service: true, auth: false, anon: false },
    ]);
  });
});

describe('M601 S16/S30: applied safely', () => {
  it('re-running the migration changes nothing and its self-check passes', async () => {
    const before = await q(`SELECT count(*) AS n FROM public.late_payments`);
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      for (const historicalRollback of HISTORICAL_ROLLBACKS) await c.query(historicalRollback);
      await c.query(M601);
      expect((await c.query(`SELECT count(*) AS n FROM public.late_payments`)).rows).toEqual(before);
    } finally { await c.query('ROLLBACK'); c.release(); }
  });

  it('the self-check fails closed if service_role could write a late table', async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      for (const historicalRollback of HISTORICAL_ROLLBACKS) await c.query(historicalRollback);
      await c.query('GRANT UPDATE ON public.late_payments TO service_role');
      const verify = M601.slice(M601.indexOf('DO $m601_verify$'));
      await expect(c.query(verify)).rejects.toThrow(/M601 verify: service_role has UPDATE/);
    } finally { await c.query('ROLLBACK'); c.release(); }
  });

  it('the rollback file removes every M601 object and leaves the refund triggers as before', async () => {
    const rollback = readFileSync('docs/ops/601-late-payment-records-rollback.sql', 'utf8')
      .replace(/^BEGIN;$/m, '').replace(/^COMMIT;$/m, '');
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      for (const historicalRollback of HISTORICAL_ROLLBACKS) await c.query(historicalRollback);
      await c.query(rollback);
      const left = await c.query(`SELECT
          to_regclass('public.late_payments') IS NULL AND to_regclass('public.late_payment_events') IS NULL AS tables_gone,
          (SELECT count(*)::int FROM pg_proc WHERE proname IN ('record_order_payment_stage1', 'svc_record_order_payment_stage1',
            'late_payment_record_guard_601', 'late_payment_events_append_only_601', 'late_payment_refund_guard_601')) AS functions_left`);
      expect(left.rows).toEqual([{ tables_gone: true, functions_left: 0 }]);
      expect((await c.query(`SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.refunds'::regclass AND NOT tgisinternal
        AND (tgtype & 2) = 2 ORDER BY tgname`)).rows.map(r => r.tgname)).toEqual(['guard_merchant_tax_refund_980', 'refund_accepted_at_581',
        'refunds_waaiio_delivery_goods_cap', 'web_bank_direct_refund_guard_647']); // Later independent M609 and M647 guards remain.
    } finally { await c.query('ROLLBACK'); c.release(); }
  });
});
