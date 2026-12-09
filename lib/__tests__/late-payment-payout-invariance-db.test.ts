/**
 * Late payment part 2, R1: a late or payment-review payment is never
 * Waaiio-held money in the payout figures. It has no fee row (F14), and the
 * real private.payout_figures counts only sales with a fee row. Real
 * PostgreSQL with every migration replayed, the real Stage 1 (M601) and
 * Stage 2 (M607) functions, and the real payout figures.
 *
 * Fails, never skips, without a disposable local database.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { pool, q, as, user, shop, order, payment, stage1 } from './fixtures/late-payment-world';

if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(process.env.TEST_DATABASE_URL || 'x://none').hostname)) {
  throw new Error('Disposable local PostgreSQL required');
}
afterAll(async () => { await pool.end(); });

type Row = Record<string, any>;
const figures = async (biz: string) => (await q(`SELECT private.payout_figures($1, 'NGN') AS f`, [biz]))[0].f as Row;

/** One finished Waaiio-held sale, so the figures are not empty. */
async function sale(biz: string, owner: string): Promise<void> {
  const o = await order(biz, owner, 'confirmed');
  const p = await payment(biz, { status: 'success', orderId: o, amount: 10000 });
  await q(`UPDATE public.payments SET metadata = '{"payment_origin":"platform"}', finalization_completed_at = now() WHERE id = $1`, [p]);
  await q(`INSERT INTO public.platform_fees (business_id, payment_id, order_id, transaction_amount, fee_percentage, fee_flat, fee_total, gateway_fee, tier, is_direct_transfer)
    VALUES ($1, $2, $3, 10000, 3, 0, 300, 0, 'free', false)`, [biz, p, o]);
}

describe('R1: late payments never enter the payout figures', () => {
  it('Stage 1 late, Stage 1 payment review and Stage 2 late leave the shop\'s figures unchanged', async () => {
    const owner = await user(); const s = await shop(owner);
    await sale(s, owner);
    const before = await figures(s);
    expect(Number(before.sales)).toBeGreaterThan(0);

    // Stage 1: order closed before the payment arrived.
    const closed = await order(s, owner, 'cancelled');
    const p1 = await payment(s, { status: 'pending', orderId: closed, amount: 7000 });
    expect(await stage1(p1)).toMatchObject({ outcome: 'late' });

    // Stage 1: a payment review (a closed payment of a pending order with no winner).
    const a = await order(s, owner, 'pending');
    const p2 = await payment(s, { status: 'failed', orderId: a, amount: 5000 });
    expect(await stage1(p2)).toMatchObject({ outcome: 'payment_review', reason: 'pending_order_closed' });

    // Stage 2: paid, then the order was cancelled before stock.
    const c = await order(s, owner, 'cancelled');
    const p3 = await payment(s, { status: 'success', orderId: c, amount: 3000 });
    const [{ r: claim }] = await q(`SELECT public.claim_payment_finalization($1) AS r`, [p3]);
    const out = await as('service_role', `SELECT public.svc_record_order_payment_stage2($1, $2, 'order_cancelled', 'waaiio_held', '{}'::jsonb, NULL, NULL) AS r`, [p3, claim.claim_token]);
    expect(out).toMatchObject({ ok: true, rows: [{ r: { outcome: 'late' } }] });

    expect(await q(`SELECT count(*)::int AS n FROM public.platform_fees WHERE payment_id = ANY($1)`, [[p1, p2, p3]])).toEqual([{ n: 0 }]);
    expect(await figures(s)).toEqual(before);
  });

  it('S15c stage2_refused on the Waaiio-held route: the payment stays success with no fee row and is held out of the payout figures until its review (L4/L7)', async () => {
    const owner = await user(); const s = await shop(owner);
    await sale(s, owner);
    const before = await figures(s);
    // A live order and a payment with Waaiio-held routing whose stock was refused for another reason.
    const o = await order(s, owner, 'confirmed');
    const p = await payment(s, { status: 'success', orderId: o, amount: 4000 });
    await q(`UPDATE public.payments SET metadata = '{"payment_origin":"platform"}' WHERE id = $1`, [p]);
    const [{ r: claim }] = await q(`SELECT public.claim_payment_finalization($1) AS r`, [p]);
    const out = await as('service_role', `SELECT public.svc_record_order_payment_stage2($1, $2, 'committed_no_winner', 'waaiio_held', '{}'::jsonb, NULL, NULL) AS r`, [p, claim.claim_token]);
    expect(out).toMatchObject({ ok: true, rows: [{ r: { outcome: 'internal_review', reason: 'stage2_refused' } }] });
    expect(await q(`SELECT status::text AS status, finalization_completed_at IS NULL AS open FROM public.payments WHERE id = $1`, [p]))
      .toEqual([{ status: 'success', open: true }]);
    expect(await q(`SELECT count(*)::int AS n FROM public.platform_fees WHERE payment_id = $1`, [p])).toEqual([{ n: 0 }]);
    // Neither owed to the shop nor counted as Waaiio's fee: unchanged until the review resolves it.
    expect(await figures(s)).toEqual(before);
  });

  it('a shop with only late payments owes nothing', async () => {
    const owner = await user(); const s = await shop(owner);
    const o = await order(s, owner, 'cancelled');
    const p = await payment(s, { status: 'pending', orderId: o, amount: 9000 });
    expect(await stage1(p)).toMatchObject({ outcome: 'late' });
    const f = await figures(s);
    expect([Number(f.sales), Number(f.platform_fees), Number(f.owed_now)]).toEqual([0, 0, 0]);
  });
});
