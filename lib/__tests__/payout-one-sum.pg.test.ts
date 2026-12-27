/**
 * Refund fix PR 4: one sum everywhere (real PostgreSQL, every migration
 * replayed with production default privileges: a clone of the catalog
 * oracle's database). Sales are made by the app's own fee recording and
 * refunds through the app's real refund route (fixtures/refund-fix-world.ts);
 * payouts through the real Generate route, weekly job, approve and confirm
 * routes; figures through the merchant balance route and the admin figures
 * route. Synthetic providers; no network.
 *
 * AT-07  for 12 ledgers (including a shop with more than 1,000 fee rows) the
 *        admin figures route and the merchant balance give the database
 *        figures, and Generate, the weekly job, approve and the payout
 *        reminder each agree with them (each mutating path on its own copy
 *        of the ledger);
 * AT-10b F23: a first sale under the minimum waits and adds up ($20, then $15:
 *        nothing, then $35) with no earlier payout; a minimum of 0 is none;
 * AT-11  F25 to F27: rejected or failed money joins the next payout, created
 *        held; a rejected week is not remade;
 * AT-13  one shop's refusal or error does not stop the others; each is listed;
 * AT-14  F30: a held payout is approved and confirmed by hand;
 * AT-15b a payout stopped by a refund is rebuilt when the refund finishes
 *        (provider success at once, provider failure, later success through
 *        the same route); until then its dates are refused; under the minimum
 *        the money waits;
 * AT-36b a shop now on split: its held money is paid, created held; its split
 *        sales are never counted.
 *
 * NG sale 100,000: Waaiio 3% = 3,000, Paystack 1,600, merchant 95,400.
 * Fails, never skips, without a disposable local database.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { NextRequest } from 'next/server';

const s = vi.hoisted(() => {
  const placeholder = ['not', 'a', 'real', 'key'].join('-'); // synthetic providers only
  process.env.PAYSTACK_SECRET_KEY = placeholder; process.env.STRIPE_SECRET_KEY = placeholder;
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://localhost:1'; process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'x';
  process.env.ENABLE_PAYOUTS = 'true';
  return { minimum: { NG: 5000, US: 25, GB: 20, CA: 25, GH: 50 } as Record<string, number>, mails: [] as { to: string; subject: string }[] };
});
vi.mock('@/lib/supabase/service', async () => { const { h } = await import('./fixtures/refund-fix-world'); return { createServiceClient: () => h.service }; });
vi.mock('@/lib/supabase/client', async () => { const { h } = await import('./fixtures/refund-fix-world'); return { createClient: () => h.service }; });
vi.mock('@/lib/supabase/server', async () => { const { h } = await import('./fixtures/refund-fix-world'); return { createClient: async () => h.auth }; });
vi.mock('@supabase/supabase-js', async (orig) => { const { h } = await import('./fixtures/refund-fix-world'); return { ...(await orig() as object), createClient: () => h.service }; });
vi.mock('@/lib/capabilities/api-guard', () => ({ requireCapability: async () => ({ allowed: true }) }));
vi.mock('@/lib/admin-auth', () => ({ requirePlatformAdmin: async () => ({ id: '00000000-0000-0000-0000-000000000004', userId: 'x', role: 'admin', aal: 'aal2' }) }));
vi.mock('@/lib/admin-step-up', () => ({ consumeStepUp: async () => true, consumeStepUpOrPasskeyWaiver: async () => true, StepUpError: class extends Error {} }));
vi.mock('@/lib/admin-audit', () => ({ logAdminAudit: async () => undefined }));
vi.mock('@/lib/email/client', () => ({ sendEmail: vi.fn(async (m: { to: string; subject: string }) => { s.mails.push(m); return { success: true }; }) }));
vi.mock('@/lib/cron-auth', () => ({ verifyCronAuth: () => null }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('@/lib/platformSettings', async (orig) => {
  const real = await orig() as Record<string, unknown>;
  const load = real.loadPlatformSettings as (o?: unknown) => Promise<Record<string, unknown>>;
  return { ...real, loadPlatformSettings: async (o?: unknown) => ({ ...(await load(o)), minimum_payout: s.minimum }) };
});

import { World, fetchStub, hostedGrants, h, type Sale } from './fixtures/refund-fix-world';
import { formatCurrency, type CountryCode } from '@/lib/constants';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the one-sum payout tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

pg.types.setTypeParser(1700, Number);
let pool: pg.Pool;
const q = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows;
const ADMIN = '00000000-0000-0000-0000-000000000004';
beforeAll(async () => {
  pool = new pg.Pool({ connectionString: url, max: 8 }); await hostedGrants(pool); vi.stubGlobal('fetch', fetchStub());
  await pool.query(`ALTER TABLE auth.users DISABLE TRIGGER ALL; INSERT INTO auth.users (id) VALUES ('${ADMIN}') ON CONFLICT DO NOTHING;
    ALTER TABLE auth.users ENABLE TRIGGER ALL;
    INSERT INTO public.profiles (id, email) VALUES ('${ADMIN}', 'admin-one-sum@test.local') ON CONFLICT DO NOTHING;`);
});
afterAll(async () => { vi.unstubAllGlobals(); await pool.end(); });
afterEach(() => { vi.useRealTimers(); s.minimum = { NG: 5000, US: 25, GB: 20, CA: 25, GH: 50 }; });

/** Runs the route at a chosen "now" (the routes read the week from the clock; the database keeps its own). */
function at(iso: string) { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(iso)); }

/** Every shop this file makes, to check the harness approvals at the end (refund fix PR 5). */
const worlds: [string, World][] = [];
async function shop(name: string, o: { country?: string; account?: boolean } = {}) {
  // A refund that waits for approval is approved by an admin, as r7's harness rule says (refund fix PR 5).
  const w = new World(pool, { approveWaiting: true, ...(o.country ? { country: o.country } : {}) }); await w.init(name);
  worlds.push([name, w]);
  if (o.account !== false) {
    await q(`INSERT INTO public.payout_accounts (business_id, gateway, is_active, verified_at, bank_code, account_number, account_name)
      VALUES ($1, $2, true, now(), '058', '0000000000', 'Test')`, [w.biz, o.country === 'US' ? 'stripe' : 'paystack']);
  }
  return w;
}
async function generate(): Promise<Record<string, unknown>> {
  const { POST } = await import('@/app/api/admin/payouts/generate/route');
  const res = await POST(new NextRequest('http://localhost/api/admin/payouts/generate', { method: 'POST', body: JSON.stringify({ stepUpId: 'su' }) }));
  return { ...(await res.json()), http: res.status };
}
async function weeklyJob(): Promise<Record<string, unknown>> {
  const { GET } = await import('@/app/api/cron/auto-payout/route');
  const res = await GET(new NextRequest('http://localhost/api/cron/auto-payout'));
  return { ...(await res.json()), http: res.status };
}
async function nudge(): Promise<Record<string, unknown>> {
  const { GET } = await import('@/app/api/cron/payout-nudge/route');
  const res = await GET(new NextRequest('http://localhost/api/cron/payout-nudge'));
  return { ...(await res.json()), http: res.status };
}
async function approveManual(payoutId: string) {
  const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
  const res = await POST(new NextRequest(`http://localhost/api/admin/payouts/${payoutId}/approve`, { method: 'POST', body: JSON.stringify({ transfer_method: 'manual_bank', stepUpId: 'su' }) }), { params: Promise.resolve({ id: payoutId }) });
  return { ...(await res.json()), http: res.status };
}
async function confirm(payoutId: string) {
  const { POST } = await import('@/app/api/admin/payouts/[id]/confirm-settlement/route');
  const res = await POST(new NextRequest(`http://localhost/api/admin/payouts/${payoutId}/confirm-settlement`, { method: 'POST', body: JSON.stringify({ transfer_reference: 'BANK-REF-1', attestation: true, stepUpId: 'su' }) }), { params: Promise.resolve({ id: payoutId }) });
  return { ...(await res.json()), http: res.status };
}
async function rejectPayout(payoutId: string, reason = 'Wrong account') {
  const { POST } = await import('@/app/api/admin/payouts/[id]/reject/route');
  const res = await POST(new NextRequest(`http://localhost/api/admin/payouts/${payoutId}/reject`, { method: 'POST', body: JSON.stringify({ reason, stepUpId: 'su' }) }), { params: Promise.resolve({ id: payoutId }) });
  return { ...(await res.json()), http: res.status };
}
async function balance(w: World) {
  h.auth = { ...h.service, auth: { getUser: async () => ({ data: { user: { id: w.owner } }, error: null }) } };
  const { GET } = await import('@/app/api/payouts/balance/route');
  const res = await GET(new NextRequest(`http://localhost/api/payouts/balance?business_id=${w.biz}`));
  return { ...(await res.json()), http: res.status };
}
async function adminFigures(biz: string, currency: string, payoutId?: string) {
  const { GET } = await import('@/app/api/admin/payouts/figures/route');
  const res = await GET(new NextRequest(`http://localhost/api/admin/payouts/figures?businessId=${biz}&currency=${currency}${payoutId ? `&payoutId=${payoutId}` : ''}`));
  return { ...(await res.json()), http: res.status };
}
const figures = async (biz: string, currency: string, payoutId: string | null = null) =>
  (await q(`SELECT public.svc_payout_figures($1, $2, $3) AS f`, [biz, currency, payoutId]))[0].f as Record<string, number | string>;
const payouts = async (biz: string) => q(`SELECT id, status, net_amount, hold_reason, period_start::text, period_end::text, covered_from, covered_to, currency,
  stopped_by_refund_id FROM public.business_payouts WHERE business_id = $1 ORDER BY created_at, id`, [biz]);
const openPayouts = async (biz: string) => (await payouts(biz)).filter(p => ['pending', 'held', 'approved'].includes(p.status as string));

describe('AT-10b F23 and the minimum', () => {
  it('a first sale of $20 waits (no earlier payout), then with $15 more: one payout of $35, held as the first under the sum', async () => {
    const w = await shop('f23', { country: 'US' });
    await w.pay({ amount: 20, gw: 0, at: '2026-11-03T15:00:00Z' });
    await q(`UPDATE public.platform_fees SET fee_total = 0, fee_percentage = 0 WHERE business_id = $1`, [w.biz]);
    at('2026-11-11T12:00:00Z');
    // Listed (N7 "below the minimum", refund fix PR 5), and nothing is made.
    expect((await generate()).needs_attention).toContainEqual({ business_id: w.biz, currency: 'USD', reason: 'below_minimum' });
    expect(await payouts(w.biz)).toEqual([]);
    await w.pay({ amount: 15, gw: 0, at: '2026-11-10T15:00:00Z' });
    await q(`UPDATE public.platform_fees SET fee_total = 0, fee_percentage = 0 WHERE business_id = $1`, [w.biz]);
    at('2026-11-18T12:00:00Z');
    await generate();
    const [p] = await payouts(w.biz);
    expect(p).toMatchObject({ status: 'held', net_amount: 35, hold_reason: 'first_payout_new_sum', period_end: '2026-11-15' });
    // From local Monday 00:00 of the first sale's week (New York, after daylight saving ended).
    expect(new Date(p.covered_from as string).toISOString()).toBe('2026-11-02T05:00:00.000Z');
  });

  it('a saved minimum of 0 means no minimum: $20 is paid', async () => {
    s.minimum = { ...s.minimum, US: 0 };
    const w = await shop('min0', { country: 'US' });
    await w.pay({ amount: 20, gw: 0, at: '2026-11-03T15:00:00Z' });
    await q(`UPDATE public.platform_fees SET fee_total = 0, fee_percentage = 0 WHERE business_id = $1`, [w.biz]);
    at('2026-11-11T12:00:00Z');
    await generate();
    expect(await payouts(w.biz)).toEqual([expect.objectContaining({ net_amount: 20, status: 'held' })]);
  });
});

describe('AT-14 and AT-11: held payouts by hand; rejected and failed money joins the next payout', () => {
  it('F30: a held first payout is approved and confirmed by hand', async () => {
    const w = await shop('f30');
    await w.pay({ at: '2026-11-03T10:00:00Z' });
    at('2026-11-11T12:00:00Z');
    await generate();
    const [p] = await payouts(w.biz);
    expect(p).toMatchObject({ status: 'held', net_amount: 95400 });
    expect(await approveManual(p.id as string)).toMatchObject({ http: 200, status: 'approved' });
    expect(await confirm(p.id as string)).toMatchObject({ http: 200 });
    expect((await payouts(w.biz))[0].status).toBe('paid');
    expect((await figures(w.biz, 'NGN')).owed_now).toBe(0);
  });

  it('F25 to F27: a rejected week is not remade; its money joins the next payout, created held (did not go through)', async () => {
    const w = await shop('f25');
    await w.pay({ at: '2026-11-03T10:00:00Z' });
    at('2026-11-11T12:00:00Z');
    await generate();
    const [first] = await payouts(w.biz);
    expect(await rejectPayout(first.id as string)).toMatchObject({ http: 200 });
    await generate(); // same week again: not remade
    expect((await payouts(w.biz)).length).toBe(1);
    await w.pay({ at: '2026-11-10T10:00:00Z' });
    at('2026-11-18T12:00:00Z');
    await generate();
    const ps = await payouts(w.biz);
    expect(ps.map(p => [p.status, p.net_amount, p.hold_reason])).toEqual([['rejected', 95400, 'first_payout_new_sum'], ['held', 190800, 'payout_did_not_go_through']]);
    expect(new Date(ps[1].covered_from as string).toISOString()).toBe(new Date(first.covered_to as string).toISOString());
  });

  it('F25 for a failed transfer (a Paystack transfer that failed): the money joins the next payout, held', async () => {
    const w = await shop('f25-failed');
    await w.pay({ at: '2026-11-03T10:00:00Z' });
    at('2026-11-11T12:00:00Z');
    await generate();
    const [first] = await payouts(w.biz);
    await q(`UPDATE public.business_payouts SET status = 'processing', transfer_method = 'paystack_transfer', gateway_transfer_code = 'TRF_' || id::text WHERE id = $1`, [first.id]);
    await q(`SELECT public.svc_apply_paystack_transfer_status($1, 'transfer.failed', 'Bank rejected')`, [first.id]);
    await w.pay({ at: '2026-11-10T10:00:00Z' });
    at('2026-11-18T12:00:00Z');
    await generate();
    expect((await payouts(w.biz)).map(p => [p.status, p.net_amount, p.hold_reason])).toEqual([['failed', 95400, 'first_payout_new_sum'], ['held', 190800, 'payout_did_not_go_through']]);
  });
});

describe('AT-13 isolation: one shop never stops the others', () => {
  it('a shop with old records and a shop with a broken timezone are listed with their reason; a healthy shop is paid', async () => {
    const good = await shop('iso-good'); await good.pay({ at: '2026-11-03T10:00:00Z' });
    const old = await shop('iso-old'); await old.pay({ at: '2026-11-03T10:00:00Z' });
    await q(`INSERT INTO public.business_payouts (business_id, period_start, period_end, gross_amount, platform_fee, net_amount, status, currency)
      VALUES ($1, '2026-10-01', '2026-10-07', 1, 0, 1, 'rejected', NULL)`, [old.biz]);
    const tz = await shop('iso-tz'); await tz.pay({ at: '2026-11-03T10:00:00Z' });
    await q(`UPDATE public.businesses SET timezone = 'Not/AZone' WHERE id = $1`, [tz.biz]);
    at('2026-11-11T12:00:00Z');
    const r = await generate();
    expect(r.needs_attention).toEqual(expect.arrayContaining([
      { business_id: old.biz, currency: 'NGN', reason: 'old_records' },
      { business_id: tz.biz, currency: null, reason: 'invalid_timezone' },
    ]));
    expect(r.http).toBe(207);
    expect(await payouts(good.biz)).toEqual([expect.objectContaining({ net_amount: 95400 })]);
    expect((await payouts(old.biz)).filter(p => p.currency !== null && p.status !== 'rejected')).toEqual([]);
  });
});

describe('AT-15b rebuild after the refund finishes', () => {
  async function openWeek(name: string) {
    const w = await shop(name);
    const a = await w.pay({ label: 'A', at: '2026-11-03T10:00:00Z' });
    const b = await w.pay({ label: 'B', at: '2026-11-04T10:00:00Z' });
    at('2026-11-11T12:00:00Z');
    await generate();
    vi.useRealTimers();
    const [p] = await payouts(w.biz);
    expect(p).toMatchObject({ status: 'held', net_amount: 190800 });
    return { w, a, b, payout: p.id as string };
  }

  it('provider success at once: the open payout is stopped and rebuilt as 152,000 (40,000 refunded), still held', async () => {
    const { w, a } = await openWeek('rebuild-now');
    expect(await w.refund(a, 40000)).toMatchObject({ status: 200 });
    const ps = await payouts(w.biz);
    expect(ps.map(p => [p.status, p.net_amount, p.hold_reason])).toEqual([['rejected', 190800, 'first_payout_new_sum'], ['held', 152000, 'first_payout_new_sum']]);
    expect(ps[0].stopped_by_refund_id).not.toBeNull();
    expect([ps[1].period_start, ps[1].period_end]).toEqual([ps[0].period_start, ps[0].period_end]);
  });

  it('pending at Paystack: stopped at sending, its dates refused while unfinished, rebuilt as 93,800 once it succeeds', async () => {
    const { w, a } = await openWeek('rebuild-later');
    h.provider.refund = 'pending';
    await w.refund(a, 100000); // accepted by Paystack, not finished
    expect((await q(`SELECT status FROM public.refunds WHERE payment_id = $1`, [a.id]))[0].status).toBe('provider_pending');
    expect((await openPayouts(w.biz))).toEqual([]);
    at('2026-11-11T13:00:00Z');
    const r = await generate();
    expect(r.needs_attention).toContainEqual({ business_id: w.biz, currency: 'NGN', reason: 'refund_unfinished' });
    vi.useRealTimers();
    h.provider.refundQuery = 'processed';
    await w.refund(a, 100000); // the merchant presses Refund again: the pending refund is checked and finished
    expect((await openPayouts(w.biz)).map(p => [p.status, p.net_amount])).toEqual([['held', 93800]]);
  });

  it('provider failure: the payout is rebuilt for the full 190,800', async () => {
    const { w, a } = await openWeek('rebuild-failed');
    h.provider.refund = 'failed';
    await w.refund(a, 40000);
    expect((await openPayouts(w.biz)).map(p => [p.status, p.net_amount])).toEqual([['held', 190800]]);
  });

  it('under the minimum after the refund: nothing is rebuilt and the money waits', async () => {
    const w = await shop('rebuild-min');
    const a = await w.pay({ at: '2026-11-03T10:00:00Z', amount: 10000 });
    at('2026-11-11T12:00:00Z');
    await generate();
    vi.useRealTimers();
    expect((await openPayouts(w.biz)).map(p => p.net_amount)).toEqual([9450]);
    await w.refund(a, 6000);
    expect(await openPayouts(w.biz)).toEqual([]);
    expect((await figures(w.biz, 'NGN')).owed_now).toBe(3630);
  });
});

describe('AT-36b a shop now on split', () => {
  it('its held money is created held; its split sales are never counted', async () => {
    const w = await shop('split');
    await w.pay({ at: '2026-11-03T10:00:00Z' });
    await q(`UPDATE public.businesses SET payout_mode = 'direct_split' WHERE id = $1`, [w.biz]);
    const direct = randomUUID();
    await q(`INSERT INTO public.payments (id, business_id, amount, currency, gateway, gateway_reference, status, paid_at, created_at)
      VALUES ($1::uuid, $2, 50000, 'NGN', 'paystack', 'split-' || $1::text, 'success', '2026-11-04T10:00:00Z', '2026-11-04T10:00:00Z')`, [direct, w.biz]);
    await q(`INSERT INTO public.platform_fees (business_id, payment_id, is_direct_transfer, transaction_amount, fee_percentage, fee_flat, fee_total, gateway_fee, waived, tier, created_at)
      VALUES ($1, $2, true, 50000, 3, 0, 1500, 800, false, 'free', '2026-11-04T10:00:00Z')`, [w.biz, direct]);
    at('2026-11-11T12:00:00Z');
    await generate();
    expect((await payouts(w.biz)).map(p => [p.status, p.net_amount])).toEqual([['held', 95400]]);
  });
});

describe('AT-07 one sum: every route gives the same figures', () => {
  type Ledger = { name: string; build: (tag: string) => Promise<World> };
  const ledgers: Ledger[] = [
    { name: 'one sale', build: async (tag) => { const w = await shop(`l1-${tag}`); await w.pay(); return w; } },
    { name: 'part refund', build: async (tag) => { const w = await shop(`l2-${tag}`); const a = await w.pay(); await w.refund(a, 40000); return w; } },
    { name: 'full refund', build: async (tag) => { const w = await shop(`l3-${tag}`); const a = await w.pay(); await w.refund(a, 100000); return w; } },
    { name: 'paid payout then a sale', build: async (tag) => { const w = await shop(`l4-${tag}`); await w.pay(); await w.paidPayout('2026-11-02', '2026-11-08', 95400); await w.pay({ at: '2026-11-10T10:00:00Z' }); return w; } },
    { name: 'paid payout then full refund (debt)', build: async (tag) => { const w = await shop(`l5-${tag}`); const a = await w.pay(); await w.paidPayout('2026-11-02', '2026-11-08', 95400); await w.refund(a, 100000); return w; } },
    { name: 'refund pending at Paystack', build: async (tag) => { const w = await shop(`l6-${tag}`); const a = await w.pay(); h.provider.refund = 'pending'; await w.refund(a, 30000); h.provider.refund = undefined; return w; } },
    { name: 'waived fee and part refund', build: async (tag) => { const w = await shop(`l7-${tag}`); const a = await w.pay(); await q(`UPDATE public.platform_fees SET waived = true WHERE payment_id = $1`, [a.id]); await w.refund(a, 40000); return w; } },
    { name: 'taxed sale, part refund', build: async (tag) => { const w = await shop(`l8-${tag}`); const a = await w.pay({ taxed: true }); await w.refund(a, 40000); return w; } },
    { name: 'withheld payout', build: async (tag) => { const w = await shop(`l9-${tag}`); await w.pay({ at: '2026-11-03T10:00:00Z' }); at('2026-11-11T12:00:00Z'); await generate(); vi.useRealTimers(); const [p] = await payouts(w.biz); await q(`SELECT public.svc_reject_payout_choice($1, 'Fraud check', true, $2)`, [p.id, w.owner]); await w.pay({ at: '2026-11-10T10:00:00Z' }); return w; } },
    { name: 'US shop, two sales', build: async (tag) => { const w = await shop(`l10-${tag}`, { country: 'US' }); await w.pay({ amount: 10000 }); await w.pay({ amount: 2500 }); return w; } },
    { name: 'more than 1,000 fee rows', build: async (tag) => {
      const w = await shop(`l11-${tag}`);
      await q(`WITH s AS (SELECT gen_random_uuid() AS id, g FROM generate_series(1, 1050) g),
        p AS (INSERT INTO public.payments (id, business_id, amount, currency, gateway, gateway_reference, status, paid_at, created_at)
              SELECT id, $1, 1000, 'NGN', 'paystack', 'bulk-' || id::text, 'success', '2026-11-03T10:00:00Z', '2026-11-03T10:00:00Z' FROM s RETURNING id)
        INSERT INTO public.platform_fees (business_id, payment_id, is_direct_transfer, transaction_amount, fee_percentage, fee_flat, fee_total, gateway_fee, waived, tier, created_at)
        SELECT $1, id, false, 1000, 3, 0, 30, 115, false, 'free', '2026-11-03T10:00:00Z' FROM p`, [w.biz]);
      return w;
    } },
    { name: 'refund waiting for approval', build: async (tag) => { const w = await shop(`l12-${tag}`); const a = await w.pay(); await w.paidPayout('2026-11-02', '2026-11-08', 95400); await q(`INSERT INTO public.refunds (payment_id, business_id, amount, status, gateway, refund_type, initiated_by) VALUES ($1, $2, 5000, 'awaiting_approval', 'paystack', 'partial', $3)`, [a.id, w.biz, w.owner]); return w; } },
  ];

  for (const l of ledgers) {
    it(`${l.name}: the admin figures route and the merchant balance give the database figures`, async () => {
      const w = await l.build('figs');
      const currency = w.opt.country === 'US' ? 'USD' : 'NGN';
      const f = await figures(w.biz, currency);
      expect(f.refused).toBeUndefined();
      expect((await adminFigures(w.biz, currency)).figures).toEqual(Object.fromEntries(Object.entries(f).map(([k, v]) => [k, Number(v)])));
      const b = await balance(w);
      expect(b).toMatchObject({
        http: 200,
        net_available: Math.max(0, Number(f.owed_now)),
        owed: Math.max(0, -Number(f.debt_view)),
        gross: Number(f.sales),
        fees: Number(f.platform_fees) + Number(f.gateway_fees),
      });
    });
  }

  it('more than 1,000 fee rows: owed now is every row (1,050 x 855)', async () => {
    const biz = (await q(`SELECT id FROM public.businesses WHERE name = 'l11-figs'`))[0].id as string;
    expect((await figures(biz, 'NGN')).owed_now).toBe(1050 * 855);
  });

  for (const l of ledgers) {
    it(`${l.name}: Generate, the weekly job, approve and the payout reminder agree with the figures`, async () => {
      const cur = (w: World) => (w.opt.country === 'US' ? 'USD' : 'NGN');
      // Every payout the path created, whatever its status (the weekly job may already have sent it).
      const fresh = async (w: World, before: Set<unknown>) => (await payouts(w.biz)).filter(p => !before.has(p.id));
      const listedFor = (r: Record<string, unknown>, biz: string) =>
        ((r.needs_attention ?? r.listed ?? []) as { business_id: string; reason: string }[]).filter(x => x.business_id === biz).map(x => x.reason);

      // Generate, on its own copy of the ledger.
      const g = await l.build('gen');
      const gBefore = new Set((await payouts(g.biz)).map(p => p.id));
      const gFig = await figures(g.biz, cur(g));
      at('2026-11-18T12:00:00Z');
      const gr = await generate();
      vi.useRealTimers();
      const gNew = await fresh(g, gBefore);

      // The weekly job, on another copy.
      const k = await l.build('wk');
      const kBefore = new Set((await payouts(k.biz)).map(p => p.id));
      at('2026-11-18T12:00:00Z');
      const kr = await weeklyJob();
      vi.useRealTimers();
      const kNew = await fresh(k, kBefore);

      // Both create the same payout (or none, for the same reason).
      expect(kNew.map(p => Number(p.net_amount))).toEqual(gNew.map(p => Number(p.net_amount)));
      expect(listedFor(kr, k.biz)).toEqual(listedFor(gr, g.biz));
      if (gNew.length === 0) {
        // No payout only when the figures leave nothing owed, or with a listed reason.
        expect(Number(gFig.owed_now) <= 0 || listedFor(gr, g.biz).length === 1).toBe(true);
      } else {
        expect(gNew).toHaveLength(1);
        const pf = await figures(g.biz, cur(g), gNew[0].id as string);
        // The payout is exactly its payable (the one sum) ...
        expect(Number(gNew[0].net_amount)).toBe(Number(pf.payable));
        expect(Number(kNew[0].net_amount)).toBe(Number((await figures(k.biz, cur(k), kNew[0].id as string)).payable));
        // ... and approve decides as the figures say.
        const within = Number(gNew[0].net_amount) <= Number(pf.owed_now_without_payout) + 0.01;
        const a = await approveManual(gNew[0].id as string);
        expect(a.http).toBe(within ? 200 : 409);
        if (!within) expect(a.code).toBe('over_owed_now');
      }

      // The payout reminder, on a third copy with no bank account: it names owed now.
      const n = await l.build('nudge');
      await q(`UPDATE public.payout_accounts SET is_active = false WHERE business_id = $1`, [n.biz]);
      const nFig = await figures(n.biz, cur(n));
      const [{ c: unrefunded }] = await q(`SELECT count(*)::int AS c FROM public.platform_fees WHERE business_id = $1 AND is_direct_transfer = false AND refunded_at IS NULL`, [n.biz]);
      s.mails.length = 0;
      expect((await nudge()).http).toBe(200);
      await q(`UPDATE public.payout_accounts SET is_active = true WHERE business_id = $1`, [n.biz]);
      const mine = s.mails.filter(m => m.to === n.owner + '@test.local');
      if (Number(nFig.owed_now) > 0 && unrefunded > 0) {
        expect(mine).toHaveLength(1);
        expect(mine[0].subject).toContain(formatCurrency(Number(nFig.owed_now), (n.opt.country ?? 'NG') as CountryCode));
      } else {
        expect(mine).toEqual([]);
      }
    }, 180_000);
  }

  it('a payout made by Generate is exactly its payable (the one sum), and the admin figures route agrees', async () => {
    const w = await shop('l-gen');
    const a = await w.pay({ at: '2026-11-03T10:00:00Z' });
    await w.pay({ at: '2026-11-04T10:00:00Z' });
    await w.refund(a, 40000);
    at('2026-11-11T12:00:00Z');
    await generate();
    vi.useRealTimers();
    const [p] = await payouts(w.biz);
    const pf = await figures(w.biz, 'NGN', p.id as string);
    expect(p.net_amount).toBe(Number(pf.payable));
    expect(p.net_amount).toBe(152000);
    expect((await adminFigures(w.biz, 'NGN', p.id as string)).figures.payable).toBe(152000);
  });
});

describe('Approve and confirm use the database checks', () => {
  it('approving a payout that is more than the shop is owed now is refused before step-up, with a code', async () => {
    const w = await shop('appr-over');
    await w.pay({ at: '2026-11-03T10:00:00Z' });
    at('2026-11-11T12:00:00Z');
    await generate();
    vi.useRealTimers();
    const [p] = await payouts(w.biz);
    // A line taken off the shop (as a write-off line could add): owed now below the payout.
    await q(`INSERT INTO public.payout_adjustments (business_id, payout_id, amount, reason, currency) VALUES ($1, $2, -10000, 'test', 'NGN')`, [w.biz, p.id]);
    expect(await approveManual(p.id as string)).toMatchObject({ http: 409, code: 'over_owed_now' });
  });

  it('the retired force-settle route writes nothing and answers 410', async () => {
    const { POST } = await import('@/app/api/admin/payouts/[id]/force-settle/route');
    const res = await POST(new NextRequest('http://localhost/api/admin/payouts/x/force-settle', { method: 'POST', body: '{}' }));
    expect(res.status).toBe(410);
    expect((await res.json()).code).toBe('route_retired');
  });
});

describe('harness approvals (refund fix PR 5)', () => {
  it('only the shop refunds that leave refund money owed waited (ledger l5, every copy), each of a paid-out sale', () => {
    const waited = worlds.filter(([, w]) => w.approvals.length > 0);
    expect(waited.map(([n, w]) => [n, w.approvals.length])).toEqual([['l5-figs', 1], ['l5-gen', 1], ['l5-wk', 1], ['l5-nudge', 1]]);
    expect(worlds.flatMap(([, w]) => w.approvals).filter(a => !a.paidOut)).toEqual([]);
  });
});


/**
 * #1573: the payout reminder's own record — the thing that stops a second one.
 *
 * Before this fix the job wrote type 'payout_nudge', which no notification_type
 * value allows (001_initial_schema.sql:23), discarded the insert error, and read
 * the same absent value back as its 7-day guard, so a shop with money waiting
 * could be reminded on every daily run. Each test below drives the real route
 * against the real migrated schema.
 */
describe('#1573 payout reminder record and weekly throttle', () => {
  /** An eligible shop: money waiting, no bank account. */
  async function eligible(name: string) {
    const w = await shop(name, { account: false });
    await w.pay({ at: '2026-11-03T10:00:00Z' });
    return w;
  }
  const rowsFor = (biz: string) => q(
    `SELECT type::text, channel::text, status::text, subject, body, metadata, created_at
       FROM public.notifications WHERE business_id = $1 ORDER BY created_at`, [biz]);
  const mailsTo = (w: World) => s.mails.filter(m => m.to === w.owner + '@test.local');

  beforeEach(async () => { const { resetFailureThrottle } = await import('@/lib/observability/report-failure'); resetFailureThrottle(); });

  it('AT-1 (F1, S2c): one run stores exactly one record the job can find again, with a title', async () => {
    const w = await eligible('n1573-at1');
    s.mails.length = 0;
    expect((await nudge()).http).toBe(200);

    const rows = await rowsFor(w.biz);
    expect(rows).toHaveLength(1);
    // Values the database actually allows, and the marker the read uses.
    expect(rows[0].type).toBe('system');
    expect(rows[0].channel).toBe('email');
    expect(rows[0].metadata).toMatchObject({ kind: 'payout_nudge' });
    // S2c: the merchant page renders its title from `subject`, so it must not be blank.
    expect(typeof rows[0].subject).toBe('string');
    expect((rows[0].subject as string).length).toBeGreaterThan(0);
    expect(rows[0].subject).toContain('n1573-at1');
    // S2c: 'queued' is the only truthful value at write time — the record precedes the send.
    expect(rows[0].status).toBe('queued');
    expect(mailsTo(w)).toHaveLength(1);
  }, 120_000);

  it('AT-2 (F2): a second run the same day sends nothing and stores no second record', async () => {
    const w = await eligible('n1573-at2');
    expect((await nudge()).http).toBe(200);
    s.mails.length = 0;
    const second = await nudge();
    expect(second.http).toBe(200);

    expect(mailsTo(w)).toEqual([]);
    expect(await rowsFor(w.biz)).toHaveLength(1);
    // F2: a skipped shop does not consume the per-run cap.
    expect(second.sent).toBe(0);
  }, 120_000);

  it('AT-2b (F2, B1): still skipped from inside the window, not only at its ends', async () => {
    const w = await eligible('n1573-at2b');
    expect((await nudge()).http).toBe(200);
    // Three days in: past "same day", well short of seven.
    await q(`UPDATE public.notifications SET created_at = now() - interval '3 days' WHERE business_id = $1`, [w.biz]);
    s.mails.length = 0;
    expect((await nudge()).sent).toBe(0);
    expect(mailsTo(w)).toEqual([]);
    expect(await rowsFor(w.biz)).toHaveLength(1);
  }, 120_000);

  it('AT-3 (F3): past seven days the same shop is reminded once more', async () => {
    const w = await eligible('n1573-at3');
    expect((await nudge()).http).toBe(200);
    await q(`UPDATE public.notifications SET created_at = now() - interval '8 days' WHERE business_id = $1`, [w.biz]);
    s.mails.length = 0;
    expect((await nudge()).http).toBe(200);

    expect(mailsTo(w)).toHaveLength(1);
    const rows = await rowsFor(w.biz);
    expect(rows).toHaveLength(2);
    expect(rows.every(r => r.channel === 'email' && r.type === 'system')).toBe(true);
  }, 120_000);

  it('AT-7 (B3, F4, S2b): a storage failure is reported with that shop and nothing is sent', async () => {
    const w = await eligible('n1573-at7');
    const Sentry = await import('@sentry/nextjs');
    vi.mocked(Sentry.captureException).mockClear();
    s.mails.length = 0;
    // A real refusal on this table, not a stub: the insert fails, the read cannot.
    await q(`REVOKE INSERT ON public.notifications FROM service_role`);
    try {
      expect((await nudge()).http).toBe(200);
    } finally {
      await q(`GRANT INSERT ON public.notifications TO service_role`);
    }

    // Q1 answer A: held back for this run — no email, no WhatsApp, no record.
    expect(mailsTo(w)).toEqual([]);
    expect(await rowsFor(w.biz)).toEqual([]);
    // S2b(b): the shop id lands in tags.businessId, which a raw capture would not do.
    const tags = vi.mocked(Sentry.captureException).mock.calls.map(c => (c[1] as { tags?: Record<string, string> })?.tags ?? {});
    const mine = tags.filter(t => t.businessId === w.biz.toLowerCase());
    expect(mine.length).toBeGreaterThan(0);
    expect(mine[0]).toMatchObject({ area: 'cron', op: 'reminder_record.insert', job: 'payout-nudge' });
  }, 120_000);

  it('AT-8 (F8): who is reminded, the wording and the figures are unchanged', async () => {
    const w = await eligible('n1573-at8');
    const fig = await figures(w.biz, 'NGN');
    s.mails.length = 0;
    expect((await nudge()).http).toBe(200);

    const mine = mailsTo(w);
    expect(mine).toHaveLength(1);
    // The first-payment wording and the money figure, exactly as before the fix.
    expect(mine[0].subject).toBe(`n1573-at8: You have ${formatCurrency(Number(fig.owed_now), 'NG' as CountryCode)} waiting!`);
    // The stored body is that same subject line, as the job already composed it.
    expect((await rowsFor(w.biz))[0].body).toBe(mine[0].subject);
  }, 120_000);

  it('AT-10 (S2, S3): the read matches its own kind and not the other one', async () => {
    const w = await eligible('n1573-at10');
    // The other kind, same shop, same table, inside the window: must not suppress.
    await q(`INSERT INTO public.notifications (business_id, type, channel, subject, body, metadata)
             VALUES ($1, 'system', 'email', 'other kind', 'other kind', '{"kind":"subscription_reminder"}'::jsonb)`, [w.biz]);
    s.mails.length = 0;
    expect((await nudge()).sent).toBe(1);
    expect(mailsTo(w)).toHaveLength(1);

    const { remindersSince } = await import('@/lib/notifications/reminder-record');
    const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    // Field by field, both directions, on one world that holds both kinds.
    expect((await remindersSince(h.service, { kind: 'payout_nudge', since })).has(w.biz)).toBe(true);
    expect((await remindersSince(h.service, { kind: 'subscription_reminder', since })).has(w.biz)).toBe(true);
    const rows = await rowsFor(w.biz);
    expect(rows.filter(r => (r.metadata as { kind?: string }).kind === 'payout_nudge')).toHaveLength(1);
    expect(rows.filter(r => (r.metadata as { kind?: string }).kind === 'subscription_reminder')).toHaveLength(1);
  }, 120_000);

  it('AT-11, AT-15 (S4, S4a, F9): the record precedes the send, so a failed send still suppresses', async () => {
    const w = await eligible('n1573-at11');
    const Sentry = await import('@sentry/nextjs');
    vi.mocked(Sentry.captureException).mockClear();
    const { sendEmail } = await import('@/lib/email/client');
    // The real contract: sendEmail resolves `{ success: false }` for a provider rejection
    // and for exhausted retries, and does not throw (lib/email/client.ts). A rejected
    // promise would not exercise the path the job actually meets.
    vi.mocked(sendEmail).mockResolvedValueOnce({ success: false, error: 'provider refused' } as never);
    s.mails.length = 0;
    expect((await nudge()).http).toBe(200);

    // The record is there even though the send failed: ordering proven by outcome.
    const rows = await rowsFor(w.biz);
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata).toMatchObject({ kind: 'payout_nudge' });
    // S4a: that shop is now suppressed, and the suppression is visible rather than silent.
    const tags = vi.mocked(Sentry.captureException).mock.calls.map(c => (c[1] as { tags?: Record<string, string> })?.tags ?? {});
    expect(tags.some(t => t.businessId === w.biz.toLowerCase() && t.job === 'payout-nudge')).toBe(true);
    s.mails.length = 0;
    expect((await nudge()).sent).toBe(0);
    expect(await rowsFor(w.biz)).toHaveLength(1);
  }, 120_000);

  it('AT-11, AT-15 (F9): a thrown send is reported too, not only a refused one', async () => {
    const w = await eligible('n1573-at11b');
    const Sentry = await import('@sentry/nextjs');
    vi.mocked(Sentry.captureException).mockClear();
    const { sendEmail } = await import('@/lib/email/client');
    vi.mocked(sendEmail).mockRejectedValueOnce(new Error('provider down'));
    s.mails.length = 0;
    expect((await nudge()).http).toBe(200);

    expect(await rowsFor(w.biz)).toHaveLength(1);
    const tags = vi.mocked(Sentry.captureException).mock.calls.map(c => (c[1] as { tags?: Record<string, string> })?.tags ?? {});
    expect(tags.some(t => t.businessId === w.biz.toLowerCase() && t.job === 'payout-nudge')).toBe(true);
  }, 120_000);

  it('AT-13 (S2a): the broadcast-history pair is never written', async () => {
    const w = await eligible('n1573-at13');
    expect((await nudge()).http).toBe(200);
    const [{ c }] = await q(
      `SELECT count(*)::int AS c FROM public.notifications
        WHERE business_id = $1 AND type = 'system' AND channel = 'whatsapp'`, [w.biz]);
    expect(c).toBe(0);
  }, 120_000);
});

void (null as unknown as Sale);
