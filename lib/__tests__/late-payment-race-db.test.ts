/**
 * Late payment part 2 (L2), S8 races on real PostgreSQL (separate sessions):
 * the payment path (real authorizeAndFinalize → Stage 1 → claim → stock →
 * Stage 2) against the dashboard cancel, the stale-order cleanup and the
 * bank-transfer confirm (the 5-argument overload the dashboard route calls, retried
 * on deadlock as S8 requires); and webhook + return page together
 * on a normal order. Lock order is order → payment everywhere, so every pair
 * ends in exactly one result, never a fee on an order the payment did not win.
 *
 * Fails, never skips, without a disposable local database.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { supabaseOverPg } from './helpers/supabase-over-pg';
import { pool, q } from './fixtures/late-payment-world';
import { rpcWithLockRetry } from '@/lib/payments/late-payment-record';

if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(process.env.TEST_DATABASE_URL || 'x://none').hostname)) {
  throw new Error('Disposable local PostgreSQL required');
}

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('@/lib/logger', () => {
  const quiet = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
  return { logger: { ...quiet, withContext: () => quiet } };
});
vi.mock('@/lib/observability/report-failure', () => ({ reportFailure: vi.fn() }));
vi.mock('@/lib/payments/session-terminalization', () => ({ terminalizeOriginatingSession: async () => ({ status: 'no_origin' }) }));
vi.mock('@/lib/waitlist/auto-notify', () => ({ markWaitlistConverted: vi.fn() }));
vi.mock('@/lib/payments/stale-transfers', () => ({ supersedeUnusedTransfers: vi.fn() }));
vi.mock('@/lib/payments/ticket-business-state', () => ({ ensurePaidTicketState: async () => ({ success: true, outcome: 'not_ticket' }) }));
vi.mock('@/lib/bot/automation/rules-engine', () => ({ evaluateRules: vi.fn() }));

import { authorizeAndFinalize } from '@/lib/payments/authority';
import { processSuccessfulPayment } from '@/lib/payments/process-success';

type Row = Record<string, any>;
const owner = randomUUID();
let biz = '';

beforeAll(async () => {
  await q(`ALTER TABLE auth.users DISABLE TRIGGER ALL;
    INSERT INTO auth.users (id, raw_app_meta_data) VALUES ('${owner}', '{}'::jsonb) ON CONFLICT DO NOTHING;
    ALTER TABLE auth.users ENABLE TRIGGER ALL;
    INSERT INTO public.profiles (id, first_name, last_name, email) VALUES ('${owner}', 'L2', 'Race', 'l2race-${owner}@test.local') ON CONFLICT DO NOTHING;`);
  biz = randomUUID();
  await q(`INSERT INTO public.businesses (id, owner_id, name, slug, address, city, phone, status, subscription_tier, country_code, payout_mode)
    VALUES ($1::uuid, $2, 'L2 race', 'l2race-' || $1::text, '1 St', 'Lagos', '+2348000000607', 'active', 'free', 'NG', 'platform_managed')`, [biz, owner]);
});
afterAll(async () => { await pool.end(); });

async function order(o: { old?: boolean } = {}): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO public.orders (id, business_id, user_id, status, reference_code, total_amount, created_at)
    VALUES ($1, $2, $3, 'pending', $4, 100, now() - $5::interval)`,
  [id, biz, owner, 'R' + id.replace(/-/g, '').slice(0, 9), o.old ? '72 hours' : '0 seconds']);
  return id;
}
async function payment(orderId: string): Promise<Row> {
  const id = randomUUID();
  // Version 0, as new payments are stored (the legacy cutover adoption is not under test).
  const [row] = await q(`INSERT INTO public.payments (id, business_id, amount, currency, gateway, gateway_reference, status, order_id, metadata, payment_authority_version)
    VALUES ($1::uuid, $2, 100, 'NGN', 'paystack', 'race-' || $1::text, 'pending', $3, '{"payment_origin":"platform"}', 0) RETURNING *`,
  [id, biz, orderId]);
  return row;
}
const finalize = (p: Row, source: 'webhook' | 'return_page' = 'webhook') => authorizeAndFinalize(supabaseOverPg(pool),
  { provider: 'paystack', waaiioReference: p.gateway_reference, providerTransactionId: 't', amount: 100, currency: 'NGN',
    paymentMethod: 'card', providerStatus: 'success', verifiedAt: new Date().toISOString() },
  (s, pay) => processSuccessfulPayment(s, pay as never), async () => ({ status: 'completed' }) as never, { detectedVia: source });

async function outcome(p: Row, orderId: string) {
  const [pay] = await q(`SELECT status::text FROM public.payments WHERE id = $1`, [p.id]);
  const [ord] = await q(`SELECT status::text, payment_id FROM public.orders WHERE id = $1`, [orderId]);
  const fees = await q(`SELECT 1 FROM public.platform_fees WHERE payment_id = $1`, [p.id]);
  const recs = await q(`SELECT kind, reason FROM public.late_payments WHERE payment_id = $1`, [p.id]);
  const [marker] = await q(`SELECT payment_id, reservation_class FROM public.order_stock_applications WHERE order_id = $1`, [orderId]);
  return { pay: pay.status, ord, fees: fees.length, recs, marker };
}
/** A dashboard cancel: lock the order, then (new snapshot) cancel it unless stock is committed. */
async function dashboardCancel(orderId: string): Promise<void> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SELECT id FROM public.orders WHERE id = $1 FOR UPDATE`, [orderId]);
    await c.query(`UPDATE public.orders SET status = 'cancelled', updated_at = now() WHERE id = $1
      AND NOT EXISTS (SELECT 1 FROM public.order_stock_applications WHERE order_id = $1 AND reservation_class = 'committed')`, [orderId]);
    await c.query('COMMIT');
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
const jitter = (i: number) => new Promise(r => setTimeout(r, i % 9));

/** Payment applied ⇔ one fee row, no record; not applied ⇔ no fee row, one late record, payment closed. */
function expectExactlyOneResult(o: Awaited<ReturnType<typeof outcome>>, paymentId: string) {
  const applied = o.marker?.payment_id === paymentId && o.marker?.reservation_class === 'committed';
  expect(o.fees).toBe(applied ? 1 : 0);
  expect(o.recs.length).toBe(applied ? 0 : 1);
  if (applied) expect([o.pay, o.ord.status]).toEqual(['success', 'confirmed']);
  else expect([o.pay, o.recs[0].kind]).toEqual(['failed', 'late']);
  return applied;
}

describe('S8: payment vs the dashboard cancel', () => {
  it('40 runs: one result each', async () => {
    const seen = new Set<boolean>();
    for (let i = 0; i < 40; i++) {
      const o = await order(); const p = await payment(o);
      await Promise.all([finalize(p), jitter(i).then(() => dashboardCancel(o))]);
      seen.add(expectExactlyOneResult(await outcome(p, o), p.id));
    }
    expect(seen.size).toBeGreaterThanOrEqual(1);
  }, 120_000);
});

describe('S8: payment vs the stale-order cleanup (cancel_stale_order_atomic)', () => {
  it('40 runs: one result each; the cleanup never cancels an order the payment won', async () => {
    for (let i = 0; i < 40; i++) {
      const o = await order({ old: true }); const p = await payment(o);
      const [, cleanup] = await Promise.all([finalize(p), jitter(i).then(() => q(`SELECT public.cancel_stale_order_atomic($1) AS r`, [o]))]);
      const res = await outcome(p, o);
      const applied = expectExactlyOneResult(res, p.id);
      if (applied) expect(cleanup[0].r.cancelled).not.toBe(true);
    }
  }, 120_000);
});

describe('S8: payment vs the bank-transfer confirm (the route\'s 5-argument overload, retried on deadlock)', () => {
  for (const approve of [true, false]) {
    it(`5-argument confirm_order_transfer_atomic (approve_fulfillment ${approve}), 25 runs`, async () => {
      for (let i = 0; i < 25; i++) {
        const o = await order(); const p = await payment(o);
        const expires = new Date(Date.now() + 3600e3).toISOString();
        await q(`INSERT INTO public.order_stock_applications (order_id, item_count, reservation_class, expires_at) VALUES ($1, 0, 'bank_transfer', $2)`, [o, expires]);
        const [{ id: transfer }] = await q(`INSERT INTO public.pending_transfers (business_id, order_id, customer_phone, expected_amount, currency, reference_code, status, expires_at)
          VALUES ($1, $2, '+2348000000001', 10000, 'NGN', $3, 'pending', $4) RETURNING id`, [biz, o, 'T' + o.slice(0, 8), expires]);
        // As the dashboard route calls it: retried on deadlock (S8).
        const confirm = () => rpcWithLockRetry(supabaseOverPg(pool), 'confirm_order_transfer_atomic',
          { p_transfer_id: transfer, p_order_id: o, p_business_id: biz, p_confirmed_by: owner, p_approve_fulfillment: approve });
        const [life, answer] = await Promise.all([finalize(p), jitter(i).then(confirm)]);
        expect(answer.error).toBeNull();
        const confirmed = answer.data as Row;
        // A retryable answer is redelivered by the provider (S10); nothing may be lost.
        if (life.retryable) await finalize(p);
        const res = await outcome(p, o);
        const applied = expectExactlyOneResult(res, p.id);
        // Never both: if the transfer confirmed the order, the online payment is the late one.
        if (confirmed.confirmed === true) {
          expect(applied).toBe(false);
          expect(res.recs[0].reason).toBe('paid_by_transfer');
        }
      }
    }, 120_000);
  }
});

describe('S8: webhook and return page on a normal order at the same time', () => {
  it('30 runs: one fee row, no record, payment success', async () => {
    for (let i = 0; i < 30; i++) {
      const o = await order(); const p = await payment(o);
      const results = await Promise.all([finalize(p, 'webhook'), finalize(p, 'return_page')]);
      expect(results.some(r => r.status === 'completed')).toBe(true);
      for (const r of results) expect(r.status).not.toBe('late_payment');
      const res = await outcome(p, o);
      expect([res.pay, res.ord.status, res.fees, res.recs.length]).toEqual(['success', 'confirmed', 1, 0]);
    }
  }, 120_000);
});

describe('S8: two Stage-1 finalizes racing on one already-cancelled order', () => {
  it('30 runs: exactly one late record (never two), no fee', async () => {
    for (let i = 0; i < 30; i++) {
      const o = await order(); const p = await payment(o);
      await q(`UPDATE public.orders SET status = 'cancelled', updated_at = now() WHERE id = $1`, [o]);
      // Two Stage-1 finalizes at once on the same payment of a closed order. The order→payment
      // FOR UPDATE lock serialises them: the first writes the one late record, the second takes
      // the lock after it commits, sees the record (already_recorded) and writes nothing more —
      // so there is exactly one late record and never a fee, whichever call wins the lock first.
      const results = await Promise.all([finalize(p, 'webhook'), finalize(p, 'return_page')]);
      for (const r of results) expect(r.status).not.toBe('completed');
      const res = await outcome(p, o);
      expect(expectExactlyOneResult(res, p.id)).toBe(false); // not applied: one late record, payment failed
      expect(res.recs[0].reason).toBe('order_closed');
    }
  }, 120_000);
});
