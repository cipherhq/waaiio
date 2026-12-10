/**
 * Item 2 SF-1 (Owner Q1 A, Q2 A): GET /api/admin/finance — the admin Finance
 * page's money from one server sum (M594 `svc_admin_finance_money`).
 *
 * Runs the real handler through the real requirePlatformAdmin (Supabase mocked
 * at its boundary, as admin-accounts-route.test.ts does): admin and finance
 * only, input checks before any read, the exact call, cents to major units
 * with counts kept, "currency not recorded" kept as null, no table reads or
 * writes, and generic errors. The SQL itself is proved on real PostgreSQL in
 * admin-finance-money-594.pg.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { readFileSync } from 'node:fs';

const f = vi.hoisted(() => ({
  role: 'admin', aal: 'aal2',
  calls: [] as Array<Record<string, unknown>>,
  reads: [] as string[],
  answer: null as unknown,
  error: null as null | { message: string },
  authClient: vi.fn(),
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: f.authClient }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getSession: async () => ({ data: { session: null } }) } }) }));
vi.mock('@/lib/logger', () => ({ logger: { withContext: () => ({ error: () => {}, warn: () => {}, info: () => {} }) } }));

import { GET, OPTIONS } from '@/app/api/admin/finance/route';

const ORIGIN = 'https://admin-staging.waaiio.com';
const SQL = {
  currencies: [
    { currency: 'NGN', fees: 150050, reseller_share: 1000, plans: 2500000, customer_payments: 9000000, fees_direct: 50, fees_gateway: 150000,
      provider_fees: 3000, gross: 10000000, payments: 12, refunded_on_payments: 1000000, refunds: 1000000, delivery_refunds: 230000 },
    { currency: null, fees: 99, reseller_share: 0, plans: 0, customer_payments: 0, fees_direct: 0, fees_gateway: 99,
      provider_fees: 0, gross: 0, payments: 0, refunded_on_payments: 0, refunds: 0, delivery_refunds: 0 },
  ],
  payouts: [{ currency: 'GBP', paid_out: 12345, outstanding: 600 }],
  months: [{ month: '2026-12-01', currency: 'NGN', transactions: 12, gross: 10000000, refunds: 1000000, delivery_refunds: 230000, fees: 150050 }],
  payment_status: [{ status: 'success', currency: 'NGN', count: 11, amount: 9000000 }],
  payout_status: [{ status: 'paid', currency: 'GBP', count: 2, amount: 12345 }],
  gateways: [{ gateway: 'paystack', currency: 'NGN', count: 12, amount: 10000000 }],
  categories: [{ category: 'salon', currency: 'NGN', count: 12, amount: 10000000 }],
  countries: [{ country: 'NG', currency: 'NGN', count: 12, amount: 10000000 }],
  // M609: refunds of the Waaiio Delivery part (kobo), their own line.
  waaiio_delivery_refunds: [{ currency: 'NGN', count: 1, amount: 230000 }],
};

beforeEach(() => {
  f.role = 'admin'; f.aal = 'aal2'; f.calls = []; f.reads = []; f.answer = SQL; f.error = null;
  f.authClient.mockReset().mockReturnValue({
    from: (t: string) => { f.reads.push(t); throw new Error(`unexpected table read ${t}`); },
    auth: {
      getClaims: async () => ({ data: { claims: { sub: 'actor', session_id: 'session', aal: f.aal } } }),
      getUser: async () => ({ data: { user: { id: 'actor', email: 'staff@example.invalid', app_metadata: { role: f.role } } } }),
    },
    rpc: (name: string, args: Record<string, unknown>) => {
      if (name === 'check_session_exists') return { maybeSingle: async () => ({ data: { session_exists: true }, error: null }) };
      f.calls.push({ name, ...args });
      return Promise.resolve(f.error ? { data: null, error: f.error } : { data: f.answer, error: null });
    },
  });
});

const req = (query = '') => new NextRequest(`https://staging.waaiio.com/api/admin/finance${query}`, {
  headers: { Origin: ORIGIN, Authorization: 'Bearer test' },
});

describe('access', () => {
  for (const role of ['admin', 'finance']) it(`${role} (aal2) reads the figures`, async () => {
    f.role = role;
    const res = await GET(req());
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('access-control-allow-origin')).toBe(ORIGIN);
  });

  for (const role of ['support', 'operations', 'customer']) it(`refuses ${role} before reading`, async () => {
    f.role = role;
    expect((await GET(req())).status).toBe(403);
    expect(f.calls).toEqual([]);
  });

  it('refuses aal1 before reading', async () => {
    f.aal = 'aal1';
    expect((await GET(req())).status).toBe(403);
    expect(f.calls).toEqual([]);
  });

  it('preflight allows only GET', async () => {
    const res = await OPTIONS(req());
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-methods')).toBe('GET, OPTIONS');
  });
});

describe('the call', () => {
  it('no filters: open window, UTC, all shops', async () => {
    await GET(req());
    expect(f.calls).toEqual([{ name: 'svc_admin_finance_money', p_from: null, p_to: null, p_tz: 'UTC', p_business_id: null, p_country: null }]);
  });

  it('dates, time zone and country pass through (country = shops of that country, Q2 A)', async () => {
    await GET(req('?from=2026-11-01T00:00:00Z&to=2026-12-01T00:00:00.000Z&tz=africa/lagos&country=NG'));
    expect(f.calls).toEqual([{ name: 'svc_admin_finance_money', p_from: '2026-11-01T00:00:00.000Z', p_to: '2026-12-01T00:00:00.000Z',
      p_tz: 'Africa/Lagos', p_business_id: null, p_country: 'NG' }]);
  });

  it.each([
    ['a bad from', '?from=yesterday'], ['a bad to', '?to=2026-13-45'], ['from after to', '?from=2026-12-02&to=2026-12-01'],
    ['an equal window', '?from=2026-12-01&to=2026-12-01'], ['a bad zone', '?tz=Mars/Base'], ['an offset zone', '?tz=%2B01:00'],
    ['a lower-case country', '?country=ng'], ['a long country', '?country=NGA'], ['an injected country', "?country=N'"],
  ])('rejects %s with 400 before reading', async (_n, query) => {
    expect((await GET(req(query))).status).toBe(400);
    expect(f.calls).toEqual([]);
  });
});

describe('the answer', () => {
  it('money in major units, counts kept, "currency not recorded" kept as null, nothing summed across currencies', async () => {
    const body = await (await GET(req())).json();
    expect(body.currencies).toEqual([
      { currency: 'NGN', fees: 1500.5, reseller_share: 10, plans: 25000, customer_payments: 90000, fees_direct: 0.5, fees_gateway: 1500,
        provider_fees: 30, gross: 100000, payments: 12, refunded_on_payments: 10000, refunds: 10000, delivery_refunds: 2300 },
      { currency: null, fees: 0.99, reseller_share: 0, plans: 0, customer_payments: 0, fees_direct: 0, fees_gateway: 0.99,
        provider_fees: 0, gross: 0, payments: 0, refunded_on_payments: 0, refunds: 0, delivery_refunds: 0 },
    ]);
    expect(body.payouts).toEqual([{ currency: 'GBP', paid_out: 123.45, outstanding: 6 }]);
    expect(body.months).toEqual([{ month: '2026-12-01', currency: 'NGN', transactions: 12, gross: 100000, refunds: 10000, delivery_refunds: 2300, fees: 1500.5 }]);
    expect(body.payment_status).toEqual([{ status: 'success', currency: 'NGN', count: 11, amount: 90000 }]);
    expect(body.payout_status).toEqual([{ status: 'paid', currency: 'GBP', count: 2, amount: 123.45 }]);
    expect(body.gateways).toEqual([{ gateway: 'paystack', currency: 'NGN', count: 12, amount: 100000 }]);
    expect(body.categories).toEqual([{ category: 'salon', currency: 'NGN', count: 12, amount: 100000 }]);
    expect(body.countries).toEqual([{ country: 'NG', currency: 'NGN', count: 12, amount: 100000 }]);
    expect(body.waaiio_delivery_refunds).toEqual([{ currency: 'NGN', count: 1, amount: 2300 }]);
    expect(Object.keys(body).sort()).toEqual(['categories', 'countries', 'currencies', 'gateways', 'months', 'payment_status', 'payout_status', 'payouts',
      'waaiio_delivery_refunds']);
  });

  it('reads no table and writes nothing; the source has no table read or write', async () => {
    await GET(req());
    expect(f.reads).toEqual([]);
    const src = readFileSync('app/api/admin/finance/route.ts', 'utf8');
    for (const banned of ['.from(', '.insert(', '.update(', '.upsert(', '.delete(', '.rpc(']) expect(src).not.toContain(banned);
  });

  it.each([
    ['an error', () => { f.error = { message: 'internal secret detail' }; }],
    ['a wrong shape', () => { f.answer = { currencies: [] }; }],
    ['a non-integer amount', () => { f.answer = { ...SQL, payouts: [{ currency: 'GBP', paid_out: 'x', outstanding: 0 }] }; }],
  ])('%s is a generic 503, never partial figures', async (_n, set) => {
    set();
    const res = await GET(req());
    expect(res.status).toBe(503);
    expect(JSON.stringify(await res.json())).toBe(JSON.stringify({ error: 'Unable to load finance figures. Please retry.' }));
  });
});
