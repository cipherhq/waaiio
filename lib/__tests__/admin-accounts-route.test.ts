/**
 * Admin redesign step 5 (PR-4a, F29, S12d; Owner D3 "Yes, as listed"):
 * GET /api/admin/accounts — read-only Accounts rows and one shop's totals for
 * support and operations.
 *
 * Runs the real handler through the real requirePlatformAdmin (Supabase mocked
 * at its boundary, as admin-staff-read-service.test.ts does): role matrix,
 * aal1 / no session refused, fixed field lists, per-currency totals (never one
 * cross-currency sum), paging past the 1,000-row cap, input checks, generic
 * errors, and no payout / bank / payout-account reads or writes.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { readFileSync } from 'node:fs';

const f = vi.hoisted(() => ({
  role: 'admin', aal: 'aal2', valid: true, fail: '' as string,
  selects: [] as Array<{ table: string; columns: string }>,
  writes: [] as string[],
  tables: {} as Record<string, any[]>,
  logs: [] as unknown[],
  authClient: vi.fn(),
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: f.authClient }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getSession: async () => ({ data: { session: null } }) } }) }));
vi.mock('@/lib/logger', () => ({ logger: { withContext: (ctx: unknown) => ({ error: (...a: unknown[]) => f.logs.push(ctx, ...a), warn: () => {}, info: () => {} }) } }));

import { GET, OPTIONS } from '@/app/api/admin/accounts/route';
import { ADMIN_ACCOUNT_FEE_TOTAL_FIELDS, ADMIN_ACCOUNT_FIELDS, ADMIN_ACCOUNT_PAYMENT_TOTAL_FIELDS } from '@/lib/admin-staff-read-fields';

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
    payments: [
      { id: 'p1', business_id: A, amount: 100, refund_amount: 20, currency: 'NGN', status: 'success' },
      { id: 'p2', business_id: A, amount: 50, refund_amount: 50, currency: 'NGN', status: 'refunded' },
      { id: 'p3', business_id: A, amount: 30, refund_amount: 0, currency: 'GBP', status: 'success' },
      { id: 'p4', business_id: A, amount: 999, refund_amount: 0, currency: 'NGN', status: 'pending' },
      { id: 'p5', business_id: A, amount: 7, refund_amount: 0, currency: null, status: 'success' },
      { id: 'p-other', business_id: B, amount: 500, refund_amount: 0, currency: 'NGN', status: 'success' },
    ],
    platform_fees: [
      { id: 'f1', business_id: A, payment_id: 'p1', fee_total: 5, gateway_fee: 2, refunded_at: null },
      { id: 'f2', business_id: A, payment_id: 'p3', fee_total: 3, gateway_fee: 1, refunded_at: null },
      { id: 'f3', business_id: A, payment_id: 'p1', fee_total: 99, gateway_fee: 99, refunded_at: '2026-11-03' },
      // Its payment is not success/refunded: the currency is looked up by id.
      { id: 'f4', business_id: A, payment_id: 'p4', fee_total: 4, gateway_fee: 0, refunded_at: null },
      { id: 'f5', business_id: A, payment_id: null, fee_total: 1, gateway_fee: 1, refunded_at: null },
    ],
    payout_accounts: [{ business_id: A, account_number_last4: '1234' }],
    business_payouts: [{ business_id: A, net_amount: 40, status: 'paid' }],
    business_bank_accounts: [{ business_id: A, account_number_last4: '9999' }],
  };
  f.authClient.mockReset().mockReturnValue({
    from: (t: string) => makeQuery(t),
    auth: {
      getClaims: async () => ({ data: f.valid ? { claims: { sub: 'actor', session_id: 'session', aal: f.aal } } : null }),
      getUser: async () => ({ data: { user: { id: 'actor', email: 'staff@example.invalid', app_metadata: { role: f.role } } } }),
    },
    rpc: () => ({ maybeSingle: async () => ({ data: { session_exists: true }, error: null }) }),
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

  it('reads only businesses, payments and platform_fees, with the fixed lists, and never writes', async () => {
    f.role = 'support';
    await GET(req());
    await GET(req(`?id=${A}`));
    expect([...new Set(reads().map(r => r.table))].sort()).toEqual(['businesses', 'payments', 'platform_fees']);
    for (const r of reads()) {
      expect(r.columns).not.toContain('*');
      if (r.table === 'businesses') expect(r.columns).toBe(ADMIN_ACCOUNT_FIELDS);
      if (r.table === 'platform_fees') expect(r.columns).toBe(ADMIN_ACCOUNT_FEE_TOTAL_FIELDS);
      if (r.table === 'payments') expect([ADMIN_ACCOUNT_PAYMENT_TOTAL_FIELDS, 'id,currency']).toContain(r.columns);
    }
    expect(f.writes).toEqual([]);
  });

  it('the route source never touches payout, bank or payout-account data, figures or RPCs', () => {
    const src = readFileSync('app/api/admin/accounts/route.ts', 'utf8');
    for (const banned of ['payout_accounts', 'business_payouts', 'business_bank_accounts', 'payouts/figures', 'payout_figures', '.rpc(', '.insert(', '.update(', '.upsert(', '.delete(', "select('*')"]) {
      expect(src).not.toContain(banned);
    }
  });
});

describe('totals per currency (never one cross-currency sum)', () => {
  it('collections and refunds from success/refunded payments; fees from rows not refunded, in their payment\'s currency', async () => {
    f.role = 'operations';
    const { totals } = await (await GET(req(`?id=${A}`))).json();
    expect(totals).toEqual([
      { currency: 'GBP', collections: 30, refunds: 0, waaiio_fees: 3, provider_fees: 1 },
      { currency: 'NGN', collections: 150, refunds: 70, waaiio_fees: 9, provider_fees: 2 },
      { currency: null, collections: 7, refunds: 0, waaiio_fees: 1, provider_fees: 1 },
    ]);
  });

  it('another shop\'s money is never counted', async () => {
    const { totals } = await (await GET(req(`?id=${B}`))).json();
    expect(totals).toEqual([{ currency: 'NGN', collections: 500, refunds: 0, waaiio_fees: 0, provider_fees: 0 }]);
  });

  it('sums every row past the 1,000-row cap', async () => {
    f.tables.payments = Array.from({ length: 2500 }, (_, i) => ({ id: `p${i}`, business_id: A, amount: 2, refund_amount: 1, currency: 'NGN', status: 'success' }));
    f.tables.platform_fees = Array.from({ length: 2500 }, (_, i) => ({ id: `f${i}`, business_id: A, payment_id: `p${i}`, fee_total: 3, gateway_fee: 1, refunded_at: null }));
    const { totals } = await (await GET(req(`?id=${A}`))).json();
    expect(totals).toEqual([{ currency: 'NGN', collections: 5000, refunds: 2500, waaiio_fees: 7500, provider_fees: 2500 }]);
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

  for (const table of ['businesses', 'payments', 'platform_fees']) it(`a failed ${table} read is a generic 503`, async () => {
    f.fail = table;
    const res = await GET(req(`?id=${A}`));
    expect(res.status).toBe(503);
    expect(JSON.stringify(await res.json())).not.toContain('internal secret');
  });
});
