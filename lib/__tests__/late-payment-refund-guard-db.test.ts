/**
 * M601 refund guard (S15b, R7) and Stage 1 races (S8) on real PostgreSQL,
 * every migration applied. Fails, never skips, without a database.
 *
 * - No refund row can be created for a payment with an unresolved late or
 *   payment_review record, or one closed as money returned: SQLSTATE WA601,
 *   never 23505, whoever inserts (the app as service_role, or a definer).
 * - Internal review never blocks; ordinary refunds are unchanged, including
 *   reject_paid_order's shop obligation for a direct payment.
 * - The ordinary late-payment guard precedes all other ordinary BEFORE refund triggers; M663 first rejects unreserved DVA refunds.
 * - Two sessions: a refund insert waits for a Stage 1 record on the same
 *   payment and is then refused; Stage 1 follows an order link changed while
 *   it waited for the order lock.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { as, order, payment, paymentStatus, pool, q, record, settle, shop, stage1, STAGE1, user } from './fixtures/late-payment-world';

let owner = '', biz = '';
beforeAll(async () => {
  // The replayed history leaves the older payments and refunds tables without production's service_role grants
  // (as refund-fix-world's hostedGrants restores). Grant only those two, so the late tables keep SELECT only.
  await q(`GRANT SELECT, INSERT, UPDATE ON public.payments, public.refunds TO service_role`);
  owner = await user(); biz = await shop(owner);
});
afterAll(async () => { await pool.end(); });

const REFUND = `INSERT INTO public.refunds (payment_id, business_id, amount, status, gateway, refund_type, initiated_by)
  VALUES ($1, $2, 100, 'pending', 'paystack', 'partial', $3)`;

async function latePayment(orderStatus = 'cancelled', payStatus = 'pending') {
  const p = await payment(biz, { status: payStatus, orderId: await order(biz, owner, orderStatus) });
  const r = await stage1(p);
  return { payment: p, r };
}

describe('M601 S15b: refund guard', () => {
  it('refuses a refund row for an open late record, as service_role and as a definer would', async () => {
    const { payment: p } = await latePayment();
    for (const role of ['service_role', 'owner']) {
      const out = await as(role, REFUND, [p, biz, owner]);
      expect(out, role).toMatchObject({ ok: false, code: 'WA601' });
      expect(out.ok === false && out.message, role).toMatch(/late_payment_refund_blocked/);
    }
    expect(Number((await q(`SELECT count(*) AS n FROM public.refunds WHERE payment_id = $1`, [p]))[0].n)).toBe(0);
  });

  it('refuses for an open payment review record', async () => {
    const { payment: p, r } = await latePayment('pending', 'failed');
    expect(r.outcome).toBe('payment_review');
    expect(await as('service_role', REFUND, [p, biz, owner])).toMatchObject({ ok: false, code: 'WA601' });
  });

  it('refuses after a record is closed as money returned; allows after a no-action close', async () => {
    const a = await latePayment();
    await as('owner', `UPDATE public.late_payments SET state = 'closed_by_hand', close_result = 'money_returned', closed_at = now() WHERE id = $1`, [a.r.record_id]);
    expect(await as('service_role', REFUND, [a.payment, biz, owner])).toMatchObject({ ok: false, code: 'WA601' });
    const b = await latePayment();
    await as('owner', `UPDATE public.late_payments SET state = 'closed_by_hand', close_result = 'no_action', closed_at = now() WHERE id = $1`, [b.r.record_id]);
    expect(await as('service_role', REFUND, [b.payment, biz, owner])).toMatchObject({ ok: true });
  });

  it('internal review never blocks, and a payment with no record is unchanged', async () => {
    const o1 = await order(biz, owner, 'confirmed'), o2 = await order(biz, owner, 'pending');
    const internal = await payment(biz, { status: 'pending', orderId: o1, metaOrderId: o2 });
    expect((await stage1(internal)).outcome).toBe('paid');
    expect(await as('service_role', REFUND, [internal, biz, owner])).toMatchObject({ ok: true });
    const plain = await payment(biz, { status: 'success', orderId: await order(biz, owner, 'confirmed') });
    expect(await as('service_role', REFUND, [plain, biz, owner])).toMatchObject({ ok: true });
  });

  it('reject_paid_order still records the shop obligation for a normal direct payment', async () => {
    const o = await order(biz, owner, 'paid_pending_approval');
    const direct = await payment(biz, { status: 'success', orderId: o, gateway: 'direct' });
    await q(`UPDATE public.payments SET metadata = '{"_direct_transfer": true}'::jsonb WHERE id = $1`, [direct]);
    const out = await as('service_role', `SELECT public.reject_paid_order($1, $2, $3) AS r`, [o, biz, owner]);
    expect(out.ok && (out.rows[0].r as Record<string, unknown>).rejected).toBe(true);
    expect(await q(`SELECT status, gateway FROM public.refunds WHERE payment_id = $1`, [direct]))
      .toEqual([{ status: 'merchant_obligation', gateway: 'direct' }]);
  });

  it('fires before the tax guard: a tax-shaped refund row on a late payment gets WA601, on a plain payment the tax error', async () => {
    const TAXED = `INSERT INTO public.refunds (payment_id, business_id, amount, status, gateway, refund_type, initiated_by, tax_allocation)
      VALUES ($1, $2, 100, 'pending', 'paystack', 'partial', $3, '{"version":1}'::jsonb)`;
    const { payment: p } = await latePayment();
    expect(await as('service_role', TAXED, [p, biz, owner])).toMatchObject({ ok: false, code: 'WA601' });
    const plain = await payment(biz, { status: 'success', orderId: await order(biz, owner, 'confirmed') });
    const out = await as('service_role', TAXED, [plain, biz, owner]);
    expect(out).toMatchObject({ ok: false });
    expect(out.ok === false && out.code).not.toBe('WA601');
    expect(out.ok === false && out.message).toMatch(/unexpected_refund_tax_allocation/);
  });

  it('preserves ordinary BEFORE trigger order after the DVA-only guard; both guards are invokers with empty search_path', async () => {
    expect((await q(`SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.refunds'::regclass AND NOT tgisinternal
      AND (tgtype & 2) = 2 ORDER BY tgname`)).map(r => r.tgname))
      // M663 is DVA-only and exits for ordinary rows before M601. Every ordinary guard retains its position.
      .toEqual(['dva_standard_refund_guard_662', 'guard_late_payment_refund_601', 'guard_merchant_tax_refund_980',
        'guard_refund_legacy_cutoff_673', 'guard_refund_recovery_673', 'refund_accepted_at_581',
        'refunds_waaiio_delivery_goods_cap', 'web_bank_direct_refund_guard_647']);
    for (const signature of ['private.dva_standard_refund_guard_662()', 'private.late_payment_refund_guard_601()']) {
      expect(await q(`SELECT prosecdef, proconfig FROM pg_proc WHERE oid = $1::regprocedure`, [signature]))
        .toEqual([{ prosecdef: false, proconfig: ['search_path=""'] }]);
    }
  });
});

/** Session A runs `first` and keeps its transaction open; B starts `second`, which must wait; then A commits. */
async function race(first: [string, unknown[]], second: [string, unknown[]], roles: [string, string] = ['service_role', 'service_role']) {
  const a = await pool.connect(), b = await pool.connect();
  try {
    for (const [i, c] of [a, b].entries()) { await c.query('BEGIN'); if (roles[i] !== 'owner') await c.query(`SET LOCAL ROLE ${roles[i]}`); }
    const [{ pid }] = (await b.query('SELECT pg_backend_pid() AS pid')).rows;
    const firstOut = await settle(a.query(first[0], first[1]));
    const secondP = settle(b.query(second[0], second[1]));
    let waited = false;
    for (let i = 0; i < 100 && !waited; i++) {
      const [{ w }] = (await pool.query(`SELECT wait_event_type = 'Lock' AS w FROM pg_stat_activity WHERE pid = $1`, [pid])).rows;
      waited = w === true;
      if (!waited) await new Promise(r => setTimeout(r, 20));
    }
    await a.query(firstOut.ok ? 'COMMIT' : 'ROLLBACK');
    const secondOut = await secondP;
    await b.query(secondOut.ok ? 'COMMIT' : 'ROLLBACK');
    return { firstOut, secondOut, waited };
  } finally { a.release(); b.release(); }
}

describe('M601 S8: two sessions', () => {
  it('a refund insert waits for a Stage 1 record on the same payment, then is refused (no deadlock)', async () => {
    const p = await payment(biz, { status: 'pending', orderId: await order(biz, owner, 'cancelled') });
    const out = await race([STAGE1, [p, 'waaiio_held']], [REFUND, [p, biz, owner]]);
    expect(out.firstOut.ok && (out.firstOut.rows[0].r as Record<string, unknown>).outcome).toBe('late');
    expect(out.waited).toBe(true);
    expect(out.secondOut).toMatchObject({ ok: false, code: 'WA601' });
  });

  it('Stage 1 re-reads the link after the locks and uses the new order', async () => {
    const closed = await order(biz, owner, 'cancelled'), live = await order(biz, owner, 'pending');
    const p = await payment(biz, { status: 'pending', orderId: closed });
    const a = await pool.connect(), b = await pool.connect();
    try {
      await a.query('BEGIN');
      await a.query(`SELECT 1 FROM public.orders WHERE id = $1 FOR UPDATE`, [closed]);
      await b.query('BEGIN'); await b.query('SET LOCAL ROLE service_role');
      const [{ pid }] = (await b.query('SELECT pg_backend_pid() AS pid')).rows;
      const stageP = settle(b.query(STAGE1, [p, 'waaiio_held']));
      let waited = false;
      for (let i = 0; i < 100 && !waited; i++) {
        waited = (await pool.query(`SELECT wait_event_type = 'Lock' AS w FROM pg_stat_activity WHERE pid = $1`, [pid])).rows[0].w === true;
        if (!waited) await new Promise(r => setTimeout(r, 20));
      }
      expect(waited).toBe(true);
      // While B waits on the closed order, the payment moves to the live order.
      await a.query(`UPDATE public.payments SET order_id = $1 WHERE id = $2`, [live, p]);
      await a.query('COMMIT');
      const out = await stageP;
      await b.query(out.ok ? 'COMMIT' : 'ROLLBACK');
      expect(out.ok && (out.rows[0].r as Record<string, unknown>).outcome).toBe('paid');
      expect((await paymentStatus(p)).status).toBe('success');
      expect(await record(p)).toBeUndefined();
    } finally { a.release(); b.release(); }
  });
});
