/**
 * GET /api/admin/dashboard-summary (admin Dashboard requirements r5: S2, S2a,
 * S3a, S3b, S15, S15b, S18, S19, F37, F38, F42, Q4 A, §1.8).
 *
 * Real handler through the real requirePlatformAdmin (Supabase mocked at its
 * boundary): input checks, the role rules per part and per widget (absent,
 * not zero), donations left out for support and operations, the money shape
 * (fixed currencies at 0, other currencies, not recorded, total = fees +
 * plans, messaging not checked yet, reseller share basis), snapshot counts
 * without trends, and the latest-payments keys.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const f = vi.hoisted(() => ({
  role: 'admin', aal: 'aal2', valid: true, fail: '' as string, failHead: '' as string,
  selects: [] as Array<{ table: string; columns: string }>,
  writes: [] as string[],
  rpcCalls: [] as Array<Record<string, unknown>>,
  money: null as unknown,
  owedReads: 0,
  tables: {} as Record<string, any[]>,
  authClient: vi.fn(),
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: f.authClient }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getSession: async () => ({ data: { session: null } }) } }) }));
vi.mock('@/lib/logger', () => ({ logger: { withContext: () => ({ error: () => {}, warn: () => {}, info: () => {} }) } }));
vi.mock('@/lib/payouts/shop-figures', () => ({
  shopFigures: async () => (f.owedReads++, [
    { business_id: 'b1', name: 'One', payout_mode: 'platform_managed', currency: 'NGN', owed_now: 1500.5, debt: 0 },
    { business_id: 'b2', name: 'Two', payout_mode: 'platform_managed', currency: 'NGN', owed_now: -20, debt: 20 },
    { business_id: 'b3', name: 'Three', payout_mode: 'platform_managed', currency: 'GBP', refused: 'old_records' },
  ]),
}));

import { GET, OPTIONS } from '@/app/api/admin/dashboard-summary/route';
import * as route from '@/app/api/admin/dashboard-summary/route';
import { resetDashboardCache } from '@/lib/admin/dashboard-cache';
import { DASHBOARD_PAYMENT_KEYS } from '@/lib/admin/payments-list';

const like = (v: unknown, pattern: string) => typeof v === 'string'
  && new RegExp(`^${pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*')}$`).test(v);

function makeQuery(table: string) {
  const q: any = { conds: [] as Array<(r: any) => boolean>, offset: 0, end: Infinity, head: false, cols: '' };
  q.select = (columns: string, o?: { head?: boolean }) => { f.selects.push({ table, columns }); q.cols = columns; q.head = !!o?.head; return q; };
  q.eq = (k: string, v: unknown) => { q.conds.push((r: any) => r[k] === v); return q; };
  q.neq = (k: string, v: unknown) => { q.conds.push((r: any) => JSON.stringify(r[k] ?? null) !== v && r[k] !== v); return q; };
  q.in = (k: string, v: unknown[]) => { q.conds.push((r: any) => v.includes(r[k])); return q; };
  q.gte = (k: string, v: string) => { q.conds.push((r: any) => r[k] >= v); return q; };
  q.gt = (k: string, v: number) => { q.conds.push((r: any) => r[k] > v); return q; };
  q.lt = (k: string, v: string) => { q.conds.push((r: any) => r[k] < v); return q; };
  q.not = (k: string, op: string, v: string) => { if (op !== 'like') throw new Error(op); q.conds.push((r: any) => r[k] !== null && r[k] !== undefined && !like(r[k], v)); return q; };
  q.or = (expr: string) => {
    const parts = expr.split(',').map(p => p.split('.'));
    q.conds.push((r: any) => parts.some(([k, ...rest]) => {
      const op = rest.join('.');
      if (op === 'is.null') return r[k] === null || r[k] === undefined;
      if (op.startsWith('not.like.')) return r[k] !== null && r[k] !== undefined && !like(r[k], op.slice(9));
      throw new Error(op);
    }));
    return q;
  };
  q.orders = [] as Array<[string, boolean]>;
  q.order = (k: string, o?: { ascending?: boolean }) => { q.orders.push([k, o?.ascending !== false]); return q; };
  q.range = (a: number, b: number) => { q.offset = a; q.end = b; return q; };
  q.limit = (n: number) => { q.end = q.offset + n - 1; return q; };
  for (const w of ['insert', 'update', 'upsert', 'delete']) q[w] = () => { f.writes.push(`${table}.${w}`); return q; };
  q.then = (resolve: any) => {
    const error = f.fail === table || (q.head && f.failHead === table) ? { message: 'internal secret detail' } : null;
    const rows = (f.tables[table] || []).filter((r: any) => q.conds.every((c: any) => c(r)));
    rows.sort((a: any, b: any) => {
      for (const [k, asc] of q.orders) { const c = String(a[k] ?? '').localeCompare(String(b[k] ?? '')); if (c) return asc ? c : -c; }
      return 0;
    });
    if (q.head) return Promise.resolve({ count: error ? null : rows.length, data: null, error }).then(resolve);
    const picked = rows.slice(q.offset, Math.min(q.end + 1, rows.length, q.offset + 1000))
      .map((r: any) => Object.fromEntries(q.cols.split(',').map((c: string) => [c, r[c] ?? null])));
    return Promise.resolve({ data: error ? null : picked, error }).then(resolve);
  };
  return q;
}

const SQL_MONEY = {
  currencies: [
    { currency: 'NGN', fees: 4820000, reseller_share: 200000, plans: 5000000, customer_payments: 321000000 },
    { currency: 'GBP', fees: 1250, reseller_share: 0, plans: 5000, customer_payments: 62500 },
    { currency: 'GHS', fees: 12000, reseller_share: 0, plans: 0, customer_payments: 100000 },
    { currency: null, fees: 300000, reseller_share: 0, plans: 0, customer_payments: 0 },
  ],
  buckets: [{ bucket: '2026-12-07', currency: 'NGN', fees: 100, reseller_share: 0, plans: 200, customer_payments: 1000 }],
  shops: [{ business_id: 'shop-a', name: 'Shop A', currency: 'NGN', fees: 4820000, plans: 0, customer_payments: 321000000 }],
};

const today = new Date().toISOString();
const pay = (id: string, over: Record<string, unknown> = {}) => ({
  id, business_id: 'shop-a', booking_id: null, order_id: null, reservation_id: null, campaign_id: null, user_id: 'u-secret',
  amount: 100, refund_amount: 0, currency: 'NGN', gateway_reference: 'pi_secret', status: 'success', created_at: today, ...over,
});

beforeEach(() => {
  resetDashboardCache();
  f.role = 'admin'; f.aal = 'aal2'; f.valid = true; f.fail = ''; f.failHead = ''; f.selects = []; f.writes = []; f.rpcCalls = [];
  f.money = SQL_MONEY; f.owedReads = 0;
  f.tables = {
    businesses: [
      { id: 'shop-a', name: 'Shop A', category: 'salon', country_code: 'NG', status: 'active', verification_level: 'unverified', bot_code: 'shopa', created_at: today },
      { id: 'shop-b', name: 'Shop B', category: 'church', country_code: 'NG', status: 'pending', verification_level: 'verified', bot_code: null, created_at: today },
      { id: 'shop-c', name: 'Test shop', category: 'salon', country_code: 'GB', status: 'pending', verification_level: 'verified', bot_code: 'x', created_at: '2020-01-01T00:00:00Z' },
      { id: 'shop-d', name: 'Demo', category: 'salon', country_code: 'GB', status: 'pending', verification_level: 'verified', bot_code: 'test-1', created_at: '2020-01-01T00:00:00Z' },
      { id: 'shop-e', name: 'Gone', category: 'salon', country_code: 'GB', status: 'suspended', verification_level: 'verified', bot_code: 'e', created_at: '2020-01-01T00:00:00Z' },
    ],
    services: [{ id: 'svc-give', service_type: 'giving' }, { id: 'svc-cut', service_type: 'appointment' }],
    bookings: [
      { id: 'bk-give', business_id: 'shop-b', service_id: 'svc-give', channel: 'whatsapp', created_at: today },
      { id: 'bk-cut', business_id: 'shop-a', service_id: 'svc-cut', channel: 'whatsapp', created_at: today },
      { id: 'bk-web', business_id: 'shop-a', service_id: null, channel: 'web', created_at: '2020-01-01T00:00:00Z' },
    ],
    orders: [{ id: 'or-1', business_id: 'shop-a', created_at: today }],
    customer_profiles: [{ id: 'cp1', created_at: today }, { id: 'cp2', created_at: '2020-01-01T00:00:00Z' }],
    payments: [
      pay('p-don-fail', { status: 'failed', campaign_id: 'camp-1', business_id: 'shop-b' }),
      pay('p-fail', { status: 'failed' }),
      pay('p-give', { booking_id: 'bk-give', business_id: 'shop-b' }),
      pay('p-ok', {}),
    ],
    refunds: [{ id: 'rf1', amount: 30, payment_id: 'p-ok', status: 'awaiting_approval' }, { id: 'rf2', amount: 99, payment_id: 'p-ok', status: 'success' }],
    business_payouts: [
      { id: 'po1', net_amount: 1000.5, currency: 'NGN', status: 'pending', flags: [] },
      { id: 'po2', net_amount: 20, currency: null, status: 'pending', flags: [] },
      { id: 'po3', net_amount: 5, currency: 'GBP', status: 'held', flags: ['x'] },
    ],
    business_documents: [{ id: 'doc1', status: 'pending' }],
    reservations: [],
    support_tickets: [{ id: 't1', status: 'open' }, { id: 't2', status: 'waiting' }, { id: 't3', status: 'closed' }],
    alerts: [
      { id: 'al1', severity: 'warning', title: 'Old', business_id: 'shop-a', created_at: '2020-01-01T00:00:00Z' },
      { id: 'al2', severity: 'critical', title: 'New', business_id: 'shop-a', created_at: today },
    ],
    bot_sessions: [
      { id: 'bs1', is_active: true, current_step: 'select_capability' },
      { id: 'bs2', is_active: true, current_step: 'enter_donation_amount' },
      { id: 'bs3', is_active: true, current_step: null },
      { id: 'bs4', is_active: false, current_step: null },
    ],
    profiles: [{ id: 'u1', created_at: today }, { id: 'u2', created_at: '2020-01-01T00:00:00Z' }],
    business_capabilities: [
      { id: 'c1', business_id: 'shop-a', capability: 'appointment', is_enabled: true },
      { id: 'c2', business_id: 'shop-b', capability: 'appointment', is_enabled: true },
      { id: 'c3', business_id: 'shop-b', capability: 'giving', is_enabled: true },
      { id: 'c4', business_id: 'shop-a', capability: 'ordering', is_enabled: false },
    ],
    capability_overrides: [{ id: 'o1', business_id: 'shop-a' }, { id: 'o2', business_id: 'shop-a' }],
    llm_classifications: [{ id: 'l1', confidence: 0.9, llm_used: true, created_at: today }, { id: 'l2', confidence: 0.5, llm_used: false, created_at: today }],
  };
  f.authClient.mockReset().mockReturnValue({
    from: (t: string) => makeQuery(t),
    auth: {
      getClaims: async () => ({ data: f.valid ? { claims: { sub: 'actor', session_id: 'session', aal: f.aal } } : null }),
      getUser: async () => ({ data: { user: { id: 'actor', email: 'staff@example.invalid', app_metadata: { role: f.role } } } }),
    },
    rpc: (name: string, args: Record<string, unknown>) => {
      if (name === 'svc_admin_platform_money') {
        f.rpcCalls.push(args);
        return Promise.resolve(f.fail === 'rpc' ? { data: null, error: { message: 'x' } } : { data: f.money, error: null });
      }
      return { maybeSingle: async () => ({ data: { session_exists: true }, error: null }) };
    },
  });
});

const ORIGIN = 'https://admin-staging.waaiio.com';
const req = (query: string, auth = true) => new NextRequest(`https://staging.waaiio.com/api/admin/dashboard-summary${query}`, {
  headers: { Origin: ORIGIN, ...(auth ? { Authorization: 'Bearer test' } : {}) },
});
const q = (part: string, period = 'this_month', tz = 'Africa/Lagos') => `?part=${part}&period=${period}&tz=${encodeURIComponent(tz)}`;
const AUTH_TABLES = ['admin_audit_logs', 'admin_sessions'];
const reads = () => f.selects.filter(s => !AUTH_TABLES.includes(s.table));
const get = async (part: string, period?: string, tz?: string) => {
  const res = await GET(req(q(part, period, tz)));
  return { status: res.status, body: await res.json(), res };
};

describe('access and input (S2, S2a)', () => {
  it('refuses a non-staff role, aal1, an invalid and an absent session before reading', async () => {
    f.role = 'customer'; expect((await GET(req(q('counts')))).status).toBe(403);
    f.role = 'admin'; f.aal = 'aal1'; expect((await GET(req(q('counts')))).status).toBe(403);
    f.aal = 'aal2'; f.valid = false; expect((await GET(req(q('counts')))).status).toBe(403);
    f.valid = true; expect((await GET(req(q('counts'), false))).status).toBe(403);
    expect(reads()).toHaveLength(0);
  });

  it('is GET only (no other method is exported) and answers preflight for GET', async () => {
    expect(Object.keys(route).filter(k => /^[A-Z]+$/.test(k)).sort()).toEqual(['GET', 'OPTIONS']);
    const res = await OPTIONS(req(q('counts')));
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-methods')).toContain('GET');
  });

  it('400 for an unknown period, time zone or part, before reading', async () => {
    expect((await get('counts', 'this_week')).status).toBe(400);
    expect((await get('counts', 'this_month', 'Mars/Base')).status).toBe(400);
    expect((await get('counts', 'this_month', '+01:00')).status).toBe(400);
    expect((await get('everything')).status).toBe(400);
    expect(reads()).toHaveLength(0);
  });

  for (const role of ['support', 'operations']) it(`${role}: money and owed are 403 (Owner Q4 A), with no read`, async () => {
    f.role = role;
    expect((await get('money')).status).toBe(403);
    expect((await get('owed')).status).toBe(403);
    expect(reads()).toHaveLength(0);
    expect(f.rpcCalls).toHaveLength(0);
  });

  it('echoes the time zone and the window, no-store, never writes', async () => {
    const { body, res } = await get('counts', 'this_month', 'Africa/Lagos');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(body.tz).toBe('Africa/Lagos');
    expect(body.from).toMatch(/T23:00:00\.000Z$/); // 00:00 on the 1st in Lagos
    expect(body.previous.from).toMatch(/T23:00:00\.000Z$/);
    expect(f.writes).toEqual([]);
  });

  it('a failed read gives a generic error, never figures', async () => {
    f.fail = 'businesses';
    const { status, body } = await get('counts');
    expect(status).toBe(503);
    expect(JSON.stringify(body)).not.toContain('secret');
  });
});

describe('counts (F19, S3a, S3b, F38)', () => {
  it('admin: shops, live, suspended, new, active, bookings, orders, customer records; snapshot counts carry no trend', async () => {
    const { body } = await get('counts');
    expect(body.shops).toMatchObject({ total: 5, live: 1, suspended: 1 });
    expect(typeof body.shops.total).toBe('number');
    expect(body.shops.new).toMatchObject({ count: 2, trend: { direction: 'new' } });
    expect(body.shops.active_in_period.count).toBe(2); // shop-a and shop-b (the donation payment's shop)
    expect(body.bookings.count).toBe(2);
    expect(body.orders.count).toBe(1);
    expect(body.customers).toEqual({ basis: 'records', total: 2, new: { count: 1, previous: 0, trend: { direction: 'new' } } });
  });

  it('admin: kept head counts — open tickets, booking channels, 5 newest alerts, bot sessions, users (F23)', async () => {
    const { body } = await get('counts');
    expect(body.tickets_open).toBe(2);
    expect(body.booking_channels).toEqual({ whatsapp: 2, web: 0 });
    expect(body.alerts_recent.map((a: any) => [a.id, a.business_name])).toEqual([['al2', 'Shop A'], ['al1', 'Shop A']]);
    expect(Object.keys(body.alerts_recent[0]).sort()).toEqual(['business_name', 'created_at', 'id', 'severity', 'title']);
    expect(body.bot_sessions_active).toBe(3);
    expect(body.users).toEqual({ total: 2, new: { count: 1, previous: 0, trend: { direction: 'new' } } });
  });

  it('operations: bot sessions without crowdfunding steps, Giving bookings out of the channels, no users', async () => {
    f.role = 'operations';
    const { body } = await get('counts');
    expect(body.bot_sessions_active).toBe(2);
    expect(body.booking_channels).toEqual({ whatsapp: 1, web: 0 });
    expect(body.users).toBeUndefined();
    expect(reads().some(r => r.table === 'profiles')).toBe(false);
    expect(reads().filter(r => r.table === 'services' && r.columns === 'id')).toHaveLength(1); // the giving services list, read once (was 4)
  });

  for (const role of ['support', 'finance']) it(`${role}: tickets and alerts, but no bot sessions or users`, async () => {
    f.role = role;
    const { body } = await get('counts');
    expect(body.tickets_open).toBe(2);
    expect(body.alerts_recent).toHaveLength(2);
    expect(body.bot_sessions_active).toBeUndefined();
    expect(body.users).toBeUndefined();
    expect(reads().some(r => r.table === 'bot_sessions' || r.table === 'profiles')).toBe(false);
  });

  for (const role of ['support', 'operations']) it(`${role}: no customers, Giving bookings and payments left out`, async () => {
    f.role = role;
    const { body } = await get('counts');
    expect(body.customers).toBeUndefined();
    expect(body.bookings.count).toBe(1);
    expect(body.shops.active_in_period.count).toBe(1); // only shop-a: the Giving booking and payments are not counted
    expect(reads().some(r => r.table === 'payments')).toBe(false);
    expect(reads().some(r => r.table === 'customer_profiles')).toBe(false);
  });

  it('finance gets customer records; All time has no trend', async () => {
    f.role = 'finance';
    const { body } = await get('counts', 'all_time');
    expect(body.customers.total).toBe(2);
    expect(body.previous).toBeNull();
    expect(body.bookings.trend).toEqual({ direction: 'none' });
  });

  it('a donation-scope read error fails the widget rather than counting donations', async () => {
    f.role = 'support'; f.fail = 'services';
    expect((await get('counts')).status).toBe(503);
  });
});

describe('action strip (F37, F22)', () => {
  it('admin: every item; demo shops left out of shops waiting', async () => {
    const { body } = await get('action');
    expect(body.items).toEqual({
      refunds_needing_approval: 1, held_payouts: 1, flagged_payouts: 1,
      shops_waiting_approval: 1, unverified_live_shops: 1, pending_verification_documents: 1,
      failed_payments_today: { count: 2, capped: false },
    });
  });

  it('finance: refunds and payouts, no shop items, no verification documents', async () => {
    f.role = 'finance';
    expect(Object.keys((await get('action')).body.items).sort()).toEqual(['failed_payments_today', 'flagged_payouts', 'held_payouts', 'refunds_needing_approval']);
  });

  for (const role of ['support', 'operations']) it(`${role}: shop items and failed payments today without donations`, async () => {
    f.role = role;
    const { body } = await get('action');
    expect(body.items).toEqual({ shops_waiting_approval: 1, unverified_live_shops: 1, failed_payments_today: { count: 1, capped: false } });
  });
});

describe('money (F16, F16b, F42, S4, S19, Q3 A)', () => {
  it('fixed currencies always, 0 when empty; other currencies and not recorded apart; total = fees + plans', async () => {
    const { status, body } = await get('money');
    expect(status).toBe(200);
    expect(body.currencies.map((c: any) => c.currency)).toEqual(['NGN', 'USD', 'GBP', 'CAD']);
    const ngn = body.currencies[0];
    expect(ngn).toMatchObject({ total: 98200, fees: 48200, plans: 50000, messaging: null, reseller_share: 2000,
      reseller_share_basis: 'recorded_before_refunds', customer_payments: 3210000 });
    expect(body.currencies[1]).toMatchObject({ currency: 'USD', total: 0, fees: 0, plans: 0, customer_payments: 0 });
    expect(body.currencies[2]).toMatchObject({ currency: 'GBP', total: 62.5, fees: 12.5, plans: 50, customer_payments: 625 });
    expect(body.other_currencies.map((c: any) => [c.currency, c.total])).toEqual([['GHS', 120]]);
    expect(body.not_recorded).toMatchObject({ currency: null, fees: 3000 });
    expect(body.messaging_status).toBe('not_checked');
    expect(ngn.trend.total).toEqual({ direction: 'same' }); // the mock returns the same figures for both windows
  });

  it('calls the one function three times: period (top 5 shops), previous period, weekly series', async () => {
    await get('money');
    expect(f.rpcCalls).toHaveLength(3);
    expect(f.rpcCalls[0]).toMatchObject({ p_tz: 'Africa/Lagos', p_bucket: null, p_top_shops: 5 });
    expect(f.rpcCalls[1]).toMatchObject({ p_bucket: null, p_top_shops: 0 });
    expect(f.rpcCalls[2]).toMatchObject({ p_bucket: 'week', p_top_shops: 0 });
    expect(Object.keys(f.rpcCalls[0]).sort()).toEqual(['p_bucket', 'p_from', 'p_to', 'p_top_shops', 'p_tz']);
  });

  it('weekly series per fixed currency with empty weeks at 0; top shops per currency', async () => {
    const { body } = await get('money');
    expect(body.weekly.weeks.length).toBe(12);
    expect(body.weekly.series.NGN.map((w: any) => w.week)).toEqual(body.weekly.weeks);
    for (const w of body.weekly.series.NGN) {
      if (w.week === '2026-12-07') expect(w).toEqual({ week: w.week, total: 3, fees: 1, plans: 2, customer_payments: 10 });
      else expect(w).toEqual({ week: w.week, total: 0, fees: 0, plans: 0, customer_payments: 0 });
    }
    expect(body.weekly.series.USD.every((w: any) => w.total === 0)).toBe(true);
    expect(body.top_shops.NGN).toEqual([{ business_id: 'shop-a', name: 'Shop A', revenue: 48200, fees: 48200, plans: 0, customer_payments: 3210000 }]);
    expect(body.top_shops.USD).toEqual([]);
    expect(JSON.stringify(body.top_shops)).not.toMatch(/user_id|email|phone/);
  });

  it('F18: successful and failed payments per listed week, from head counts; donations count for admin/finance; empty weeks 0', async () => {
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString();
    f.tables.payments.push(pay('p-old', { created_at: eightDaysAgo }), pay('p-ancient', { status: 'failed', created_at: '2001-01-01T00:00:00Z' }));
    for (const role of ['admin', 'finance']) {
      f.role = role; resetDashboardCache(); f.selects = [];
      const { body } = await get('money');
      const counts = body.weekly.payment_counts;
      expect(counts.map((w: any) => w.week)).toEqual(body.weekly.weeks);
      const last = counts[counts.length - 1];
      // This week: p-ok and p-give succeeded, p-fail and the failed donation failed.
      expect(last).toEqual({ week: last.week, success: 2, failed: 2 });
      // p-old (8 days back) is in an earlier listed week, counted once.
      expect(counts.slice(0, -1).reduce((n: number, w: any) => n + w.success, 0)).toBe(1);
      expect(counts.reduce((n: number, w: any) => n + w.failed, 0)).toBe(2); // 2001 is outside every week
      // Head counts only: no payment rows are read for the chart.
      const paymentRowReads = f.selects.filter(x => x.table === 'payments' && x.columns !== 'id' && x.columns !== 'id,currency');
      expect(paymentRowReads).toEqual([]);
    }
  });

  it('F18: a failed payment count fails the money part (no partial chart)', async () => {
    // Only the head counts on payments fail; every other payments read works.
    f.failHead = 'payments';
    expect((await get('money')).status).toBe(503);
    f.failHead = '';
    expect((await get('money')).status).toBe(200);
  });

  it('payout records and refunds waiting per currency; NULL currency is its own line', async () => {
    const { body } = await get('money');
    expect(body.payouts_waiting).toEqual({
      pending: [{ currency: 'NGN', count: 1, amount: 1000.5 }, { currency: null, count: 1, amount: 20 }], held: 1, flagged: 1,
    });
    expect(body.refunds_waiting).toEqual({ count: 1, by_currency: [{ currency: 'NGN', count: 1, amount: 30 }] });
  });

  it('no "not yet collected" figure and no Trial wording anywhere (§1.8, F29)', async () => {
    const text = JSON.stringify((await get('money')).body);
    expect(text).not.toMatch(/collected|trial|waived/i);
  });

  it('is cached for 5 minutes with the window it was worked out for; refresh=1 reads again, at most every 30 s', async () => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-12-10T10:00:00Z'));
    const first = (await get('money')).body;
    vi.setSystemTime(new Date('2026-12-10T10:02:00Z'));
    const hit = (await get('money')).body;
    expect(f.rpcCalls).toHaveLength(3);
    expect([hit.from, hit.to, hit.updated_at]).toEqual([first.from, first.to, first.updated_at]);
    await GET(req(`${q('money')}&refresh=1`));
    expect(f.rpcCalls).toHaveLength(6);
    vi.setSystemTime(new Date('2026-12-10T10:02:20Z'));
    await GET(req(`${q('money')}&refresh=1`)); // within 30 s of the last read: served from the cache
    expect(f.rpcCalls).toHaveLength(6);
    vi.setSystemTime(new Date('2026-12-10T10:07:30Z'));
    await get('money'); // past 5 minutes
    expect(f.rpcCalls).toHaveLength(9);
  });

  it('a failed money read is an error, never zeros', async () => {
    f.fail = 'rpc';
    expect((await get('money')).status).toBe(503);
  });
});

afterEach(() => { vi.useRealTimers(); });

describe('kept sections (F23, S3a, S3b)', () => {
  it('admin: by category with payments per currency, feature adoption, overrides, AI intent', async () => {
    const { status, body } = await get('kept');
    expect(status).toBe(200);
    expect(body.by_category).toEqual([
      { category: 'salon', shops: 1, bookings: 1, payments: [{ currency: 'NGN', amount: 100 }] },
    ]);
    expect(body.feature_adoption).toEqual([{ capability: 'appointment', count: 2 }, { capability: 'giving', count: 1 }]);
    expect(body.capability_overrides).toEqual({ shops: 1 });
    expect(body.ai_intent).toEqual({ total: 2, llm_used: 1, average_confidence: 0.7 });
  });

  it('finance: categories with money; no adoption, overrides or AI', async () => {
    f.role = 'finance';
    const { body } = await get('kept');
    expect(body.by_category[0].payments).toBeDefined();
    expect(body.feature_adoption).toBeUndefined();
    expect(body.ai_intent).toBeUndefined();
  });

  for (const role of ['support', 'operations']) it(`${role}: categories without money and without Giving bookings`, async () => {
    f.role = role;
    f.tables.businesses[1].status = 'active'; // the church shop with the Giving booking
    const { body } = await get('kept');
    const church = body.by_category.find((c: any) => c.category === 'church');
    expect(church).toEqual({ category: 'church', shops: 1, bookings: 0 });
    expect(JSON.stringify(body)).not.toContain('payments');
    expect(reads().some(r => r.table === 'payments' || r.table === 'llm_classifications')).toBe(false);
    expect(body.ai_intent).toBeUndefined();
    expect(body.feature_adoption !== undefined).toBe(role === 'operations');
  });

  it('one section over the size cap says so without hiding the others (F27)', async () => {
    f.tables.business_capabilities = Array.from({ length: 50_000 }, (_, i) => ({ id: `c${String(i).padStart(6, '0')}`, business_id: 'shop-a', capability: 'x', is_enabled: true }));
    const { status, body } = await get('kept');
    expect(status).toBe(200);
    expect(body.feature_adoption).toEqual({ error: 'too_large' });
    expect(body.by_category[0].category).toBe('salon');
    expect(body.capability_overrides).toEqual({ shops: 1 });
    expect(body.ai_intent.total).toBe(2);
  });

  it('a failed read is an error, never figures', async () => {
    f.fail = 'business_capabilities';
    expect((await get('kept')).status).toBe(503);
  });
});

describe('time zone spelling (S2a)', () => {
  it('a lower-case zone name is canonicalised for the window, the SQL call and the answer', async () => {
    const { status, body } = await get('money', 'this_month', 'europe/london');
    expect(status).toBe(200);
    expect(body.tz).toBe('Europe/London');
    expect(f.rpcCalls.every(c => c.p_tz === 'Europe/London')).toBe(true);
    expect((await get('counts', 'this_month', 'africa/lagos')).body.tz).toBe('Africa/Lagos');
  });
});

describe('owed now (F20a, S8)', () => {
  it('is cached for 5 minutes per role, period and zone; refresh=1 reads again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-12-10T10:00:00Z'));
    await get('owed'); await get('owed');
    expect(f.owedReads).toBe(1);
    vi.setSystemTime(new Date('2026-12-10T10:01:00Z'));
    await GET(req(`${q('owed')}&refresh=1`));
    expect(f.owedReads).toBe(2);
    f.role = 'finance'; await get('owed');
    expect(f.owedReads).toBe(3);
  });

  it('admin and finance: the owed-summary sum, refused shops listed and counted, never added', async () => {
    for (const role of ['admin', 'finance']) {
      f.role = role;
      const { body } = await get('owed');
      expect(body.currencies).toEqual({ NGN: { owed_now: 1500.5, owed_by_shops: 20, shops: 2 } });
      expect(body.refused).toEqual([{ business_id: 'b3', name: 'Three', currency: 'GBP', reason: 'old_records' }]);
      expect(body.refused_count).toBe(1);
    }
  });
});

describe('latest payments (F46, S15b, S18)', () => {
  it('admin: newest first with exactly the dashboard keys', async () => {
    const { body } = await get('latest');
    expect(body.data).toHaveLength(4);
    for (const row of body.data) expect(Object.keys(row).sort()).toEqual([...DASHBOARD_PAYMENT_KEYS].sort());
    expect(JSON.stringify(body.data)).not.toMatch(/u-secret|pi_secret|campaign|booking_id|user_id/);
    expect(body.data[0].business_name).toBeTruthy();
    expect(body.more).toBe(false);
  });

  for (const role of ['support', 'operations', 'finance']) it(`${role}: ${role === 'finance' ? 'donations shown' : 'donations removed'}`, async () => {
    f.role = role;
    const ids = (await get('latest')).body.data.map((p: any) => p.id).sort();
    expect(ids).toEqual(role === 'finance' ? ['p-don-fail', 'p-fail', 'p-give', 'p-ok'] : ['p-fail', 'p-ok']);
  });
});
