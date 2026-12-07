/**
 * Admin Dashboard owed now and both custody routes on real PostgreSQL 17 (a
 * clone of the catalog oracle's database). Requirements r5: S7, S8, F20;
 * docs/MERCHANT_PAYMENT_CUSTODY_POLICY.md.
 *
 *   Waaiio-held     a sale Waaiio holds adds to owed now, equal to the one sum
 *                   (svc_payout_figures) and to the Finance owed-summary route
 *   merchant-held   a sale paid into the shop's own account (is_direct_transfer)
 *                   adds its fee to Waaiio's revenue but never to owed now
 *   one fee         a second fee row for the same payment is refused (M586), so a
 *                   fee is never counted twice
 *   same answer     the Dashboard's owed part equals the owed-summary route's
 *                   output, refused shops listed and counted, never added
 *
 * Read only. Fails, never skips, without a disposable local database.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { NextRequest } from 'next/server';

const s = vi.hoisted(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://localhost:1'; process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'x';
  return { role: 'admin' };
});
vi.mock('@/lib/supabase/service', async () => { const { h } = await import('./fixtures/refund-fix-world'); return { createServiceClient: () => h.service }; });
vi.mock('@/lib/supabase/server', async () => { const { h } = await import('./fixtures/refund-fix-world'); return { createClient: async () => h.auth }; });
vi.mock('@supabase/supabase-js', async (orig) => { const { h } = await import('./fixtures/refund-fix-world'); return { ...(await orig() as object), createClient: () => h.service }; });
vi.mock('@/lib/admin-auth', () => ({ requirePlatformAdmin: async () => ({ id: 'a', userId: 'a', role: s.role, aal: 'aal2', sessionId: 's' }) }));
vi.mock('@/lib/logger', () => ({ logger: { withContext: () => ({ error: () => {}, warn: () => {}, info: () => {} }) } }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));

import { GET as dashboard } from '@/app/api/admin/dashboard-summary/route';
import { GET as owedSummaryRoute } from '@/app/api/admin/payouts/owed-summary/route';
import { resetDashboardCache } from '@/lib/admin/dashboard-cache';
import { shopFigures } from '@/lib/payouts/shop-figures';
import { World, h, hostedGrants } from './fixtures/refund-fix-world';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the admin dashboard owed tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

pg.types.setTypeParser(1700, Number);
let pool: pg.Pool;
let held: World, own: World;
const ownPayment = randomUUID();
const q = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows;
const get = async (role: string, part = 'owed', period = 'this_month') => {
  s.role = role; resetDashboardCache();
  const res = await dashboard(new NextRequest(`https://staging.waaiio.com/api/admin/dashboard-summary?part=${part}&period=${period}&tz=UTC`));
  return { status: res.status, body: await res.json() };
};

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: url, max: 6 });
  const [{ v }] = await q(`SELECT current_setting('server_version_num')::int AS v`);
  if (v < 170000 && process.env.M592_ALLOW_PG16 !== '1') throw new Error('PostgreSQL 17 required (production runs 17)');
  await hostedGrants(pool);
  // Waaiio-held: a 100,000 NGN booking paid to Waaiio, its fee recorded by the app.
  held = new World(pool); await held.init('Held shop');
  await held.pay({ amount: 100000, at: new Date(Date.now() - 60_000).toISOString() });
  // Merchant-held: the shop's own account got the money (is_direct_transfer), the fee was split off at payment time.
  own = new World(pool); await own.init('Own account shop');
  await q(`INSERT INTO public.payments (id, business_id, amount, currency, gateway, gateway_reference, status, created_at, paid_at)
    VALUES ($1, $2, 50000, 'NGN', 'paystack', $3, 'success', now() - interval '1 minute', now() - interval '1 minute')`, [ownPayment, own.biz, `m592o-${ownPayment}`]);
  await q(`INSERT INTO public.platform_fees (business_id, payment_id, is_direct_transfer, transaction_amount, fee_percentage, fee_flat, fee_total, waived, tier, created_at)
    VALUES ($1, $2, true, 50000, 3, 0, 1500, false, 'free', now() - interval '1 minute')`, [own.biz, ownPayment]);
});
afterAll(async () => { await pool?.end(); });

describe('owed now (S7, S8)', () => {
  it('a Waaiio-held sale is owed, equal to the one sum; a merchant-held sale is never owed', async () => {
    const figures = await shopFigures(h.service, { onlySplit: false });
    const heldRow = figures.find(f => f.business_id === held.biz);
    expect(heldRow && 'owed_now' in heldRow ? heldRow.owed_now : null).toBeGreaterThan(0);
    const [{ r }] = await q(`SELECT public.svc_payout_figures($1, 'NGN') AS r`, [held.biz]);
    expect(heldRow && 'owed_now' in heldRow ? heldRow.owed_now : null).toBe(Number(r.owed_now));
    expect(figures.find(f => f.business_id === own.biz)).toBeUndefined();
  });

  it('the Dashboard owed part equals the Finance owed-summary route, for admin and finance', async () => {
    s.role = 'admin';
    const finance = await (await owedSummaryRoute(new NextRequest('https://staging.waaiio.com/api/admin/payouts/owed-summary'))).json();
    for (const role of ['admin', 'finance']) {
      const { status, body } = await get(role);
      expect(status).toBe(200);
      expect(body.currencies).toEqual(finance.currencies);
      expect(body.refused).toEqual(finance.refused);
      expect(body.refused_count).toBe(finance.refused.length);
    }
    const heldOwed = (await shopFigures(h.service, { onlySplit: false })).filter(f => 'owed_now' in f && f.currency === 'NGN')
      .reduce((sum, f) => sum + Math.max(0, (f as { owed_now: number }).owed_now), 0);
    expect(finance.currencies.NGN.owed_now).toBe(Math.round(heldOwed * 100) / 100);
  });

  it('support and operations cannot read owed now', async () => {
    for (const role of ['support', 'operations']) expect((await get(role)).status).toBe(403);
  });
});

describe('both custody routes in revenue (S7)', () => {
  it('the merchant-held fee counts in Waaiio revenue, once; a second fee row for the same payment is refused (M586)', async () => {
    const { body } = await get('admin', 'money', 'all_time');
    const [{ fees }] = await q(`SELECT sum(f.fee_total) AS fees FROM public.platform_fees f JOIN public.payments p ON p.id = f.payment_id
      WHERE f.waived = false AND f.refunded_at IS NULL AND p.currency = 'NGN'`);
    expect(body.currencies[0].currency).toBe('NGN');
    expect(body.currencies[0].fees).toBe(Number(fees));
    expect(Number(fees)).toBeGreaterThanOrEqual(1500 + 3000);
    await expect(q(`INSERT INTO public.platform_fees (business_id, payment_id, is_direct_transfer, transaction_amount, fee_percentage, fee_flat, fee_total, waived, tier)
      VALUES ($1, $2, true, 50000, 3, 0, 1500, false, 'free')`, [own.biz, ownPayment])).rejects.toThrow(/duplicate key|unique/);
  });
});
