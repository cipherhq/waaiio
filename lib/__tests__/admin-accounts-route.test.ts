/**
 * Admin redesign step 5 (PR-4a, F29, S12d; Owner D3 "Yes, as listed"):
 * GET /api/admin/accounts — read-only Accounts rows and one shop's totals for
 * support and operations.
 *
 * Runs the real handler through the real requirePlatformAdmin (Supabase mocked
 * at its boundary, as admin-staff-read-service.test.ts does): role matrix,
 * aal1 / no session refused, fixed field lists, per-currency totals (never one
 * cross-currency sum), input checks, generic errors, and no payout / bank /
 * payout-account reads or writes.
 *
 * Totals come from the shared money sum `svc_admin_finance_money` (M594, item 2
 * SF-2). Here its answer is a fixed fake; the SQL rules themselves (waived fees
 * left out, currency normalised, every row past 1,000, one shop only) are proved
 * on real PostgreSQL in admin-finance-money-594.pg.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { readFileSync } from 'node:fs';

const f = vi.hoisted(() => ({
  role: 'admin', aal: 'aal2', valid: true, fail: '' as string,
  selects: [] as Array<{ table: string; columns: string }>,
  writes: [] as string[],
  tables: {} as Record<string, any[]>,
  money: null as any,
  moneyError: null as null | { message: string },
  moneyCalls: [] as Array<Record<string, unknown>>,
  logs: [] as unknown[],
  authClient: vi.fn(),
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: f.authClient }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getSession: async () => ({ data: { session: null } }) } }) }));
vi.mock('@/lib/logger', () => ({ logger: { withContext: (ctx: unknown) => ({ error: (...a: unknown[]) => f.logs.push(ctx, ...a), warn: () => {}, info: () => {} }) } }));

import { GET, OPTIONS } from '@/app/api/admin/accounts/route';
import { ADMIN_ACCOUNT_FIELDS } from '@/lib/admin-staff-read-fields';

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ORIGIN = 'https://admin-staging.waaiio.com';

function makeQuery(table: string) {
  // PostgREST max-rows: every response is capped at 1,000 rows, as in production.
  const q: any = { cols: '', conds: [] as Array<(r: any) => boolean>, offset: 0, end: Infinity, max: 1000 };
  q.select = (columns: string) => { f.selects.push({ table, columns }); q.cols = columns; return q; };
  q.eq = (key: string, value: unknown) => { q.conds.push((r: any) => r[key] === value); return q; };
  q.in = (key: string, values: unknown[]) => { q.conds.push((r: any) => values.includes(r[key])); return q; };
  q.is = (key: string, value: unknown) => { q.conds.push((r: any) => (r[key] ?? null) === value); return q; };
  q.order = () => q;
  q.limit = (n: number) => { q.max = Math.min(n, 1000); return q; };
  q.range = (start: number, end: number) => { q.offset = start; q.end = end; return q; };
  for (const w of ['insert', 'update', 'upsert', 'delete', 'rpc']) q[w] = () => { f.writes.push(`${table}.${w}`); return q; };
  q.then = (resolve: any) => {
    const rows = (f.tables[table] || []).filter((r: any) => q.conds.every((c: any) => c(r)));
    const picked = rows.slice(q.offset, Math.min(q.end + 1, q.offset + q.max, rows.length))
      .map((r: any) => Object.fromEntries(q.cols.split(',').map((c: string) => [c, r[c]])));
    return Promise.resolve({ data: picked, error: f.fail === table ? { message: 'internal secret detail' } : null }).then(resolve);
  };
  return q;
}

const shop = (id: string, name: string, created: string) => ({
  id, name, slug: name.toLowerCase(), bot_code: name.toUpperCase(), category: 'salon', flow_type: 'appointment', country_code: 'NG',
  subscription_tier: 'growth', status: 'active', phone: '+2348011112222', email: 'shop@example.invalid',
  verification_level: 'basic', verification_status: 'approved', created_at: created,
  // Fields support and operations must never receive (Owner D3):
  payout_mode: 'platform_managed', payout_limit_monthly: 5000, assigned_channel_id: 'chan-secret',
  custom_fee_percentage: 1.5, custom_fee_flat: 10, payment_channels: ['card'], messaging_suspended: false, city: 'Lagos', owner_id: 'owner-secret',
});

beforeEach(() => {
  f.role = 'admin'; f.aal = 'aal2'; f.valid = true; f.fail = ''; f.selects = []; f.writes = []; f.logs = [];
  f.tables = {
    businesses: [shop(A, 'Alpha', '2026-11-02T00:00:00Z'), shop(B, 'Beta', '2026-11-01T00:00:00Z')],
    payout_accounts: [{ business_id: A, account_number_last4: '1234' }],
    business_payouts: [{ business_id: A, net_amount: 40, status: 'paid' }],
    business_bank_accounts: [{ business_id: A, account_number_last4: '9999' }],
  };
  // The M594 answer per shop, in cents (zero lines are dropped by the route).
  const line = (currency: string | null, o: Record<string, number>) => ({ currency, fees: 0, reseller_share: 0, plans: 0,
    customer_payments: 0, fees_direct: 0, fees_gateway: 0, provider_fees: 0, gross: 0, payments: 0, refunded_on_payments: 0, refunds: 0, delivery_refunds: 0, ...o });
  f.moneyError = null; f.moneyCalls = [];
  f.money = {
    [A]: [
      line('GBP', { gross: 3000, payments: 1, fees: 300, provider_fees: 100, customer_payments: 3000 }),
      line('NGN', { gross: 15000, payments: 2, refunded_on_payments: 7000, fees: 900, provider_fees: 200, refunds: 7000 }),
      line('ZAR', { plans: 5000 }),
      line(null, { gross: 700, payments: 1, fees: 100, provider_fees: 100 }),
    ],
    [B]: [line('NGN', { gross: 50000, payments: 1, customer_payments: 50000 })],
  };
  const sums = (args: Record<string, unknown>) => ({
    currencies: f.money[args.p_business_id as string] ?? [],
    // Payout and breakdown figures the route must never pass on.
    payouts: [{ currency: 'NGN', paid_out: 4000, outstanding: 1 }], months: [], payment_status: [],
    payout_status: [{ status: 'paid', currency: 'NGN', count: 1, amount: 4000 }], gateways: [], categories: [], countries: [],
    waaiio_delivery_refunds: [{ currency: 'NGN', count: 1, amount: 230000 }],
  });
  f.authClient.mockReset().mockReturnValue({
    from: (t: string) => makeQuery(t),
    auth: {
      getClaims: async () => ({ data: f.valid ? { claims: { sub: 'actor', session_id: 'session', aal: f.aal } } : null }),
      getUser: async () => ({ data: { user: { id: 'actor', email: 'staff@example.invalid', app_metadata: { role: f.role } } } }),
    },
    rpc: (name: string, args: Record<string, unknown>) => {
      if (name === 'check_session_exists') return { maybeSingle: async () => ({ data: { session_exists: true }, error: null }) };
      f.moneyCalls.push({ name, ...args });
      return Promise.resolve(f.moneyError ? { data: null, error: f.moneyError } : { data: sums(args), error: null });
    },
  });
});

const req = (query = '', auth = true) => new NextRequest(`https://staging.waaiio.com/api/admin/accounts${query}`, {
  headers: { Origin: ORIGIN, ...(auth ? { Authorization: 'Bearer test' } : {}) },
});
const AUTH_TABLES = ['admin_audit_logs', 'admin_sessions'];
const reads = () => f.selects.filter(s => !AUTH_TABLES.includes(s.table));
const LIST_KEYS = ADMIN_ACCOUNT_FIELDS.split(',').sort();
const NEVER = ['payout_mode', 'payout_limit_monthly', 'assigned_channel_id', 'custom_fee_percentage', 'custom_fee_flat', 'payment_channels', 'messaging_suspended', 'city', 'owner_id'];

describe('access', () => {
  for (const role of ['admin', 'support', 'operations']) it(`${role} (aal2) reads the list`, async () => {
    f.role = role;
    const res = await GET(req());
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect((await res.json()).data.map((s: any) => s.id)).toEqual([A, B]);
  });

  for (const role of ['finance', 'customer']) it(`refuses ${role} before reading`, async () => {
    f.role = role;
    expect((await GET(req())).status).toBe(403);
    expect((await GET(req(`?id=${A}`))).status).toBe(403);
    expect(reads()).toHaveLength(0);
  });

  it('refuses aal1, invalid and absent sessions before reading', async () => {
    f.aal = 'aal1'; expect((await GET(req())).status).toBe(403);
    f.aal = 'aal2'; f.valid = false; expect((await GET(req())).status).toBe(403);
    f.valid = true; expect((await GET(req('', false))).status).toBe(403);
    expect(reads()).toHaveLength(0);
  });

  it('preflight allows only GET', async () => {
    const res = await OPTIONS(req());
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-methods')).toBe('GET, OPTIONS');
  });
});

describe('fields: exactly the Owner-approved list (D3)', () => {
  for (const role of ['support', 'operations']) it(`${role}: list and one shop carry only the approved fields`, async () => {
    f.role = role;
    const list = (await (await GET(req())).json()).data;
    for (const row of list) expect(Object.keys(row).sort()).toEqual(LIST_KEYS);
    const one = await (await GET(req(`?id=${A}`))).json();
    expect(Object.keys(one.data).sort()).toEqual(LIST_KEYS);
    const text = JSON.stringify([list, one]);
    for (const hidden of NEVER) expect(text).not.toContain(hidden);
    for (const secret of ['chan-secret', 'owner-secret', 'Lagos', '1234', '9999']) expect(text).not.toContain(secret);
  });

  it('the field list itself has no payout, fee-setting, channel, suspension, city or owner field', () => {
    expect(LIST_KEYS).toEqual(['bot_code', 'category', 'country_code', 'created_at', 'email', 'flow_type', 'id', 'name', 'phone', 'slug', 'status', 'subscription_tier', 'verification_level', 'verification_status']);
  });

  it('reads only businesses with the fixed list, and the one money sum for one shop; never writes', async () => {
    f.role = 'support';
    await GET(req());
    await GET(req(`?id=${A}`));
    expect([...new Set(reads().map(r => r.table))]).toEqual(['businesses']);
    for (const r of reads()) expect(r.columns).toBe(ADMIN_ACCOUNT_FIELDS);
    expect(f.moneyCalls).toEqual([{ name: 'svc_admin_finance_money', p_from: null, p_to: null, p_tz: 'UTC', p_business_id: A, p_country: null }]);
    expect(f.writes).toEqual([]);
  });

  it('the list never calls the money sum', async () => {
    await GET(req());
    expect(f.moneyCalls).toEqual([]);
  });

  it('the route source never touches payout, bank or payout-account data, payout figures, other RPCs or writes', () => {
    const src = readFileSync('app/api/admin/accounts/route.ts', 'utf8');
    for (const banned of ['payout_accounts', 'business_payouts', 'business_bank_accounts', 'payouts/figures', 'payout_figures',
      'paid_out', 'outstanding', 'payout_status', '.rpc(', '.insert(', '.update(', '.upsert(', '.delete(', "select('*')"]) {
      expect(src).not.toContain(banned);
    }
    // The only money read is the shared reader, for one shop.
    expect(src.match(/readFinanceMoney\(/g)).toHaveLength(1);
  });
});

describe('totals per currency (never one cross-currency sum)', () => {
  it('maps the money sum to the four figures in major units; empty lines dropped; not recorded last', async () => {
    f.role = 'operations';
    const body = await (await GET(req(`?id=${A}`))).json();
    expect(body.totals).toEqual([
      { currency: 'GBP', collections: 30, refunds: 0, waaiio_fees: 3, provider_fees: 1 },
      { currency: 'NGN', collections: 150, refunds: 70, waaiio_fees: 9, provider_fees: 2 },
      { currency: null, collections: 7, refunds: 0, waaiio_fees: 1, provider_fees: 1 },
    ]);
    // Payout figures of the sum never leave the route (support and operations).
    const text = JSON.stringify(body);
    for (const hidden of ['paid_out', 'outstanding', 'payout', '4000']) expect(text).not.toContain(hidden);
  });

  it('another shop\'s money is never counted', async () => {
    const { totals } = await (await GET(req(`?id=${B}`))).json();
    expect(totals).toEqual([{ currency: 'NGN', collections: 500, refunds: 0, waaiio_fees: 0, provider_fees: 0 }]);
  });

  it('a shop with no money has no lines', async () => {
    f.money[A] = [];
    expect((await (await GET(req(`?id=${A}`))).json()).totals).toEqual([]);
  });
});

describe('input, paging and errors', () => {
  it.each([['bad id', '?id=not-a-uuid'], ['bad offset', '?offset=-1'], ['huge offset', '?offset=1234567']])('rejects %s with 400 before reading', async (_n, query) => {
    expect((await GET(req(query))).status).toBe(400);
    expect(reads()).toHaveLength(0);
  });

  it('an unknown id is 404', async () => {
    expect((await GET(req('?id=cccccccc-cccc-4ccc-8ccc-cccccccccccc'))).status).toBe(404);
  });

  it('the list is the newest 999 with a truncated flag, and ?offset reads on', async () => {
    f.tables.businesses = Array.from({ length: 1200 }, (_, i) => shop(`id-${i}`, `S${i}`, '2026-01-01'));
    const first = await (await GET(req())).json();
    expect(first.data).toHaveLength(999);
    expect(first.truncated).toBe(true);
    const next = await (await GET(req('?offset=999'))).json();
    expect(next.data).toHaveLength(201);
    expect(next.truncated).toBe(false);
  });

  it('a failed businesses read is a generic 503', async () => {
    f.fail = 'businesses';
    const res = await GET(req(`?id=${A}`));
    expect(res.status).toBe(503);
    expect(JSON.stringify(await res.json())).not.toContain('internal secret');
  });

  it('a failed money sum is a generic 503, never partial totals', async () => {
    f.moneyError = { message: 'internal secret detail' };
    const res = await GET(req(`?id=${A}`));
    expect(res.status).toBe(503);
    expect(JSON.stringify(await res.json())).not.toContain('internal secret');
  });
});
