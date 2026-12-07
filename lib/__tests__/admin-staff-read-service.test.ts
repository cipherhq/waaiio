/**
 * Admin redesign S12a/S12d — read-only staff data service.
 *
 * Exercises the real route handlers through the real requirePlatformAdmin
 * (claims + user mocked at the Supabase boundary, as admin-orders-read.test.ts
 * does): role matrix, aal1 refusal, fixed field lists, id/limit validation,
 * failure reporting, no writes, and the canonical paid rule (parity with
 * lib/payments/entity-balance.ts).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const f = vi.hoisted(() => ({
  role: 'admin', aal: 'aal2', valid: true, fail: '' as string,
  selects: [] as Array<{ table: string; columns: string }>,
  filters: [] as Array<{ table: string; key: string; values: unknown }>,
  writes: [] as string[],
  tables: {} as Record<string, any[]>,
  authClient: vi.fn(), from: vi.fn(),
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: f.authClient }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getSession: async () => ({ data: { session: null } }) } }) }));

import { POST as paidPOST, OPTIONS as paidOPTIONS } from '@/app/api/admin/paid-summaries/route';
import { GET as bookingsGET, OPTIONS as bookingsOPTIONS } from '@/app/api/admin/bookings/route';
import { GET as customersGET } from '@/app/api/admin/customers/route';
import { readFileSync } from 'node:fs';
import { buildPaidSummaries, PACKAGE_REDEMPTION_FIELDS, PAID_SUMMARY_PAYMENT_FIELDS } from '@/lib/admin-paid-summary';
import { getEntityBalance } from '@/lib/payments/entity-balance';

const B1 = '11111111-1111-4111-8111-111111111111';
const B2 = '22222222-2222-4222-8222-222222222222';
const S1 = '33333333-3333-4333-8333-333333333333';
const O1 = '44444444-4444-4444-8444-444444444444';
const ORIGIN = 'https://admin-staging.waaiio.com';

function pay(id: string, link: Record<string, string>, amount: number, status = 'success', extra: Record<string, unknown> = {}) {
  return { id, booking_id: null, reservation_id: null, order_id: null, ...link, amount, refund_amount: 0, currency: 'GBP', status, gateway: 'stripe', payment_method: 'card', created_at: '2026-11-15T17:30:00Z', metadata: { customer_phone: '+447000000000' }, ...extra };
}

function makeQuery(table: string) {
  // PostgREST max-rows: every response is capped at 1,000 rows, as in production.
  const q: any = { cols: '*', conds: [] as Array<(r: any) => boolean>, offset: 0, end: Infinity, max: 1000 };
  q.select = (columns: string) => { f.selects.push({ table, columns }); q.cols = columns; return q; };
  q.eq = (key: string, value: unknown) => { q.conds.push((r: any) => r[key] === value); return q; };
  q.in = (key: string, values: unknown[]) => { f.filters.push({ table, key, values }); q.conds.push((r: any) => values.includes(r[key])); return q; };
  q.order = () => q;
  q.limit = (n: number) => { q.max = Math.min(n, 1000); return q; };
  q.range = (start: number, end: number) => { q.offset = start; q.end = end; return q; };
  for (const w of ['insert', 'update', 'upsert', 'delete']) q[w] = () => { f.writes.push(`${table}.${w}`); return q; };
  q.then = (resolve: any) => {
    const rows = (f.tables[table] || []).filter((r: any) => q.conds.every((c: any) => c(r)));
    const picked = rows.slice(q.offset, Math.min(q.end + 1, q.offset + q.max, rows.length)).map((r: any) => {
      if (q.cols === '*') return r;
      const out: any = {};
      for (const c of q.cols.split(',').map((x: string) => x.trim())) out[c] = r[c];
      return out;
    });
    return Promise.resolve({ data: picked, error: f.fail === table ? { message: 'internal secret detail' } : null }).then(resolve);
  };
  return q;
}

beforeEach(() => {
  f.role = 'admin'; f.aal = 'aal2'; f.valid = true; f.fail = '';
  f.selects = []; f.filters = []; f.writes = [];
  f.tables = {
    payments: [
      pay('p-dep', { booking_id: B1 }, 2),
      pay('p-bal', { booking_id: B1 }, 8, 'success', { refund_amount: 1, created_at: '2026-11-20T10:00:00Z' }),
      pay('p-full-ref', { booking_id: B2 }, 5, 'refunded', { refund_amount: 5 }),
      pay('p-failed', { booking_id: B2 }, 50, 'failed'),
      pay('p-pending', { booking_id: B2 }, 70, 'pending'),
      pay('p-stay', { reservation_id: S1 }, 100, 'success', { currency: 'ngn' }),
      pay('p-order', { order_id: O1 }, 30, 'success', { currency: null }),
    ],
    bookings: [
      { id: B1, business_id: 'biz-gb', user_id: 'u1', service_id: 'svc', date: '2026-11-20', time: '10:00', party_size: 1, status: 'confirmed', flow_type: 'appointment', total_amount: 10, deposit_amount: 2, deposit_status: 'paid', guest_name: 'Ayo', guest_phone: '+447000000001', staff_name: null, reference_code: 'WA-BK-9994', channel: 'whatsapp', notes: null, special_requests: null, created_at: '2026-11-15T17:36:00Z', updated_at: null, payment_id: 'p-dep', addons_snapshot: { secret: true } },
    ],
    reservations: [
      { id: S1, business_id: 'biz-ng', user_id: null, check_in: '2026-12-01', check_out: '2026-12-03', nights: 2, guests: 2, status: 'confirmed', total_amount: 200, deposit_amount: 100, deposit_status: 'paid', guest_name: 'Stay Guest', guest_phone: '0800', reference_code: 'WA-RS-1', channel: 'whatsapp', notes: null, special_requests: null, created_at: '2026-11-16T00:00:00Z', updated_at: null },
    ],
    businesses: [
      { id: 'biz-gb', name: 'Ayodeji', category: 'salon', country_code: 'GB', payout_mode: 'platform_managed', custom_fee_percentage: 1 },
      { id: 'biz-ng', name: 'Stay NG', category: 'hotel', country_code: 'NG', payout_mode: 'platform_managed', custom_fee_percentage: 1 },
    ],
    profiles: [{ id: 'u1', first_name: 'Ayo', last_name: 'B', email: 'ayo@example.invalid', phone: '+447000000001', role: 'customer' }],
    services: [{ id: 'svc', name: 'Haircut', price: 10 }],
    countries: [{ code: 'GB', currency_code: 'GBP' }, { code: 'NG', currency_code: 'NGN' }],
    package_redemptions: [
      { booking_id: B2, status: 'active', enrollment_id: 'enr-secret' },
      { booking_id: B1, status: 'released', enrollment_id: 'enr-old' },
    ],
  };
  f.from.mockReset().mockImplementation((table: string) => makeQuery(table));
  f.authClient.mockReset().mockReturnValue({
    from: f.from,
    auth: {
      getClaims: async () => ({ data: f.valid ? { claims: { sub: 'actor', session_id: 'session', aal: f.aal } } : null }),
      getUser: async () => ({ data: { user: { id: 'actor', email: 'staff@example.invalid', app_metadata: { role: f.role } } } }),
    },
    rpc: () => ({ maybeSingle: async () => ({ data: { session_exists: true }, error: null }) }),
  });
});

const paidReq = (body: unknown, auth = true) => new NextRequest('https://staging.waaiio.com/api/admin/paid-summaries', {
  method: 'POST',
  headers: { Origin: ORIGIN, 'Content-Type': 'application/json', ...(auth ? { Authorization: 'Bearer test' } : {}) },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});
const bookingsReq = (auth = true) => new NextRequest('https://staging.waaiio.com/api/admin/bookings', {
  headers: { Origin: ORIGIN, ...(auth ? { Authorization: 'Bearer test' } : {}) },
});

describe('S12a paid summaries — access', () => {
  for (const role of ['admin', 'support', 'operations']) it(`${role} (aal2) gets the same Paid as admin`, async () => {
    f.role = role;
    const res = await paidPOST(paidReq({ bookingIds: [B1] }));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect((await res.json()).data.bookings[B1].net_paid).toEqual({ GBP: 9 });
  });

  for (const role of ['finance', 'customer']) it(`refuses ${role} before reading payments`, async () => {
    f.role = role;
    expect((await paidPOST(paidReq({ bookingIds: [B1] }))).status).toBe(403);
    expect(f.selects).toHaveLength(0);
  });

  it('refuses aal1, invalid and absent sessions before reading payments', async () => {
    f.aal = 'aal1'; expect((await paidPOST(paidReq({ bookingIds: [B1] }))).status).toBe(403);
    f.aal = 'aal2'; f.valid = false; expect((await paidPOST(paidReq({ bookingIds: [B1] }))).status).toBe(403);
    f.valid = true; expect((await paidPOST(paidReq({ bookingIds: [B1] }, false))).status).toBe(403);
    expect(f.selects).toHaveLength(0);
  });

  it('preflight allows only POST', async () => {
    const res = await paidOPTIONS(paidReq({}));
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-methods')).toBe('POST, OPTIONS');
  });
});

describe('S12a paid summaries — input and limits', () => {
  it.each([
    ['not json', 'nope'],
    ['an array', [B1]],
    ['no ids', {}],
    ['an unknown key', { paymentIds: [B1] }],
    ['an inherited key (constructor)', { constructor: [B1] }],
    ['an inherited key (__proto__)', '{"__proto__":["' + B1 + '"]}'],
    ['an inherited key (toString) alongside a real one', { toString: [B1], bookingIds: [B1] }],
    ['a non-uuid id', { bookingIds: ['abc'] }],
    ['a non-array', { bookingIds: B1 }],
    ['101 ids', { bookingIds: Array.from({ length: 101 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`) }],
  ])('rejects %s with 400 before reading', async (_name, body) => {
    expect((await paidPOST(paidReq(body))).status).toBe(400);
    expect(f.selects).toHaveLength(0);
  });

  it('accepts exactly 100 ids and keeps each .in() list at 100 or fewer', async () => {
    const ids = Array.from({ length: 100 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    const res = await paidPOST(paidReq({ bookingIds: ids }));
    expect(res.status).toBe(200);
    expect(Object.keys((await res.json()).data.bookings)).toHaveLength(100);
    for (const filter of f.filters) expect((filter.values as unknown[]).length).toBeLessThanOrEqual(100);
  });

  it('reads only payments and package redemptions, with fixed field lists, and writes nothing', async () => {
    await paidPOST(paidReq({ bookingIds: [B1], reservationIds: [S1], orderIds: [O1] }));
    expect(new Set(f.selects.map(s => s.table))).toEqual(new Set(['payments', 'package_redemptions']));
    for (const s of f.selects) {
      expect(s.columns).toBe(s.table === 'payments' ? PAID_SUMMARY_PAYMENT_FIELDS : PACKAGE_REDEMPTION_FIELDS);
      expect(s.columns).not.toContain('*');
      expect(s.columns).not.toContain('metadata');
    }
    expect(f.writes).toEqual([]);
  });

  it('never returns raw metadata or customer contact fields', async () => {
    const body = JSON.stringify(await (await paidPOST(paidReq({ bookingIds: [B1, B2] }))).json());
    expect(body).not.toContain('metadata');
    expect(body).not.toContain('+447000000000');
  });

  it('reports a failed read as 503 with a generic message, never an empty result', async () => {
    f.fail = 'payments';
    const res = await paidPOST(paidReq({ bookingIds: [B1] }));
    expect(res.status).toBe(503);
    expect(JSON.stringify(await res.json())).not.toContain('internal secret');
  });
});

describe('S12a paid summaries — the canonical paid rule', () => {
  it('adds deposit and balance, takes partial refunds off, ignores failed and pending', async () => {
    const body = await (await paidPOST(paidReq({ bookingIds: [B1, B2] }))).json();
    expect(body.data.bookings[B1]).toMatchObject({ net_paid: { GBP: 9 }, refunded: { GBP: 1 }, has_refunded_payment: false });
    expect(body.data.bookings[B1].payments.map((p: any) => p.id)).toEqual(['p-dep', 'p-bal']);
    // Fully refunded booking: nothing paid, but marked refunded (not "unpaid").
    expect(body.data.bookings[B2]).toMatchObject({ net_paid: {}, refunded: { GBP: 5 }, has_refunded_payment: true });
    expect(body.data.bookings[B2].payments.map((p: any) => p.id)).toEqual(['p-full-ref']);
  });

  it('keeps currencies apart and flags an unknown currency', async () => {
    const body = await (await paidPOST(paidReq({ reservationIds: [S1], orderIds: [O1] }))).json();
    expect(body.data.reservations[S1].net_paid).toEqual({ NGN: 100 });
    // A payment with no currency is never mixed into a currency total.
    expect(body.data.orders[O1]).toMatchObject({ net_paid: {}, unknown_currency_paid: 30, has_unknown_currency: true });
  });

  it('returns an empty summary for an id with no payments', async () => {
    const none = '55555555-5555-4555-8555-555555555555';
    const body = await (await paidPOST(paidReq({ orderIds: [none] }))).json();
    expect(body.data.orders[none]).toEqual({ net_paid: {}, unknown_currency_paid: 0, refunded: {}, has_refunded_payment: false, has_unknown_currency: false, package_covered: false, payments: [] });
  });

  it('marks a booking covered only by an active package redemption, and only for bookings', async () => {
    const body = await (await paidPOST(paidReq({ bookingIds: [B1, B2], reservationIds: [S1] }))).json();
    expect(body.data.bookings[B2].package_covered).toBe(true);   // active redemption
    expect(body.data.bookings[B1].package_covered).toBe(false);  // released redemption
    expect(body.data.reservations[S1].package_covered).toBe(false);
    expect(JSON.stringify(body)).not.toContain('enr-secret');
  });

  it('reports a failed package read as 503, never "not covered"', async () => {
    f.fail = 'package_redemptions';
    expect((await paidPOST(paidReq({ bookingIds: [B1] }))).status).toBe(503);
  });

  it('counts invalid negative amounts and refunds as 0', () => {
    const rows = [pay('neg-amt', { booking_id: B1 }, -5), pay('neg-ref', { booking_id: B1 }, 4, 'success', { refund_amount: -3 })];
    expect(buildPaidSummaries('bookings', [B1], rows)[B1].net_paid).toEqual({ GBP: 4 });
  });

  it('reads every page of payments under the 1,000-row server cap', async () => {
    f.tables.payments = Array.from({ length: 1201 }, (_, i) => pay(`m-${String(i).padStart(4, '0')}`, { booking_id: B1 }, 1));
    const body = await (await paidPOST(paidReq({ bookingIds: [B1] }))).json();
    expect(body.data.bookings[B1].net_paid).toEqual({ GBP: 1201 });
    expect(body.data.bookings[B1].payments).toHaveLength(1201);
  });

  it('counts a payment once even if it appears twice', () => {
    const row = pay('dup', { booking_id: B1 }, 4);
    expect(buildPaidSummaries('bookings', [B1], [row, row])[B1].net_paid).toEqual({ GBP: 4 });
  });

  it('matches getEntityBalance (entity-balance.ts) for the same payments', async () => {
    const rows = [pay('a', { booking_id: B1 }, 2.1), pay('b', { booking_id: B1 }, 7.9, 'success', { refund_amount: 0.35 }), pay('c', { booking_id: B1 }, 3, 'success', { refund_amount: 5 })];
    const client: any = { from: (table: string) => {
      const q: any = { conds: [] as any[] };
      q.select = () => q; q.eq = (k: string, v: unknown) => { q.conds.push((r: any) => r[k] === v); return q; };
      q.maybeSingle = async () => ({ data: { total_amount: 20 }, error: null });
      q.then = (resolve: any) => Promise.resolve({ data: table === 'payments' ? rows.filter(r => q.conds.every((c: any) => c(r))) : [], error: null }).then(resolve);
      return q;
    } };
    const canonical = await getEntityBalance(client, { bookingId: B1, totalAmount: 20 });
    const ours = buildPaidSummaries('bookings', [B1], rows)[B1];
    expect(ours.net_paid.GBP).toBeCloseTo(canonical!.netPaid, 2);
  });
});

describe('S12d bookings rows — access', () => {
  for (const role of ['admin', 'support', 'operations']) it(`${role} (aal2) gets bookings and stays`, async () => {
    f.role = role;
    const res = await bookingsGET(bookingsReq());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.bookings).toHaveLength(1);
    expect(body.data.stays).toHaveLength(1);
  });

  for (const role of ['finance', 'customer']) it(`refuses ${role} before reading`, async () => {
    f.role = role;
    expect((await bookingsGET(bookingsReq())).status).toBe(403);
    expect(f.selects).toHaveLength(0);
  });

  it('refuses aal1, invalid and absent sessions before reading', async () => {
    f.aal = 'aal1'; expect((await bookingsGET(bookingsReq())).status).toBe(403);
    f.aal = 'aal2'; f.valid = false; expect((await bookingsGET(bookingsReq())).status).toBe(403);
    f.valid = true; expect((await bookingsGET(bookingsReq(false))).status).toBe(403);
    expect(f.selects).toHaveLength(0);
  });

  it('preflight allows only GET', async () => {
    const res = await bookingsOPTIONS(bookingsReq());
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-methods')).toBe('GET, OPTIONS');
  });
});

describe('S12d bookings rows — content', () => {
  for (const role of ['admin', 'support', 'operations']) it(`${role} gets the same fixed fields`, async () => {
    f.role = role;
    const body = await (await bookingsGET(bookingsReq())).json();
    expect(Object.keys(body.data.bookings[0]).sort()).toEqual([...'id,business_id,user_id,service_id,date,time,party_size,status,flow_type,total_amount,deposit_amount,deposit_status,guest_name,guest_phone,staff_name,reference_code,channel,notes,special_requests,created_at,updated_at'.split(','), 'kind', 'business_name', 'business_category', 'currency', 'customer_name', 'customer_email', 'service_name'].sort());
  });

  it('pages with ?offset and rejects a bad offset before reading', async () => {
    f.tables.bookings = Array.from({ length: 1200 }, (_, i) => ({ ...f.tables.bookings[0], id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}` }));
    const first = await (await bookingsGET(bookingsReq())).json();
    const second = await (await bookingsGET(new NextRequest('https://staging.waaiio.com/api/admin/bookings?offset=999', { headers: { Origin: ORIGIN, Authorization: 'Bearer test' } }))).json();
    expect(first.data.bookings).toHaveLength(999);
    expect(second.data.bookings).toHaveLength(201);
    expect(second.offset).toBe(999);
    expect(second.truncated.bookings).toBe(false);
    expect(second.data.bookings[0].id).toBe(f.tables.bookings[999].id);
    f.selects = [];
    for (const bad of ['-1', 'abc', '1e3', '9999999']) {
      expect((await bookingsGET(new NextRequest(`https://staging.waaiio.com/api/admin/bookings?offset=${bad}`, { headers: { Origin: ORIGIN, Authorization: 'Bearer test' } }))).status).toBe(400);
    }
    expect(f.selects).toHaveLength(0);
  });

  it('enriches rows with shop, currency from the country table, customer and service', async () => {
    const body = await (await bookingsGET(bookingsReq())).json();
    expect(body.data.bookings[0]).toMatchObject({ id: B1, kind: 'booking', business_name: 'Ayodeji', business_category: 'salon', currency: 'GBP', customer_name: 'Ayo B', customer_email: 'ayo@example.invalid', service_name: 'Haircut', total_amount: 10, deposit_amount: 2 });
    expect(body.data.stays[0]).toMatchObject({ id: S1, kind: 'stay', business_name: 'Stay NG', currency: 'NGN', customer_name: null, service_name: null });
    expect(body.truncated).toEqual({ bookings: false, stays: false });
  });

  it('uses fixed field lists only and never leaks unlisted columns', async () => {
    const res = await bookingsGET(bookingsReq());
    for (const s of f.selects) expect(s.columns).not.toContain('*');
    const text = JSON.stringify(await res.json());
    for (const hidden of ['payout_mode', 'custom_fee_percentage', 'addons_snapshot', 'payment_id', '"role"', '"price"', 'metadata']) expect(text).not.toContain(hidden);
    expect(f.writes).toEqual([]);
  });

  it('does not guess a currency when the country is unknown', async () => {
    f.tables.countries = [];
    const body = await (await bookingsGET(bookingsReq())).json();
    expect(body.data.bookings[0].currency).toBeNull();
  });

  it('flags a capped list instead of silently cutting it (under the 1,000-row server cap)', async () => {
    f.tables.bookings = Array.from({ length: 1500 }, (_, i) => ({ ...f.tables.bookings[0], id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}` }));
    const body = await (await bookingsGET(bookingsReq())).json();
    expect(body.data.bookings).toHaveLength(999);
    expect(body.truncated.bookings).toBe(true);
    expect(body.limit).toBe(999);
  });

  it('does not flag exactly 999 rows as cut', async () => {
    f.tables.bookings = Array.from({ length: 999 }, (_, i) => ({ ...f.tables.bookings[0], id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}` }));
    const body = await (await bookingsGET(bookingsReq())).json();
    expect(body.data.bookings).toHaveLength(999);
    expect(body.truncated.bookings).toBe(false);
  });

  it('keeps lookup .in() lists at 100 or fewer', async () => {
    f.tables.bookings = Array.from({ length: 250 }, (_, i) => ({ ...f.tables.bookings[0], id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, user_id: `user-${i}`, business_id: `biz-${i}` }));
    await bookingsGET(bookingsReq());
    for (const filter of f.filters) expect((filter.values as unknown[]).length).toBeLessThanOrEqual(100);
  });

  for (const table of ['bookings', 'reservations', 'businesses', 'profiles', 'services', 'countries']) it(`reports a failed ${table} read as 503, never an empty list`, async () => {
    f.fail = table;
    const res = await bookingsGET(bookingsReq());
    expect(res.status).toBe(503);
    expect(JSON.stringify(await res.json())).not.toContain('internal secret');
  });
});

describe('S12d bookings rows — one record by id (quick search, F10)', () => {
  const at = (q: string) => new NextRequest(`https://staging.waaiio.com/api/admin/bookings${q}`, { headers: { Origin: ORIGIN, Authorization: 'Bearer test' } });
  it('returns just that booking, enriched like the list', async () => {
    const body = await (await bookingsGET(at(`?id=${B1}&kind=booking`))).json();
    expect(body.data.bookings.map((b: any) => b.id)).toEqual([B1]);
    expect(body.data.stays).toEqual([]);
    expect(body.data.bookings[0]).toMatchObject({ business_name: 'Ayodeji', currency: 'GBP' });
  });
  it('returns just that stay', async () => {
    const body = await (await bookingsGET(at(`?id=${S1}&kind=stay`))).json();
    expect(body.data.stays.map((b: any) => b.id)).toEqual([S1]);
    expect(body.data.bookings).toEqual([]);
  });
  for (const q of ['?id=abc&kind=booking', `?id=${B1}`, `?id=${B1}&kind=order`]) it(`rejects ${q} with 400 before reading`, async () => {
    expect((await bookingsGET(at(q))).status).toBe(400);
    expect(f.selects).toHaveLength(0);
  });
  it('the same roles as the list (finance refused)', async () => {
    f.role = 'finance';
    expect((await bookingsGET(at(`?id=${B1}&kind=booking`))).status).toBe(403);
  });
});

describe('S12 routes are read only (source check)', () => {
  for (const file of ['app/api/admin/paid-summaries/route.ts', 'app/api/admin/bookings/route.ts', 'lib/admin-paid-summary.ts', 'lib/admin-staff-read-fields.ts']) it(`${file} has no writes, RPCs or select('*')`, () => {
    const src = readFileSync(file, 'utf8');
    for (const banned of ['.rpc(', '.insert(', '.update(', '.upsert(', '.delete(', "select('*')", 'select("*")']) expect(src).not.toContain(banned);
    // `.from(kind)`: paid-summaries reads a record's shop, and `kind` is only ever
    // bookings, reservations or orders (parseBody's BODY_KEYS).
    expect(src).not.toMatch(/\.from\((?!table\)|kind\)|'(payments|package_redemptions|bookings|reservations|countries)'\))/);
  });
});

describe('O3: Customers page data (GET /api/admin/customers)', () => {
  const customersReq = () => new NextRequest('https://staging.waaiio.com/api/admin/customers', { headers: { Origin: ORIGIN, Authorization: 'Bearer test' } });
  for (const role of ['admin', 'support', 'operations']) it(`${role} (aal2) can read it`, async () => {
    f.role = role;
    const res = await customersGET(customersReq());
    expect(res.status).toBe(200);
    expect((await res.json()).bookings).toHaveLength(1);
  });
  for (const role of ['finance', 'customer']) it(`${role} is refused before reading`, async () => {
    f.role = role;
    expect((await customersGET(customersReq())).status).toBe(403);
    expect(f.selects).toHaveLength(0);
  });
  it('aal1 is refused before reading', async () => {
    f.role = 'operations'; f.aal = 'aal1';
    expect((await customersGET(customersReq())).status).toBe(403);
    expect(f.selects).toHaveLength(0);
  });
});

describe('A church (Owner 2026-12-06, "Yes, hide only donations"): support and operations see its normal records, never its gifts', () => {
  const GB1 = '77777777-7777-4777-8777-777777777777';
  const GB3 = '77777777-7777-4777-8777-777777777773';
  const GS1 = '88888888-8888-4888-8888-888888888888';
  const customersReq = () => new NextRequest('https://staging.waaiio.com/api/admin/customers', { headers: { Origin: ORIGIN, Authorization: 'Bearer test' } });
  const oneReq = (id: string, kind: string) => new NextRequest(`https://staging.waaiio.com/api/admin/bookings?id=${id}&kind=${kind}`, { headers: { Origin: ORIGIN, Authorization: 'Bearer test' } });
  const DONOR = /Donor Dee|donor@example|\+447000000555|u-donor|WA-BK-G1/;
  beforeEach(() => {
    f.tables.businesses.push({ id: 'biz-church', name: 'Grace Chapel', category: 'church', country_code: 'GB' });
    f.tables.services.push({ id: 'svc-tithe', name: 'Tithe', service_type: 'giving' }, { id: 'svc-visit', name: 'Pastoral visit', service_type: 'booking' });
    f.tables.bookings.push(
      { id: GB1, business_id: 'biz-church', user_id: 'u-donor', service_id: 'svc-tithe', status: 'confirmed', flow_type: 'payment', total_amount: 50, deposit_amount: 0, guest_name: 'Donor Dee', guest_phone: '+447000000555', guest_email: 'donor@example.invalid', reference_code: 'WA-BK-G1', created_at: '2026-11-17T00:00:00Z' },
      { id: GB3, business_id: 'biz-church', user_id: 'u-visitor', service_id: 'svc-visit', status: 'confirmed', flow_type: 'appointment', total_amount: 0, deposit_amount: 0, guest_name: 'Visitor Vee', guest_phone: '+447000000556', guest_email: 'visitor@example.invalid', reference_code: 'WA-BK-V1', created_at: '2026-11-17T00:00:00Z' },
    );
    // A church guest-house stay: a normal record.
    f.tables.reservations.push({ id: GS1, business_id: 'biz-church', user_id: null, status: 'confirmed', guest_name: 'Stay Guest Two', guest_phone: '+447000000557', reference_code: 'WA-RS-G1', created_at: '2026-11-17T00:00:00Z' });
    // The tithe's payment has no shop of its own: it is found through the booking.
    f.tables.payments.push(pay('p-give', { booking_id: GB1 }, 50, 'success', { business_id: null, user_id: 'u-donor' }));
    f.tables.profiles.push(
      { id: 'u-donor', first_name: 'Donor', last_name: 'Dee', email: 'donor@example.invalid', phone: '+447000000555', role: 'customer' },
      { id: 'u-visitor', first_name: 'Visitor', last_name: 'Vee', email: 'visitor@example.invalid', phone: '+447000000556', role: 'customer' },
    );
  });

  for (const role of ['support', 'operations']) it(`${role}: Bookings shows the church's normal booking and stay, not its tithe, in the list or by id`, async () => {
    f.role = role;
    const body = await (await bookingsGET(bookingsReq())).json();
    expect(body.data.bookings.map((r: any) => r.id).sort()).toEqual([B1, GB3].sort());
    expect(body.data.stays.map((r: any) => r.id).sort()).toEqual([S1, GS1].sort());
    expect(body.data.bookings.find((r: any) => r.id === GB3).business_name).toBe('Grace Chapel');
    expect(JSON.stringify(body)).not.toMatch(DONOR);
    expect((await (await bookingsGET(oneReq(GB1, 'booking'))).json()).data.bookings).toEqual([]);
    expect((await (await bookingsGET(oneReq(GB3, 'booking'))).json()).data.bookings.map((r: any) => r.id)).toEqual([GB3]);
  });

  it('admin: Bookings still has the tithe', async () => {
    const body = await (await bookingsGET(bookingsReq())).json();
    expect(body.data.bookings.map((r: any) => r.id).sort()).toEqual([B1, GB1, GB3].sort());
    expect((await (await bookingsGET(oneReq(GB1, 'booking'))).json()).data.bookings[0].guest_name).toBe('Donor Dee');
  });

  for (const role of ['support', 'operations']) it(`${role}: Customers shows the church's visitor and shop, not the donor or the tithe`, async () => {
    f.role = role;
    const res = await customersGET(customersReq());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.bookings.map((b: any) => b.id).sort()).toEqual([B1, GB3].sort());
    expect(body.payments.some((p: any) => p.booking_id === GB1)).toBe(false);
    expect(body.profiles.map((p: any) => p.id).sort()).toEqual(['u-visitor', 'u1']);
    expect(body.businesses.map((b: any) => b.id)).toContain('biz-church');
    expect(JSON.stringify(body)).not.toMatch(DONOR);
  });

  it('admin: Customers still has the donor, unchanged in shape', async () => {
    const body = await (await customersGET(customersReq())).json();
    expect(body.bookings.map((b: any) => b.id)).toContain(GB1);
    expect(body.profiles.map((p: any) => p.id)).toContain('u-donor');
    expect(body.businesses.find((b: any) => b.id === 'biz-church')).toEqual({ id: 'biz-church', name: 'Grace Chapel', country_code: 'GB' });
  });

  it('a record whose shop cannot be found is not a donation, so it shows', async () => {
    f.role = 'operations';
    f.tables.bookings.push({ ...f.tables.bookings[0], id: '99999999-9999-4999-8999-999999999999', business_id: 'gone', reference_code: 'WA-BK-X' });
    expect((await (await bookingsGET(bookingsReq())).json()).data.bookings.map((r: any) => r.id)).toContain('99999999-9999-4999-8999-999999999999');
    expect(Object.keys((await (await paidPOST(paidReq({ bookingIds: ['99999999-9999-4999-8999-999999999999'] }))).json()).data.bookings)).toEqual(['99999999-9999-4999-8999-999999999999']);
  });

  it('a failed giving read is an error for support, never a list that may hold donations', async () => {
    f.role = 'support'; f.fail = 'services';
    expect((await customersGET(customersReq())).status).toBe(500);
    expect((await bookingsGET(bookingsReq())).status).toBe(503);
  });

  for (const role of ['support', 'operations']) it(`${role}: Paid figures for the church's normal booking and stay, none for the tithe`, async () => {
    f.role = role;
    const body = await (await paidPOST(paidReq({ bookingIds: [B1, GB1, GB3], reservationIds: [S1, GS1] }))).json();
    expect(Object.keys(body.data.bookings).sort()).toEqual([B1, GB3].sort());
    expect(Object.keys(body.data.reservations).sort()).toEqual([S1, GS1].sort());
  });

  it('admin: Paid figures for the tithe are unchanged', async () => {
    const body = await (await paidPOST(paidReq({ bookingIds: [B1, GB1] }))).json();
    expect(body.data.bookings[GB1].net_paid).toEqual({ GBP: 50 });
  });

  it('a failed giving read is 503 for support, never figures that may be donations', async () => {
    f.role = 'support'; f.fail = 'services';
    expect((await paidPOST(paidReq({ bookingIds: [GB1] }))).status).toBe(503);
  });
});

describe('Donations at an ordinary shop (Owner 2026-12-06: "Also block those")', () => {
  const GB2 = '99999999-9999-4999-8999-999999999990';
  const customersReq = () => new NextRequest('https://staging.waaiio.com/api/admin/customers', { headers: { Origin: ORIGIN, Authorization: 'Bearer test' } });
  const TITHE = /Tither Tee|tither@example|\+447000000777|u-tither|camp-1/;
  beforeEach(() => {
    // The salon (biz-gb) also has a giving service and a crowdfunding campaign.
    f.tables.services.push({ id: 'svc-give', name: 'Tithe', service_type: 'giving' });
    f.tables.bookings.push({ id: GB2, business_id: 'biz-gb', user_id: 'u-tither', service_id: 'svc-give', status: 'confirmed', flow_type: 'payment', total_amount: 20, deposit_amount: 0, guest_name: 'Tither Tee', guest_phone: '+447000000777', guest_email: 'tither@example.invalid', reference_code: 'WA-BK-T1', created_at: '2026-11-18T00:00:00Z' });
    f.tables.payments.push(
      pay('p-tithe', { booking_id: GB2 }, 20, 'success', { business_id: 'biz-gb', user_id: 'u-tither' }),
      pay('p-camp', {}, 15, 'success', { business_id: 'biz-gb', campaign_id: 'camp-1', user_id: 'u-tither' }),
    );
    f.tables.profiles.push({ id: 'u-tither', first_name: 'Tither', last_name: 'Tee', email: 'tither@example.invalid', phone: '+447000000777', role: 'customer' });
  });

  for (const role of ['support', 'operations']) it(`${role}: the salon's normal bookings, customers and Paid stay; its donations go`, async () => {
    f.role = role;
    const bookings = await (await bookingsGET(bookingsReq())).json();
    expect(bookings.data.bookings.map((r: any) => r.id)).toEqual([B1]);
    const customers = await (await customersGET(customersReq())).json();
    expect(customers.bookings.map((b: any) => b.id)).toEqual([B1]);
    expect(customers.profiles.map((p: any) => p.id)).toEqual(['u1']);
    expect(JSON.stringify(customers)).not.toMatch(TITHE);
    expect(JSON.stringify(customers)).not.toMatch(/campaign_id/);
    const paid = await (await paidPOST(paidReq({ bookingIds: [B1, GB2] }))).json();
    expect(Object.keys(paid.data.bookings)).toEqual([B1]);
  });

  it('admin: unchanged, the donations are there and no campaign link is returned', async () => {
    const bookings = await (await bookingsGET(bookingsReq())).json();
    expect(bookings.data.bookings.map((r: any) => r.id).sort()).toEqual([B1, GB2].sort());
    const customers = await (await customersGET(customersReq())).json();
    expect(customers.profiles.map((p: any) => p.id)).toContain('u-tither');
    expect(JSON.stringify(customers)).not.toMatch(/campaign_id/);
    expect((await (await paidPOST(paidReq({ bookingIds: [GB2] }))).json()).data.bookings[GB2].net_paid).toEqual({ GBP: 20 });
  });
});
