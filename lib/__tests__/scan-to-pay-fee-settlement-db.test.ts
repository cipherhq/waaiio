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
 *   and a shop owner reads only their own Scan to Pay payments;
 * - F4: a payout made by private.create_payout carries the sale net of the fee;
 * - F5: the merchant recorded-fee report counts a split Scan to Pay sale as connected money;
 * - F6/S8: a per-country fee (synthetic country_fee) wins when set, the plan rate when unset;
 * - F6/S12: a verified Paystack gateway fee is stored on the fee row and taken off what is owed;
 * - S4a: reconcilePayment itself records the fee; S4e: booking, invoice, reservation and campaign
 *   payments that carry a link id never take the Scan to Pay branch;
 * - S7: the database refuses a fee row for another shop on this shop's payment, and a payment with
 *   a malformed currency gets no fee row and a critical finalization failure;
 * - #1764: a pending payment whose contact details were erased (M722) still finalizes: critical
 *   success and exactly one fee row (payment_link_id stays; no step needs the cleared keys).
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
// Only reconcilePayment uses the module-level confirmation (S4a); it is proven on its own in
// scan-to-pay-confirmation-db.test.ts.
vi.mock('@/lib/payments/send-confirmation', () => ({ sendProactiveConfirmation: async () => ({ status: 'completed' }) }));

import { authorizeAndFinalize, type VerifiedPaymentResult } from '@/lib/payments/authority';
import { processSuccessfulPayment } from '@/lib/payments/process-success';
import type { LateDetectedVia } from '@/lib/payments/late-payment-record';
import { reconcilePayment } from '@/lib/payments/reconcile';
import { readMerchantRecordedFees } from '@/lib/payments/merchant-recorded-report';
import { invalidatePlatformSettingsCache } from '@/lib/platformSettings';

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

const verified = (p: Row, extra: Partial<VerifiedPaymentResult> = {}): VerifiedPaymentResult => ({
  provider: 'paystack', waaiioReference: p.gateway_reference, providerTransactionId: 'txn_' + p.id.slice(0, 8),
  amount: Number(p.amount), currency: 'NGN', paymentMethod: 'card', providerStatus: 'success', verifiedAt: new Date().toISOString(),
  ...extra,
});
const client = (): SupabaseClient => supabaseOverPg(pool);
const processed: Array<{ id: string; result: Awaited<ReturnType<typeof processSuccessfulPayment>> }> = [];

async function finalize(p: Row, detectedVia: LateDetectedVia = 'webhook', extra: Partial<VerifiedPaymentResult> = {}) {
  return authorizeAndFinalize(client(), verified(p, extra), async (s, pay) => {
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
  it.each([
    { tier: 'free', trial: false, pct: 3, total: 3 },
    { tier: 'free', trial: true, pct: 3, total: 3 },
    { tier: 'growth', trial: false, pct: 0, total: 0 },
    { tier: 'business', trial: false, pct: 0, total: 0 },
  ])(
    'tier $tier (trial $trial): $pct percent, fee $total; the trial never waives it', async ({ tier, trial, pct, total }) => {
      const s = await shop({ tier, trial });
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

describe('payout, recorded fees and fee precedence (F4, F5, F6)', () => {
  it('F4: private.create_payout pays the Scan to Pay sale net of the fee', async () => {
    const s = await shop();
    const from = new Date(Date.now() - 60_000).toISOString();
    const p = await scanPayment(s);
    expect((await finalize(p)).status).toBe('completed');
    await new Promise(r => setTimeout(r, 20));
    const to = new Date().toISOString();
    const day = to.slice(0, 10);
    const [{ r }] = await q(`SELECT private.create_payout($1::jsonb) AS r`, [JSON.stringify({
      business_id: s.biz, currency: 'NGN', period_start: day, period_end: day, covered_from: from, covered_to: to, status: 'pending',
    })]);
    expect(r).toMatchObject({ gross_amount: 100, platform_fee: 3, gateway_fee: 0, net_amount: 97 });
    const [payout] = await q(`SELECT gross_amount, platform_fee, net_amount FROM public.business_payouts WHERE id = $1`, [r.payout_id]);
    expect(payout).toEqual({ gross_amount: 100, platform_fee: 3, net_amount: 97 });
  });

  it('F5: the recorded-fee report counts a split Scan to Pay sale as connected money', async () => {
    const s = await shop();
    const p = await scanPayment(s, { route: 'split' });
    // The report counts a sale only with the provider's verified fee, as Paystack sends it.
    expect((await finalize(p, 'webhook', { verifiedGatewayFee: { version: 1, supplied: true, value: 1.5 } })).status).toBe('completed');
    const summary = await readMerchantRecordedFees(pagedReader(), s.biz, 'NGN', false);
    expect(summary.connected).toEqual({ hasPayments: true, gross: 100, platformFees: 3, providerFees: 1.5, net: 95.5, complete: true, providerVerified: true });
  });

  it('F6/S8: a per-country fee wins when set; the plan rate applies when it is not', async () => {
    // Synthetic per-country Starter rate for NG (not a real price). The business is in NG.
    await q(`INSERT INTO public.platform_settings (key, value) VALUES ('country_fee', '{"by_country": {"NG": {"free": 2.5}}}'::jsonb)
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
    invalidatePlatformSettingsCache();
    try {
      const s = await shop();
      const p = await scanPayment(s);
      await finalize(p);
      expect(await fees(p.id)).toEqual([expect.objectContaining({ fee_percentage: 2.5, fee_total: 2.5 })]);
    } finally {
      await q(`DELETE FROM public.platform_settings WHERE key = 'country_fee'`);
      invalidatePlatformSettingsCache();
    }
    const s = await shop();
    const p = await scanPayment(s);
    await finalize(p);
    expect(await fees(p.id)).toEqual([expect.objectContaining({ fee_percentage: 3, fee_total: 3 })]);
  });

  it('F6/S12: a verified Paystack gateway fee is stored on the fee row and taken off what Waaiio owes', async () => {
    const s = await shop();
    const p = await scanPayment(s);
    const r = await finalize(p, 'webhook', { verifiedGatewayFee: { version: 1, supplied: true, value: 1.5 } });
    expect(r.status).toBe('completed');
    expect(await q(`SELECT gateway_fee FROM public.platform_fees WHERE payment_id = $1`, [p.id])).toEqual([{ gateway_fee: 1.5 }]);
    expect(await figures(s.biz)).toMatchObject({ sales: 100, platform_fees: 3, gateway_fees: 1.5, owed_now: 95.5 });
  });
});

describe('the authority chain and the branch boundary (S4a, S4e)', () => {
  it('S4a: reconcilePayment itself records one fee row with the payment\'s own business', async () => {
    const s = await shop();
    const p = await scanPayment(s);
    const result = await reconcilePayment(client(), p.id, 'webhook', { status: 'verified', result: verified(p) });
    expect(result).toMatchObject({ providerOutcome: 'verified', acknowledgeSuccess: true, lifecycle: { status: 'completed' } });
    expect(await fees(p.id)).toEqual([{ business_id: s.biz, transaction_amount: 100, fee_percentage: 3, fee_total: 3, is_direct_transfer: false }]);
    // The job runs it again: nothing more.
    await reconcilePayment(client(), p.id, 'cron', { status: 'verified', result: verified(p) });
    expect(await fees(p.id)).toHaveLength(1);
  });

  const ENTITY: Record<string, (biz: string) => Promise<Row>> = {
    booking: async (biz) => {
      const [{ id }] = await q(`INSERT INTO public.bookings (business_id, user_id, reference_code, date, time, party_size, status, total_amount)
        VALUES ($1, $2, $3, current_date, '10:00', 1, 'pending', 100) RETURNING id`, [biz, owner, 'S2B' + randomUUID().replace(/-/g, '').slice(0, 9)]);
      return { booking_id: id };
    },
    invoice: async (biz) => {
      const [{ id }] = await q(`INSERT INTO public.invoices (business_id, customer_name, currency, total_amount) VALUES ($1, 'Guest', 'NGN', 100) RETURNING id`, [biz]);
      return { invoice_id: id };
    },
    reservation: async (biz) => {
      const [{ id }] = await q(`INSERT INTO public.reservations (business_id, user_id, check_in, check_out) VALUES ($1, $2, current_date, current_date + 1) RETURNING id`, [biz, owner]);
      return { reservation_id: id };
    },
    campaign: async (biz) => {
      const [{ id }] = await q(`INSERT INTO public.campaigns (business_id, title) VALUES ($1, 'Drive') RETURNING id`, [biz]);
      return { campaign_id: id };
    },
  };

  it.each(Object.keys(ENTITY))('S4e: a %s payment that carries a link id never takes the Scan to Pay branch', async (kind) => {
    const s = await shop();
    const entity = await ENTITY[kind](s.biz);
    const p = await scanPayment(s);
    const [col] = Object.keys(entity);
    await q(`UPDATE public.payments SET ${col} = $2, status = 'success' WHERE id = $1`, [p.id, entity[col]]);
    const result = await processSuccessfulPayment(client(), { ...p, ...entity, status: 'success' } as never);
    expect(result.errors ?? []).not.toEqual(expect.arrayContaining([expect.stringMatching(/^scan_to_pay_/)]));
    // Any fee row written is the entity's own (its column set), never a link-only Scan to Pay row.
    // (Other effects of these minimal entities, e.g. loyalty needing a phone, are not under test.)
    const rows = await q(`SELECT booking_id, invoice_id, reservation_id, campaign_id, order_id FROM public.platform_fees WHERE payment_id = $1`, [p.id]);
    for (const row of rows) expect(row[col]).toBe(entity[col]);
    // Booking, invoice and reservation record their own single fee row; a campaign records its fee
    // through its donation (none here), and never through the link. The campaign case is the one that
    // catches the branch itself: with the entity exclusions removed from isScanToPayPayment it fails
    // (checked). For the other three the one-fee-row-per-payment rule already keeps a second row out,
    // so those cases prove the outcome (one row, the entity's own) rather than the branch decision.
    expect(rows).toHaveLength(kind === 'campaign' ? 0 : 1);
  });
});

describe('customer delete before payment (#1764, M722)', () => {
  it('a pending payment whose contact details were erased still finalizes once, with one fee row', async () => {
    const s = await shop();
    await q(`GRANT SELECT, UPDATE ON public.payments TO service_role`); // CI has no Supabase default privileges
    const phone = '2348031117777';
    const p = await scanPayment(s, { extra: { customer_name: 'Ada', customer_phone: `+${phone}` } });
    const erased = await as('service_role', `SELECT public.svc_erase_scan_to_pay_contacts($1, $2) AS n`, [s.biz, phone]);
    expect(erased).toMatchObject({ ok: true, rows: [{ n: 1 }] });
    const [after] = await q(`SELECT metadata FROM public.payments WHERE id = $1`, [p.id]);
    for (const k of ['customer_name', 'customer_phone', 'customer_email']) expect(after.metadata).not.toHaveProperty(k);
    expect(after.metadata.payment_link_id).toBe(s.link);
    expect((await finalize({ ...p, metadata: after.metadata })).status).toBe('completed');
    expect(processed.filter(r => r.id === p.id).map(r => r.result)).toEqual([expect.objectContaining({ criticalSuccess: true })]);
    expect(await fees(p.id)).toEqual([{ business_id: s.biz, transaction_amount: 100, fee_percentage: 3, fee_total: 3, is_direct_transfer: false }]);
  });
});

describe('database guard (S7)', () => {
  it('refuses a fee row for another shop on this shop\'s payment', async () => {
    const a = await shop();
    const b = await shop({ ownerId: otherOwner });
    const p = await scanPayment(a);
    await expect(q(`INSERT INTO public.platform_fees (business_id, payment_id, transaction_amount, fee_percentage, fee_flat, fee_total, gateway_fee, tier, is_direct_transfer)
      VALUES ($1, $2, 100, 3, 0, 3, 0, 'free', false)`, [b.biz, p.id])).rejects.toThrow(/accounting_fee_provenance_required/);
    expect(await fees(p.id)).toEqual([]);
  });

  it('a payment with a malformed currency gets no fee row and a critical finalization failure', async () => {
    const s = await shop();
    const p = await scanPayment(s);
    await q(`UPDATE public.payments SET currency = 'ngn' WHERE id = $1`, [p.id]);
    const result = await processSuccessfulPayment(client(), { ...p, currency: 'ngn', status: 'success' } as never);
    expect(result).toMatchObject({ criticalSuccess: false, errors: ['scan_to_pay_platform_fee_failed'] });
    expect(await fees(p.id)).toEqual([]);
  });
});

/**
 * readMerchantRecordedFees pages with select(fields, { count: 'exact' }) — rows and the exact count in one
 * answer, which the shared SQL client does not give. This reader answers exactly that shape from SQL.
 */
function pagedReader(): SupabaseClient {
  return {
    from(table: string) {
      let fields = '*'; let where: [string, unknown] | null = null; let orderCol = 'id'; let lim = 1000; let off = 0;
      const chain: any = {
        select: (f: string) => { fields = f; return chain; },
        eq: (c: string, v: unknown) => { where = [c, v]; return chain; },
        order: (c: string) => { orderCol = c; return chain; },
        range: (a: number, b: number) => { off = a; lim = b - a + 1; return chain; },
        then: async (ok: any, bad: any) => {
          try {
            const cols = fields.split(',').map(f => {
              const [alias, col] = f.includes(':') ? f.split(':') : [f, f];
              return `${col.trim()} AS ${alias.trim()}`;
            }).join(', ');
            const w = where ? ` WHERE ${where[0]} = $1` : '';
            const args = where ? [where[1]] : [];
            const data = await q(`SELECT ${cols} FROM public.${table}${w} ORDER BY ${orderCol} LIMIT ${lim} OFFSET ${off}`, args);
            const [{ n }] = await q(`SELECT count(*)::int AS n FROM public.${table}${w}`, args);
            return ok({ data, error: null, count: n });
          } catch (e) { return bad ? bad(e) : Promise.reject(e); }
        },
      };
      return chain;
    },
  } as unknown as SupabaseClient;
}
