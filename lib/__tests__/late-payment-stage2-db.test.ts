/**
 * Late payment part 2 (L2): Stage 1 records late payments, Stage 2 writes the fee
 * only after stock (requirements r6.1, F12–F15, S1, S15–S15d, Q6, E9, R8 harness
 * is separate). Real PostgreSQL with every migration replayed, plus M607.
 *
 * The real authorizeAndFinalize → real processSuccessfulPayment → real
 * recordPlatformFee run over a minimal Supabase client on SQL; every rpc is the
 * real database function (claim, Stage 1, stock, Stage 2, promo, spend, release,
 * complete). Only the customer confirmation and session ending are stubbed.
 *
 * Fails, never skips, without a disposable local database.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { supabaseOverPg, type RpcOverride } from './helpers/supabase-over-pg';
import { pool, q, as } from './fixtures/late-payment-world';

if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(process.env.TEST_DATABASE_URL || 'x://none').hostname)) {
  throw new Error('Disposable local PostgreSQL required');
}

const h = vi.hoisted(() => ({ sentry: [] as string[] }));
vi.mock('@sentry/nextjs', () => ({ captureException: (e: unknown) => { h.sentry.push(String(e)); }, captureMessage: vi.fn() }));
vi.mock('@/lib/logger', () => {
  const quiet = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
  return { logger: { ...quiet, withContext: () => quiet } };
});
vi.mock('@/lib/observability/report-failure', () => ({ reportFailure: vi.fn() }));
// The v0 fee path reads its rates through loadPlatformSettings → createServiceClient. Without this the
// service client could not be built here, so the fee silently came from the hard-coded PRICING_TIERS
// fallback instead of the platform_settings row this test sets below (found when that fallback moved to
// the 2026-12-29 decision, #1646). Point it at the same disposable database, so the fee is read from config.
vi.mock('@/lib/supabase/service', async () => {
  const { supabaseOverPg: over } = await import('./helpers/supabase-over-pg');
  const { pool: db } = await import('./fixtures/late-payment-world');
  return { createServiceClient: () => over(db) };
});
vi.mock('@/lib/payments/session-terminalization', () => ({ terminalizeOriginatingSession: async () => ({ status: 'no_origin' }) }));
vi.mock('@/lib/waitlist/auto-notify', () => ({ markWaitlistConverted: vi.fn() }));
vi.mock('@/lib/payments/stale-transfers', () => ({ supersedeUnusedTransfers: vi.fn() }));
vi.mock('@/lib/payments/ticket-business-state', () => ({ ensurePaidTicketState: async () => ({ success: true, outcome: 'not_ticket' }) }));
const automation = vi.hoisted(() => ({ calls: [] as unknown[] }));
vi.mock('@/lib/bot/automation/rules-engine', () => ({ evaluateRules: (...a: unknown[]) => { automation.calls.push(a); } }));

import { authorizeAndFinalize, type VerifiedPaymentResult } from '@/lib/payments/authority';
import { processSuccessfulPayment } from '@/lib/payments/process-success';
import { reconcilePayment } from '@/lib/payments/reconcile';

type Row = Record<string, any>;
const confirmations: string[] = [];
const owner = randomUUID();

beforeAll(async () => {
  await q(`ALTER TABLE auth.users DISABLE TRIGGER ALL;
    INSERT INTO auth.users (id, raw_app_meta_data) VALUES ('${owner}', '{}'::jsonb) ON CONFLICT DO NOTHING;
    ALTER TABLE auth.users ENABLE TRIGGER ALL;
    INSERT INTO public.profiles (id, first_name, last_name, email) VALUES ('${owner}', 'L2', 'Owner', 'l2-${owner}@test.local') ON CONFLICT DO NOTHING;`);
  // Test-set config rates (non-zero for every tier, so the golden test can show the trial never waives a
  // fee). The live decision since 2026-12-29 is Pro and Premium 0% (#1646); these are the config this
  // test reads, not the live rates.
  await q(`UPDATE public.platform_settings SET value = value
      || jsonb_build_object('free', COALESCE(value->'free', '{}'::jsonb) || '{"feePercentage": 3, "feeFlat": 0}')
      || jsonb_build_object('growth', COALESCE(value->'growth', '{}'::jsonb) || '{"feePercentage": 1.5, "feeFlat": 0}')
      || jsonb_build_object('business', COALESCE(value->'business', '{}'::jsonb) || '{"feePercentage": 1, "feeFlat": 0}')
    WHERE key = 'pricing_tiers'`);
});
afterAll(async () => { await pool.end(); });

async function shop(tier = 'free', o: { trial?: boolean } = {}): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO public.businesses (id, owner_id, name, slug, address, city, phone, status, subscription_tier, country_code, payout_mode, trial_ends_at)
    VALUES ($1::uuid, $2, 'L2 shop', 'l2-' || $1::text, '1 St', 'Lagos', '+2348000000607', 'active', $3, 'NG', 'platform_managed', $4)`,
  [id, owner, tier, o.trial ? new Date(Date.now() + 7 * 864e5).toISOString() : null]);
  return id;
}

async function order(biz: string, status = 'pending', o: { balance?: number } = {}): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO public.orders (id, business_id, user_id, status, reference_code, total_amount, balance_amount)
    VALUES ($1, $2, $3, $4::order_status, $5, 100, $6)`,
  [id, biz, owner, status, 'L2' + id.replace(/-/g, '').slice(0, 9), o.balance ?? 0]);
  return id;
}

type Route = 'held' | 'split' | 'own';
const META: Record<Route, Row> = {
  held: { payment_origin: 'platform' },
  split: { payment_origin: 'platform', provider_split: 'paystack_subaccount' },
  own: { payment_origin: 'byo' },
};

async function payment(biz: string, o: { orderId?: string | null; bookingId?: string; amount?: number; route?: Route; status?: string } = {}): Promise<Row> {
  const id = randomUUID();
  const [row] = await q(`INSERT INTO public.payments (id, business_id, amount, currency, gateway, gateway_reference, status, order_id, booking_id, metadata)
    VALUES ($1::uuid, $2, $3, 'NGN', 'paystack', 'l2-' || $1::text, $4::payment_status, $5, $6, $7::jsonb) RETURNING *`,
  [id, biz, o.amount ?? 100, o.status ?? 'pending', o.orderId ?? null, o.bookingId ?? null, JSON.stringify(META[o.route ?? 'held'])]);
  return row;
}

const verified = (p: Row): VerifiedPaymentResult => ({
  provider: 'paystack', waaiioReference: p.gateway_reference, providerTransactionId: 'txn_' + p.id.slice(0, 8),
  amount: Number(p.amount), currency: 'NGN', paymentMethod: 'card', providerStatus: 'success', verifiedAt: new Date().toISOString(),
});

function client(overrides?: RpcOverride): SupabaseClient { return supabaseOverPg(pool, { overrides }); }

async function finalize(p: Row, sb = client()) {
  return authorizeAndFinalize(sb, verified(p), (s, pay) => processSuccessfulPayment(s, pay as never),
    async (_s, pay) => { confirmations.push(pay.id); return { status: 'completed' } as never; },
    { detectedVia: 'webhook' });
}

const state = async (paymentId: string, orderId: string | null) => {
  const [pay] = await q(`SELECT status::text, gateway_status, finalization_claim_token, finalization_processing_at, finalization_completed_at
    FROM public.payments WHERE id = $1`, [paymentId]);
  const fees = await q(`SELECT * FROM public.platform_fees WHERE payment_id = $1`, [paymentId]);
  const [rec] = await q(`SELECT * FROM public.late_payments WHERE payment_id = $1`, [paymentId]);
  const markers = orderId ? await q(`SELECT payment_id, reservation_class FROM public.order_stock_applications WHERE order_id = $1`, [orderId]) : [];
  const [ord] = orderId ? await q(`SELECT status::text, payment_id FROM public.orders WHERE id = $1`, [orderId]) : [undefined];
  const spends = await q(`SELECT 1 FROM public.order_spend_applications WHERE payment_id = $1`, [paymentId]).catch(() => []);
  return { pay, fees, rec, markers, ord, spends };
};

/** A dashboard cancel: lock the order and cancel it unless stock is committed. */
async function dashboardCancel(orderId: string): Promise<void> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SELECT id FROM public.orders WHERE id = $1 FOR UPDATE`, [orderId]);
    // A new statement, so its snapshot sees a marker committed while this waited for the lock.
    await c.query(`UPDATE public.orders SET status = 'cancelled', updated_at = now() WHERE id = $1
      AND NOT EXISTS (SELECT 1 FROM public.order_stock_applications WHERE order_id = $1 AND reservation_class = 'committed')`, [orderId]);
    await c.query('COMMIT');
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}

describe('S15: a normal online order payment', () => {
  it('stock first, then the fee and the later effects; completed and confirmed', async () => {
    const s = await shop(); const o = await order(s); const p = await payment(s, { orderId: o });
    const before = automation.calls.length;
    const r = await finalize(p);
    expect(r.status).toBe('completed');
    const st = await state(p.id, o);
    expect(st.pay).toMatchObject({ status: 'success', finalization_claim_token: null });
    expect(st.pay.finalization_completed_at).not.toBeNull();
    expect(st.markers).toEqual([{ payment_id: p.id, reservation_class: 'committed' }]);
    expect(st.ord).toEqual({ status: 'confirmed', payment_id: p.id });
    expect(st.fees.map(f => [f.order_id, f.transaction_amount, f.fee_percentage, f.fee_total, f.is_direct_transfer])).toEqual([[o, 100, 3, 3, false]]);
    expect(st.rec).toBeUndefined();
    expect(automation.calls.length).toBe(before + 1);
    // Repeated webhook / return page: one fee row, no record.
    expect(['completed', 'already_completed']).toContain((await finalize(p)).status);
    expect((await state(p.id, o)).fees).toHaveLength(1);
  });
});

describe('S1 / F12 / F14: cancelled before the payment arrived (Stage 1)', () => {
  it('the payment is closed and recorded once; nothing of a sale; repeats answer the same record', async () => {
    const s = await shop(); const o = await order(s, 'cancelled'); const p = await payment(s, { orderId: o });
    const before = automation.calls.length;
    const r = await finalize(p);
    expect(r).toMatchObject({ status: 'late_payment', retryable: false, latePayment: { kind: 'late', reason: 'order_closed' } });
    expect(r.stages.providerPaid).toBe(false);
    const st = await state(p.id, o);
    expect(st.pay.status).toBe('failed');
    expect(st.fees).toEqual([]);
    expect(st.markers).toEqual([]);
    expect(st.ord.status).toBe('cancelled');
    expect(st.rec).toMatchObject({ kind: 'late', reason: 'order_closed', custody: 'waaiio_held', detected_via: 'webhook', provider_transaction_id: 'txn_' + p.id.slice(0, 8) });
    expect(automation.calls.length).toBe(before);
    // F12: webhook again, return page, job: the same single record; S15d ends retries.
    const again = await finalize(p);
    expect(again).toMatchObject({ status: 'late_payment', latePayment: { kind: 'late', recordId: st.rec.id } });
    const viaJob = await reconcilePayment(client(), p.id, 'cron');
    expect(viaJob).toMatchObject({ providerOutcome: 'skipped', acknowledgeSuccess: true, lifecycle: { status: 'late_payment', latePayment: { recordId: st.rec.id } } });
    expect(await q(`SELECT count(*)::int AS n FROM public.late_payments WHERE payment_id = $1`, [p.id])).toEqual([{ n: 1 }]);
    expect(confirmations).not.toContain(p.id);
  });
});

describe('S15a: cancelled between Stage 1 and Stage 2', () => {
  it('Stage 2 moves success → failed, clears the claim and records it; no fee, spend, promo or automation', async () => {
    const s = await shop(); const o = await order(s); const p = await payment(s, { orderId: o });
    const before = automation.calls.length;
    // Cancel exactly after Stage 1 marked the payment paid: at the first Stage 2 rpc.
    const sb = client(async name => {
      if (name === 'claim_payment_finalization') await dashboardCancel(o);
      return undefined;
    });
    const r = await finalize(p, sb);
    expect(r).toMatchObject({ status: 'late_payment', retryable: false, latePayment: { kind: 'late', reason: 'order_closed' } });
    const st = await state(p.id, o);
    expect(st.pay).toMatchObject({ status: 'failed', gateway_status: 'late_payment_recorded', finalization_claim_token: null, finalization_processing_at: null });
    expect(st.fees).toEqual([]);
    expect(st.spends).toEqual([]);
    expect(st.markers).toEqual([]);
    expect(st.rec).toMatchObject({ kind: 'late', reason: 'order_closed', detected_via: 'stage2', waaiio_share_taken: null });
    expect(automation.calls.length).toBe(before);
    expect(confirmations).not.toContain(p.id);
    // S15d: the job and a redelivery leave it alone.
    expect((await reconcilePayment(client(), p.id, 'cron')).lifecycle?.status).toBe('late_payment');
    expect((await finalize(p)).latePayment?.recordId).toBe(st.rec.id);
  });

  it('Q6: another payment already won the order (payment_conflict) → late, paid online; the winner keeps its fee', async () => {
    const s = await shop(); const o = await order(s);
    const first = await payment(s, { orderId: o });
    expect((await finalize(first)).status).toBe('completed');
    const second = await payment(s, { orderId: o });
    const r = await finalize(second);
    expect(r.status).toBe('late_payment');
    expect(r.latePayment?.kind).toBe('late');
    const st = await state(second.id, o);
    expect(st.fees).toEqual([]);
    expect(st.rec.reason).toMatch(/^paid_online$|^stage2_refused$/);
    expect((await state(first.id, o)).fees).toHaveLength(1);
  });
});

describe('S15c: a real sale is never closed', () => {
  it('crash after stock, then a cancel: internal review, payment stays success, claim released, no second fee', async () => {
    const s = await shop(); const o = await order(s); const p = await payment(s, { orderId: o });
    // First attempt: stock applies, then the fee step crashes (simulated by a thrown rpc after stock).
    let crashed = false;
    const crashing = client(async name => {
      if (name === 'finalize_promo_reservation' && !crashed) { crashed = true; throw new Error('crash after stock'); }
      return undefined;
    });
    const first = await finalize(p, crashing);
    expect(first.status).toBe('retryable_failed');
    expect((await state(p.id, o)).markers).toEqual([{ payment_id: p.id, reservation_class: 'committed' }]);
    // The shop then cancels anyway (staff override outside the dashboard check).
    await q(`UPDATE public.orders SET status = 'cancelled' WHERE id = $1`, [o]);
    const r = await finalize(p);
    expect(r).toMatchObject({ status: 'late_payment', latePayment: { kind: 'internal_review' } });
    expect(r.stages.providerPaid).toBe(true);
    const st = await state(p.id, o);
    expect(st.pay.status).toBe('success');
    expect(st.pay.finalization_claim_token).toBeNull();
    expect(st.rec).toMatchObject({ kind: 'internal_review' });
    // S15d: an internal review is not retried either.
    expect((await reconcilePayment(client(), p.id, 'cron')).lifecycle?.status).toBe('late_payment');
  });

  it('each S15c stock answer adds one internal review instead of endless retries', async () => {
    for (const reason of ['order_not_found', 'payment_order_mismatch', 'payment_not_successful', 'committed_no_winner']) {
      const s = await shop(); const o = await order(s); const p = await payment(s, { orderId: o, status: 'success' });
      const [{ r: claim }] = await q(`SELECT public.claim_payment_finalization($1) AS r`, [p.id]);
      expect(claim.claimed).toBe(true);
      const out = await as('service_role', `SELECT public.svc_record_order_payment_stage2($1, $2, $3, 'waaiio_held', '{}'::jsonb, 't', 1.5) AS r`,
        [p.id, claim.claim_token, reason]);
      expect(out.ok).toBe(true);
      expect((out as Row).rows[0].r).toMatchObject({ outcome: 'internal_review' });
      expect((await state(p.id, o)).pay.status).toBe('success');
    }
  });

  it('a stale claim token writes nothing (claim_not_held)', async () => {
    const s = await shop(); const o = await order(s, 'cancelled'); const p = await payment(s, { orderId: o, status: 'success' });
    await q(`SELECT public.claim_payment_finalization($1)`, [p.id]);
    const out = await as('service_role', `SELECT public.svc_record_order_payment_stage2($1, $2, 'order_cancelled', 'waaiio_held', '{}'::jsonb, NULL, NULL) AS r`,
      [p.id, randomUUID()]);
    expect((out as Row).rows[0].r).toEqual({ outcome: 'claim_not_held' });
    const st = await state(p.id, o);
    expect(st.pay.status).toBe('success');
    expect(st.rec).toBeUndefined();
  });
});

describe('S15: database error at the stock step', () => {
  it('nothing written, retryable; the next delivery finishes it with one fee row', async () => {
    const s = await shop(); const o = await order(s); const p = await payment(s, { orderId: o });
    const failing = client(name => (name === 'apply_order_stock_once' ? { data: null, error: { code: '57014', message: 'canceling statement' } } : undefined));
    const r = await finalize(p, failing);
    expect(r).toMatchObject({ status: 'retryable_failed', reason: 'critical_effects_failed' });
    let st = await state(p.id, o);
    expect(st.fees).toEqual([]);
    expect(st.markers).toEqual([]);
    expect(st.rec).toBeUndefined();
    expect(st.pay.finalization_claim_token).toBeNull();
    expect((await finalize(p)).status).toBe('completed');
    st = await state(p.id, o);
    expect(st.fees).toHaveLength(1);
  });

  it('a Stage 2 recording failure is answered retryable to the provider (S10) and writes nothing', async () => {
    const s = await shop(); const o = await order(s); const p = await payment(s, { orderId: o });
    const sb = client(async name => {
      if (name === 'claim_payment_finalization') await dashboardCancel(o);
      if (name === 'svc_record_order_payment_stage2') return { data: null, error: { code: '40P01', message: 'deadlock detected' } };
      return undefined;
    });
    const r = await finalize(p, sb);
    expect(r).toMatchObject({ status: 'retryable_failed', reason: 'late_payment_recording_failed' });
    const st = await state(p.id, o);
    expect(st.rec).toBeUndefined();
    expect(st.fees).toEqual([]);
    expect(st.pay.status).toBe('success');
    // Redelivery records it.
    expect((await finalize(p)).status).toBe('late_payment');
  });
});

describe('P7 / S2: a balance payment on a live order keeps today\'s result and its own fee row (per-payment fee, #1261 / M586)', () => {
  it('stock refuses (payment_conflict); no record; the balance keeps its own fee row', async () => {
    const s = await shop(); const o = await order(s, 'pending', { balance: 40 });
    const deposit = await payment(s, { orderId: o, amount: 60 });
    expect((await finalize(deposit)).status).toBe('completed');
    const balance = await payment(s, { orderId: o, amount: 40 });
    const r = await finalize(balance);
    expect(r.status).toBe('retryable_failed');
    const st = await state(balance.id, o);
    expect(st.rec).toBeUndefined();
    expect(st.fees.map((f: Row) => [Number(f.transaction_amount), Number(f.fee_total)])).toEqual([[40, 1.2]]);
    expect(st.pay.status).toBe('success');
    // A retry never writes a second fee row.
    await finalize(balance);
    expect((await state(balance.id, o)).fees).toHaveLength(1);
  });

  it.each(['held', 'split', 'own'] as const)('%s route: deposit + balance with the real apply_order_stock_once → two fee rows, and the payout figures count both', async route => {
    const s = await shop(); const o = await order(s, 'pending', { balance: 40 });
    const deposit = await payment(s, { orderId: o, amount: 60, route });
    expect((await finalize(deposit)).status).toBe('completed');
    const balance = await payment(s, { orderId: o, amount: 40, route });
    await finalize(balance);
    const fees = await q(`SELECT payment_id, transaction_amount::numeric AS amount, fee_total::numeric AS fee FROM public.platform_fees
      WHERE order_id = $1 ORDER BY transaction_amount DESC`, [o]);
    expect(fees.map((f: Row) => [f.payment_id, Number(f.amount), Number(f.fee)])).toEqual([[deposit.id, 60, 1.8], [balance.id, 40, 1.2]]);
    const [{ f }] = await q(`SELECT private.payout_figures($1, 'NGN') AS f`, [s]);
    // Waaiio-held: both sales owed to the shop less both fees (100 - 3 = 97); merchant-connected: nothing to settle.
    expect([Number(f.sales), Number(f.platform_fees), Number(f.owed_now)]).toEqual(route === 'held' ? [100, 3, 97] : [0, 0, 0]);
  });
});

describe('S15 race: dashboard cancel against Stage 2, 100 runs', () => {
  it('never a fee on an order the payment was not applied to; exactly one of sale or record', async () => {
    const s = await shop();
    let sales = 0, records = 0;
    for (let i = 0; i < 100; i++) {
      const o = await order(s); const p = await payment(s, { orderId: o, amount: 100 + i });
      await Promise.all([finalize(p), new Promise(r => setTimeout(r, i % 7)).then(() => dashboardCancel(o))]);
      const st = await state(p.id, o);
      const applied = st.markers.some(m => m.payment_id === p.id && m.reservation_class === 'committed');
      expect(st.fees.length).toBe(applied ? 1 : 0);
      expect(Boolean(st.rec)).toBe(!applied);
      if (applied) { sales++; expect(st.ord.status).toBe('confirmed'); expect(st.pay.status).toBe('success'); }
      else { records++; expect(st.ord.status).toBe('cancelled'); expect(st.pay.status).toBe('failed'); }
    }
    expect(sales + records).toBe(100);
  }, 120_000);
});

describe('golden: the fee row is the one the unchanged booking path writes', () => {
  const tiers: Array<[string, boolean]> = [['free', false], ['growth', false], ['business', false], ['free', true], ['growth', true]];
  for (const route of ['held', 'split', 'own'] as const) {
    for (const [tier, trial] of tiers) {
      it(`${route} route, ${tier}${trial ? ' in trial' : ''}`, async () => {
        const s = await shop(tier, { trial });
        const o = await order(s);
        const op = await payment(s, { orderId: o, route, amount: 250 });
        expect((await finalize(op)).status).toBe('completed');
        const bookingId = randomUUID();
        await q(`INSERT INTO public.bookings (id, reference_code, business_id, user_id, date, time, party_size, status, deposit_amount, deposit_status, total_amount)
          VALUES ($1, $4, $2, $3, current_date + 7, '12:00', 2, 'pending', 250, 'pending', 250)`, [bookingId, s, owner, 'G' + bookingId.slice(0, 8)]);
        const bp = await payment(s, { bookingId, route, amount: 250, status: 'success' });
        // The twin booking has no customer, so only its spend step refuses; its fee row is written as always.
        expect(await processSuccessfulPayment(client(), bp as never)).toEqual({ criticalSuccess: false, errors: ['booking_spend_rejected:no_customer_phone'] });
        const pick = (f: Row) => [f.transaction_amount, f.fee_percentage, f.fee_flat, f.fee_total, f.tier, f.is_direct_transfer];
        const [orderFee] = (await state(op.id, o)).fees;
        const [bookingFee] = await q(`SELECT * FROM public.platform_fees WHERE payment_id = $1`, [bp.id]);
        expect(orderFee).toBeDefined();
        expect(pick(orderFee)).toEqual(pick(bookingFee));
        expect(Number(orderFee.fee_total)).toBeGreaterThan(0); // the trial never waives the fee
        expect(orderFee.is_direct_transfer).toBe(route !== 'held');
      });
    }
  }
});
