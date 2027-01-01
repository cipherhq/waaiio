/**
 * Scan to Pay fee and settlement — real PostgreSQL with every migration replayed (#1760 r6 S4b-d).
 *
 * The real authorizeAndFinalize → real processSuccessfulPayment → real recordPlatformFee run over a
 * minimal Supabase client on SQL; every rpc is the real database function. Only the customer
 * confirmation and session ending are stubbed. Payments are written as the pay-link route writes
 * them (no linked entity; metadata.payment_link_id plus the route's routing evidence).
 *
 * Proves, for both custody routes (docs/MERCHANT_PAYMENT_CUSTODY_POLICY.md):
 * - Waaiio-held: one fee row, is_direct_transfer = false, counted in the payout figures (sale, fee);
 * - merchant-connected (Paystack subaccount split, own key, Connect): one fee row with
 *   is_direct_transfer = true, never counted as money Waaiio owes;
 * - direct split: no fee row (the provider already took it);
 * - the fee follows the plan (Starter, Pro, Premium) and the trial never waives it;
 * - repeated and concurrent finalization give one fee row; a payment with no business is a
 *   critical error and writes nothing; an entity payment that carries a link id is not charged twice;
 * - a refund waiting for approval is held back from what Waaiio owes;
 * - cross-business: the fee is the payment's own shop's, another shop's figures are untouched,
 *   and a shop owner reads only their own Scan to Pay payments.
 *
 * Rates here are test config, not the live figures. Fails, never skips, without a disposable local database.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { supabaseOverPg } from './helpers/supabase-over-pg';
import { pool, q, as } from './fixtures/late-payment-world';

if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(process.env.TEST_DATABASE_URL || 'x://none').hostname)) {
  throw new Error('Disposable local PostgreSQL required');
}

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('@/lib/logger', () => {
  const quiet = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
  return { logger: { ...quiet, withContext: () => quiet } };
});
vi.mock('@/lib/observability/report-failure', () => ({ reportFailure: vi.fn() }));
// The fee reads its rates through loadPlatformSettings → createServiceClient: point it at this database.
vi.mock('@/lib/supabase/service', async () => {
  const { supabaseOverPg: over } = await import('./helpers/supabase-over-pg');
  const { pool: db } = await import('./fixtures/late-payment-world');
  return { createServiceClient: () => over(db) };
});
vi.mock('@/lib/payments/session-terminalization', () => ({ terminalizeOriginatingSession: async () => ({ status: 'no_origin' }) }));
vi.mock('@/lib/waitlist/auto-notify', () => ({ markWaitlistConverted: vi.fn() }));
vi.mock('@/lib/payments/stale-transfers', () => ({ supersedeUnusedTransfers: vi.fn() }));
vi.mock('@/lib/payments/ticket-business-state', () => ({ ensurePaidTicketState: async () => ({ success: true, outcome: 'not_ticket' }) }));
vi.mock('@/lib/bot/automation/rules-engine', () => ({ evaluateRules: vi.fn() }));

import { authorizeAndFinalize, type VerifiedPaymentResult } from '@/lib/payments/authority';
import { processSuccessfulPayment } from '@/lib/payments/process-success';
import type { LateDetectedVia } from '@/lib/payments/late-payment-record';

type Row = Record<string, any>;
const owner = randomUUID();
const otherOwner = randomUUID();

beforeAll(async () => {
  for (const [id, tag] of [[owner, 'a'], [otherOwner, 'b']]) {
    await q(`ALTER TABLE auth.users DISABLE TRIGGER ALL;
      INSERT INTO auth.users (id, raw_app_meta_data) VALUES ('${id}', '{}'::jsonb) ON CONFLICT DO NOTHING;
      ALTER TABLE auth.users ENABLE TRIGGER ALL;
      INSERT INTO public.profiles (id, first_name, last_name, email) VALUES ('${id}', 'S2P', 'Owner', 's2p-${tag}-${id}@test.local') ON CONFLICT DO NOTHING;`);
  }
  // Test config in the shape of the Owner's model (Starter charges; Pro and Premium 0%). Synthetic rates.
  await q(`UPDATE public.platform_settings SET value = value
      || jsonb_build_object('free', COALESCE(value->'free', '{}'::jsonb) || '{"feePercentage": 3, "feeFlat": 0}')
      || jsonb_build_object('growth', COALESCE(value->'growth', '{}'::jsonb) || '{"feePercentage": 0, "feeFlat": 0}')
      || jsonb_build_object('business', COALESCE(value->'business', '{}'::jsonb) || '{"feePercentage": 0, "feeFlat": 0}')
    WHERE key = 'pricing_tiers'`);
});
afterAll(async () => { await pool.end(); });

async function shop(o: { tier?: string; trial?: boolean; mode?: string; ownerId?: string } = {}): Promise<{ biz: string; link: string }> {
  const biz = randomUUID();
  await q(`INSERT INTO public.businesses (id, owner_id, name, slug, address, city, phone, status, subscription_tier, country_code, payout_mode, trial_ends_at)
    VALUES ($1::uuid, $2, 'S2P shop', 's2p-' || $1::text, '1 St', 'Lagos', '+2348000000721', 'active', $3, 'NG', $4, $5)`,
  [biz, o.ownerId ?? owner, o.tier ?? 'free', o.mode ?? 'platform_managed', o.trial ? new Date(Date.now() + 7 * 864e5).toISOString() : null]);
  const [{ id: link }] = await q(`INSERT INTO public.payment_links (business_id, title) VALUES ($1, 'Counter') RETURNING id`, [biz]);
  return { biz, link };
}

type Route = 'held' | 'split' | 'own' | 'connect' | 'direct_split';
const ROUTE_META: Record<Route, Row> = {
  held: { payment_origin: 'platform' },
  split: { payment_origin: 'platform', provider_split: 'paystack_subaccount', provider_connection_id: 'payout-1' },
  own: { payment_origin: 'byo', byo: true },
  connect: { payment_origin: 'connect', connect: true, connect_account_id: 'connect-acct-1' },
  direct_split: { payment_origin: 'platform', provider_split: 'paystack_subaccount' },
};

async function scanPayment(s: { biz: string | null; link: string }, o: { route?: Route; amount?: number; extra?: Row; orderId?: string } = {}): Promise<Row> {
  const id = randomUUID();
  const metadata = { payment_link_id: s.link, customer_email: 'buyer@example.com', ...ROUTE_META[o.route ?? 'held'], ...(o.extra ?? {}) };
  const [row] = await q(`INSERT INTO public.payments (id, business_id, amount, currency, gateway, gateway_reference, status, order_id, metadata)
    VALUES ($1::uuid, $2, $3, 'NGN', 'paystack', 's2p-' || $1::text, 'pending', $4, $5::jsonb) RETURNING *`,
  [id, s.biz, o.amount ?? 100, o.orderId ?? null, JSON.stringify(metadata)]);
  return row;
}

const verified = (p: Row): VerifiedPaymentResult => ({
  provider: 'paystack', waaiioReference: p.gateway_reference, providerTransactionId: 'txn_' + p.id.slice(0, 8),
  amount: Number(p.amount), currency: 'NGN', paymentMethod: 'card', providerStatus: 'success', verifiedAt: new Date().toISOString(),
});
const client = (): SupabaseClient => supabaseOverPg(pool);
const processed: Array<{ id: string; result: Awaited<ReturnType<typeof processSuccessfulPayment>> }> = [];

async function finalize(p: Row, detectedVia: LateDetectedVia = 'webhook') {
  return authorizeAndFinalize(client(), verified(p), async (s, pay) => {
    const result = await processSuccessfulPayment(s, pay as never);
    processed.push({ id: pay.id, result });
    return result;
  }, async () => ({ status: 'completed' }) as never, { detectedVia });
}

const fees = (paymentId: string) => q(`SELECT business_id, transaction_amount, fee_percentage, fee_total, is_direct_transfer FROM public.platform_fees WHERE payment_id = $1`, [paymentId]);
const figures = async (biz: string) => (await q(`SELECT public.svc_payout_figures($1, 'NGN', NULL) AS f`, [biz]))[0].f as Record<string, number>;

describe('Waaiio-held route (Waaiio owes the shop its net)', () => {
  it('one fee row, not direct transfer, in the payout figures; repeats add nothing', async () => {
    const s = await shop();
    const p = await scanPayment(s);
    expect((await finalize(p)).status).toBe('completed');
    expect(await fees(p.id)).toEqual([{ business_id: s.biz, transaction_amount: 100, fee_percentage: 3, fee_total: 3, is_direct_transfer: false }]);
    const f = await figures(s.biz);
    expect(f).toMatchObject({ sales: 100, platform_fees: 3 });
    expect(f.owed_now).toBe(100 - 3 - f.gateway_fees);
    // Webhook again, the return page and the job: still one fee row, same figures.
    for (const via of ['webhook', 'return_page', 'reconciliation'] as const) {
      expect(['completed', 'already_completed']).toContain((await finalize(p, via)).status);
    }
    expect(await fees(p.id)).toHaveLength(1);
    expect(await figures(s.biz)).toEqual(f);
  });

  it('two concurrent finalizations give one fee row', async () => {
    const s = await shop();
    const p = await scanPayment(s);
    const results = await Promise.all([finalize(p), finalize(p)]);
    expect(results.map(r => r.status)).toContain('completed');
    expect(await fees(p.id)).toHaveLength(1);
  });

  it('a refund waiting for approval is held back from what Waaiio owes', async () => {
    const s = await shop();
    const p = await scanPayment(s);
    await finalize(p);
    const before = await figures(s.biz);
    await q(`INSERT INTO public.refunds (payment_id, business_id, amount, status) VALUES ($1, $2, 40, 'awaiting_approval')`, [p.id, s.biz]);
    const after = await figures(s.biz);
    expect(after.hold_back).toBe(before.hold_back + 40);
    expect(after.owed_now).toBe(before.owed_now - 40);
  });
});

describe('merchant-connected routes (the provider pays the shop)', () => {
  it.each([['split' as Route], ['own' as Route], ['connect' as Route]])('%s: one fee row, direct transfer, never owed by Waaiio', async (route) => {
    const s = await shop();
    const p = await scanPayment(s, { route });
    expect((await finalize(p)).status).toBe('completed');
    expect(await fees(p.id)).toEqual([{ business_id: s.biz, transaction_amount: 100, fee_percentage: 3, fee_total: 3, is_direct_transfer: true }]);
    expect(await figures(s.biz)).toMatchObject({ sales: 0, platform_fees: 0, owed_now: 0 });
  });

  it('direct split: no fee row, nothing owed', async () => {
    const s = await shop({ mode: 'direct_split' });
    const p = await scanPayment(s, { route: 'direct_split' });
    expect((await finalize(p)).status).toBe('completed');
    expect(await fees(p.id)).toEqual([]);
    expect(await figures(s.biz)).toMatchObject({ sales: 0, owed_now: 0 });
  });
});

describe('fee by plan', () => {
  it.each([['free', false, 3, 3], ['free', true, 3, 3], ['growth', false, 0, 0], ['business', false, 0, 0]])(
    'tier %s (trial %s): %s%% → fee %s; the trial never waives it', async (tier, trial, pct, total) => {
      const s = await shop({ tier: tier as string, trial: trial as boolean });
      const p = await scanPayment(s);
      await finalize(p);
      expect(await fees(p.id)).toEqual([expect.objectContaining({ fee_percentage: pct, fee_total: total, is_direct_transfer: false })]);
    });
});

describe('failure and double-charge guards', () => {
  it('a Scan to Pay payment with no business: Stage 1 stops it (retryable, not paid); the fee step itself refuses it as critical', async () => {
    const s = await shop();
    const p = await scanPayment({ biz: null, link: s.link });
    const r = await finalize(p);
    expect(r).toMatchObject({ status: 'retryable_failed', stages: { providerPaid: false, businessFinalized: false } });
    expect(processed.find(x => x.id === p.id)).toBeUndefined();
    // Defence in depth: the fee step given such a payment directly is a critical error, never a silent skip.
    const direct = await processSuccessfulPayment(client(), { ...p, business_id: null, status: 'success' } as never);
    expect(direct).toMatchObject({ criticalSuccess: false, errors: ['scan_to_pay_business_missing'] });
    expect(await q(`SELECT 1 FROM public.platform_fees WHERE payment_id = $1`, [p.id])).toEqual([]);
  });

  it('an order payment that also carries a link id is charged once, through the order', async () => {
    const s = await shop();
    const orderId = randomUUID();
    await q(`INSERT INTO public.orders (id, business_id, user_id, status, reference_code, total_amount, balance_amount)
      VALUES ($1, $2, $3, 'pending', $4, 100, 0)`, [orderId, s.biz, owner, 'S2P' + orderId.replace(/-/g, '').slice(0, 9)]);
    const p = await scanPayment(s, { orderId });
    expect((await finalize(p)).status).toBe('completed');
    const rows = await q(`SELECT order_id FROM public.platform_fees WHERE payment_id = $1`, [p.id]);
    expect(rows).toEqual([{ order_id: orderId }]);
  });
});

describe('cross-business isolation', () => {
  it('the fee is the payment\'s own shop\'s; another shop\'s figures are untouched', async () => {
    const a = await shop();
    const b = await shop({ ownerId: otherOwner });
    const beforeB = await figures(b.biz);
    const p = await scanPayment(a);
    await finalize(p);
    expect((await fees(p.id)).map(f => f.business_id)).toEqual([a.biz]);
    expect(await figures(b.biz)).toEqual(beforeB);
  });

  it('a shop owner reads their own Scan to Pay payments and not another shop\'s', async () => {
    const a = await shop();
    const b = await shop({ ownerId: otherOwner });
    const pa = await scanPayment(a);
    const pb = await scanPayment(b);
    await finalize(pa); await finalize(pb);
    // Supabase's default table grant for signed-in users (the replay database has none); RLS decides the rows.
    await q(`GRANT SELECT ON public.payments, public.bookings, public.businesses TO authenticated`);
    const read = await as('authenticated', `SELECT id FROM public.payments WHERE id = ANY($1::uuid[]) ORDER BY id`, [[pa.id, pb.id]],
      { sub: owner, role: 'authenticated' });
    expect(read).toEqual({ ok: true, rows: [{ id: pa.id }] });
  });
});
