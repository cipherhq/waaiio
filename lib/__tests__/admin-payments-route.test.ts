/**
 * Admin redesign step 6, PR-5a (F28, S12c; Owner Q1 "Name+email+phone; finance
 * no phone"): GET /api/admin/payments — read-only Payments for every staff role.
 *
 * Real handler through the real requirePlatformAdmin (Supabase mocked at its
 * boundary): role matrix, fixed fields (never metadata, fee_basis,
 * tax_allocation), the linked customer per role (finance: no phone), the
 * refund queues for admin and finance only (finance: no customer phone),
 * paging, input checks, generic errors, no writes and no payout figures.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { readFileSync } from 'node:fs';

const f = vi.hoisted(() => ({ honourOrder: false,
  role: 'admin', aal: 'aal2', valid: true, fail: '' as string,
  selects: [] as Array<{ table: string; columns: string }>,
  writes: [] as string[],
  tables: {} as Record<string, any[]>,
  authClient: vi.fn(),
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: f.authClient }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getSession: async () => ({ data: { session: null } }) } }) }));
vi.mock('@/lib/logger', () => ({ logger: { withContext: () => ({ error: () => {}, warn: () => {}, info: () => {} }) } }));

import { GET, OPTIONS } from '@/app/api/admin/payments/route';
import { ADMIN_PAYMENT_DETAIL_FIELDS, ADMIN_PAYMENT_LIST_FIELDS, ADMIN_REFUND_REQUEST_FIELDS } from '@/lib/admin-staff-read-fields';
import { MARKED_PAID_NO_REFERENCE, PANEL_PAYMENT_INTERNAL_FIELDS } from '@/lib/admin-payment-panel';

const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';
const P3 = '33333333-3333-4333-8333-333333333333';
const ORIGIN = 'https://admin-staging.waaiio.com';

function makeQuery(table: string) {
  const q: any = { cols: '', conds: [] as Array<(r: any) => boolean>, offset: 0, end: Infinity, max: 1000 };
  q.select = (columns: string) => { f.selects.push({ table, columns }); q.cols = columns; return q; };
  q.eq = (k: string, v: unknown) => { q.conds.push((r: any) => r[k] === v); return q; };
  q.in = (k: string, v: unknown[]) => { q.conds.push((r: any) => v.includes(r[k])); return q; };
  q.is = (k: string, v: unknown) => { q.conds.push((r: any) => (r[k] ?? null) === v); return q; };
  // Ordering is applied only when a test opts in (f.honourOrder); older tests rely on table order.
  q.orders = [] as Array<[string, boolean]>;
  q.order = (k: string, o?: { ascending?: boolean }) => { q.orders.push([k, o?.ascending !== false]); return q; };
  q.limit = (n: number) => { q.max = Math.min(n, 1000); return q; };
  q.range = (a: number, b: number) => { q.offset = a; q.end = b; return q; };
  for (const w of ['insert', 'update', 'upsert', 'delete', 'rpc']) q[w] = () => { f.writes.push(`${table}.${w}`); return q; };
  q.then = (resolve: any) => {
    const rows = (f.tables[table] || []).filter((r: any) => q.conds.every((c: any) => c(r)));
    if (f.honourOrder) rows.sort((a: any, b: any) => {
      for (const [k, asc] of q.orders) { const c = String(a[k] ?? '').localeCompare(String(b[k] ?? '')); if (c) return asc ? c : -c; }
      return 0;
    });
    const picked = rows.slice(q.offset, Math.min(q.end + 1, q.offset + q.max, rows.length))
      .map((r: any) => Object.fromEntries(q.cols.split(',').map((c: string) => [c, r[c]])));
    return Promise.resolve({ data: picked, error: f.fail === table ? { message: 'internal secret detail' } : null }).then(resolve);
  };
  return q;
}

const pay = (id: string, over: Record<string, unknown>) => ({
  id, business_id: 'biz', booking_id: null, order_id: null, reservation_id: null, user_id: null, amount: 100, refund_amount: 0,
  currency: 'GBP', gateway: 'stripe', gateway_reference: `pi_${id.slice(0, 4)}ABCDEFGHIJKLMNOP`, status: 'success', payment_method: 'card',
  created_at: '2026-11-01T00:00:00Z', refunded_at: null, paid_at: '2026-11-01T00:00:00Z',
  // never returned:
  metadata: { customer_phone: '+447000000999', secret: 'meta' }, fee_basis: { payment_routing: 'platform' }, tax_allocation: { v: 1 },
  ...over,
});

beforeEach(() => {
  f.honourOrder = false; f.role = 'admin'; f.aal = 'aal2'; f.valid = true; f.fail = ''; f.selects = []; f.writes = [];
  f.tables = {
    payments: [
      pay(P1, { booking_id: 'bk1' }),
      pay(P2, { user_id: 'u1', order_id: 'or1', business_id: null }),
      pay(P3, { reservation_id: 'st1' }),
    ],
    bookings: [{ id: 'bk1', business_id: 'biz', reference_code: 'WA-BK-1', user_id: null, guest_name: 'Guest One', guest_email: 'guest@example.invalid', guest_phone: '+447000000111' }],
    orders: [{ id: 'or1', business_id: 'biz', reference_code: 'WA-OR-1', user_id: 'u1' }],
    reservations: [{ id: 'st1', business_id: 'biz', reference_code: 'WA-RS-1', user_id: null, guest_name: 'Stay Guest', guest_email: 'stay@example.invalid', guest_phone: '+447000000333' }],
    profiles: [{ id: 'u1', first_name: 'Ada', last_name: 'Obi', email: 'ada@example.invalid', phone: '+447000000222' }],
    businesses: [{ id: 'biz', name: 'Ayodeji', category: 'salon', country_code: 'GB' }],
    refund_requests: [
      { id: 'rr1', payment_id: P1, business_id: 'biz', customer_name: 'Guest One', customer_phone: '+447000000111', amount: 50, reason: 'late', status: 'pending', created_at: '2026-11-02T00:00:00Z' },
      { id: 'rr2', payment_id: P1, business_id: 'biz', customer_name: 'Old', customer_phone: '+447000000444', amount: 10, reason: 'x', status: 'rejected', created_at: '2026-11-01T00:00:00Z' },
    ],
    refunds: [
      { id: 'rf1', amount: 30, business_id: 'biz', payment_id: P2, created_at: '2026-11-03T00:00:00Z', status: 'awaiting_approval' },
      { id: 'rf2', amount: 99, business_id: 'biz', payment_id: P2, created_at: '2026-11-03T00:00:00Z', status: 'success' },
    ],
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

const req = (query = '', auth = true) => new NextRequest(`https://staging.waaiio.com/api/admin/payments${query}`, {
  headers: { Origin: ORIGIN, ...(auth ? { Authorization: 'Bearer test' } : {}) },
});
const AUTH_TABLES = ['admin_audit_logs', 'admin_sessions'];
const reads = () => f.selects.filter(s => !AUTH_TABLES.includes(s.table));
const get = async (query = '') => (await GET(req(query))).json();
const NEVER = ['metadata', 'fee_basis', 'tax_allocation', 'user_id', 'secret', '+447000000999'];

describe('access', () => {
  for (const role of ['admin', 'support', 'finance', 'operations']) it(`${role} (aal2) reads the list and one payment`, async () => {
    f.role = role;
    const res = await GET(req());
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect((await res.json()).data.map((p: any) => p.id)).toEqual([P1, P2, P3]);
    expect((await GET(req(`?id=${P1}`))).status).toBe(200);
  });

  it('refuses a non-staff role, aal1, invalid and absent sessions before reading', async () => {
    f.role = 'customer'; expect((await GET(req())).status).toBe(403);
    f.role = 'admin'; f.aal = 'aal1'; expect((await GET(req())).status).toBe(403);
    f.aal = 'aal2'; f.valid = false; expect((await GET(req())).status).toBe(403);
    f.valid = true; expect((await GET(req('', false))).status).toBe(403);
    expect(reads()).toHaveLength(0);
  });

  for (const role of ['support', 'operations']) it(`${role} cannot read the refund-approval queue`, async () => {
    f.role = role;
    expect((await GET(req('?queue=waiting'))).status).toBe(403);
    expect(reads()).toHaveLength(0);
  });

  it('preflight allows only GET', async () => {
    const res = await OPTIONS(req());
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-methods')).toBe('GET, OPTIONS');
  });
});

describe('fields', () => {
  for (const role of ['admin', 'support', 'finance', 'operations']) it(`${role}: never metadata, fee_basis, tax_allocation or the account id`, async () => {
    f.role = role;
    const text = JSON.stringify([await get(), await get(`?id=${P1}`), await get(`?id=${P2}`)]);
    for (const hidden of NEVER) expect(text).not.toContain(hidden);
  });

  it('list rows: fixed fields plus shop and the linked reference', async () => {
    const { data } = await get();
    expect(Object.keys(data[0]).sort()).toEqual([...ADMIN_PAYMENT_LIST_FIELDS.split(',').filter(c => c !== 'user_id' && c !== 'campaign_id'), 'business_name', 'business_category', 'ref'].sort());
    expect(data.map((p: any) => p.ref)).toEqual(['WA-BK-1', 'WA-OR-1', 'WA-RS-1']);
    // a payment without its own shop takes the linked record's shop
    expect(data[1]).toMatchObject({ business_id: 'biz', business_name: 'Ayodeji' });
  });

  it('reads only fixed columns: payments with the list/detail lists, never *', async () => {
    await get(); await get(`?id=${P1}`);
    for (const r of reads()) expect(r.columns).not.toContain('*');
    const paymentCols = reads().filter(r => r.table === 'payments').map(r => r.columns);
    // PANEL_PAYMENT_INTERNAL_FIELDS: the panel's server-only read (5b), never returned; 'id': its one-payment check (D1).
    for (const c of paymentCols) expect([ADMIN_PAYMENT_LIST_FIELDS, ADMIN_PAYMENT_DETAIL_FIELDS, 'id,currency', PANEL_PAYMENT_INTERNAL_FIELDS, 'id']).toContain(c);
    expect(f.writes).toEqual([]);
  });

  it('the route never calls payout figures, RPCs or writes, and never selects metadata', () => {
    const src = readFileSync('app/api/admin/payments/route.ts', 'utf8');
    for (const banned of ['payouts/figures', 'payout_figures', '.rpc(', '.insert(', '.update(', '.upsert(', '.delete(', "select('*')"]) expect(src).not.toContain(banned);
    const fields = readFileSync('lib/admin-staff-read-fields.ts', 'utf8');
    const payLists = fields.slice(fields.indexOf('ADMIN_PAYMENT_LIST_FIELDS'), fields.indexOf('ADMIN_WAITING_REFUND_FIELDS'));
    for (const banned of ['metadata', 'fee_basis', 'tax_allocation', 'customer_phone']) expect(payLists).not.toContain(banned);
  });
});

describe('the customer on one payment (Owner Q1)', () => {
  for (const role of ['admin', 'support', 'operations']) it(`${role}: name, email and phone, from the profile, the booking guest or the stay guest`, async () => {
    f.role = role;
    expect((await get(`?id=${P1}`)).data.customer).toEqual({ name: 'Guest One', email: 'guest@example.invalid', phone: '+447000000111' });
    expect((await get(`?id=${P2}`)).data.customer).toEqual({ name: 'Ada Obi', email: 'ada@example.invalid', phone: '+447000000222' });
    expect((await get(`?id=${P3}`)).data.customer).toEqual({ name: 'Stay Guest', email: 'stay@example.invalid', phone: '+447000000333' });
  });

  it('finance: name and email only, never a phone', async () => {
    f.role = 'finance';
    for (const id of [P1, P2, P3]) {
      const body = await get(`?id=${id}`);
      expect(Object.keys(body.data.customer).sort()).toEqual(['email', 'name']);
      expect(JSON.stringify(body)).not.toMatch(/\+4470000001|\+4470000002|\+4470000003/);
    }
  });
});

describe('refund queues (admin and finance; finance views)', () => {
  it('finance: pending customer requests come with the list, without the customer phone', async () => {
    f.role = 'finance';
    const body = await get();
    expect(body.refundRequests.map((r: any) => r.id)).toEqual(['rr1']);
    expect(Object.keys(body.refundRequests[0]).sort()).toEqual([...ADMIN_REFUND_REQUEST_FIELDS.split(','), 'currency'].sort());
    expect(body.refundRequests[0].currency).toBe('GBP');
    expect(JSON.stringify(body)).not.toContain('+447000000111');
  });

  for (const role of ['admin', 'support', 'operations']) it(`${role}: no refund requests in the list response`, async () => {
    f.role = role;
    expect((await get()).refundRequests).toBeUndefined();
  });

  for (const role of ['admin', 'finance']) it(`${role}: the waiting queue lists refunds waiting for approval with shop and currency`, async () => {
    f.role = role;
    expect((await get('?queue=waiting')).data).toEqual([{ id: 'rf1', amount: 30, business_id: 'biz', payment_id: P2, created_at: '2026-11-03T00:00:00Z', shop: 'Ayodeji', currency: 'GBP' }]);
  });
});

describe('input, paging and errors', () => {
  it.each([['bad id', '?id=nope'], ['bad offset', '?offset=-1'], ['bad queue', '?queue=all']])('rejects %s with 400 before reading', async (_n, q) => {
    expect((await GET(req(q))).status).toBe(400);
    expect(reads()).toHaveLength(0);
  });

  it('unknown id is 404', async () => {
    expect((await GET(req('?id=99999999-9999-4999-8999-999999999999'))).status).toBe(404);
  });

  it('newest 999 with a truncated flag', async () => {
    f.tables.payments = Array.from({ length: 1200 }, (_, i) => pay(`${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`, {}));
    const body = await get();
    expect(body.data).toHaveLength(999);
    expect(body.truncated).toBe(true);
  });

  for (const table of ['payments', 'businesses', 'refund_requests']) it(`a failed ${table} read is a generic 503`, async () => {
    f.role = 'finance'; f.fail = table;
    const res = await GET(req());
    expect(res.status).toBe(503);
    expect(JSON.stringify(await res.json())).not.toContain('internal secret');
  });
});

describe('Donations (Owner 2026-12-06, "Yes, hide only donations"): support and operations get a church\'s normal payments, never its gifts', () => {
  const GTITHE = '55555555-5555-4555-8555-555555555555';
  const GTITHE2 = '66666666-6666-4666-8666-666666666666';
  const GCAMP = '77777777-7777-4777-8777-777777777777';
  const GVISIT = '88888888-8888-4888-8888-888888888888';
  const GIFTS = [GTITHE, GTITHE2, GCAMP];
  beforeEach(() => {
    f.tables.businesses.push({ id: 'church', name: 'Grace Chapel', category: 'church', country_code: 'GB' });
    f.tables.services = [{ id: 'svc-tithe', service_type: 'giving' }, { id: 'svc-visit', service_type: 'booking' }];
    f.tables.bookings.push(
      { id: 'gbk', business_id: 'church', service_id: 'svc-tithe', reference_code: 'WA-BK-G', user_id: null, guest_name: 'Donor Dee', guest_email: 'donor@example.invalid', guest_phone: '+447000000555' },
      { id: 'vbk', business_id: 'church', service_id: 'svc-visit', reference_code: 'WA-BK-V', user_id: null, guest_name: 'Visitor Vee', guest_email: 'visitor@example.invalid', guest_phone: '+447000000556' },
    );
    f.tables.payments.push(
      pay(GTITHE, { business_id: 'church', booking_id: 'gbk' }),
      // No shop on the payment: the tithe is still found through its booking.
      pay(GTITHE2, { business_id: null, booking_id: 'gbk' }),
      pay(GCAMP, { business_id: 'church', campaign_id: 'camp-roof' }),
      pay(GVISIT, { business_id: 'church', booking_id: 'vbk' }),
    );
  });

  for (const role of ['support', 'operations']) it(`${role}: the church's normal payment shows; its tithe and crowdfunding gift do not, in the list or by id`, async () => {
    f.role = role;
    const body = await get();
    expect(body.data.map((p: any) => p.id)).toEqual([P1, P2, P3, GVISIT]);
    expect(body.data.find((p: any) => p.id === GVISIT).business_name).toBe('Grace Chapel');
    expect((await get(`?id=${GVISIT}`)).data.customer.name).toBe('Visitor Vee');
    for (const id of GIFTS) {
      const res = await GET(req(`?id=${id}`));
      expect(res.status).toBe(404);
      expect(JSON.stringify(await res.json())).not.toMatch(/Donor Dee|donor@example|\+447000000555/);
    }
  });

  it('a payment whose shop cannot be found is not a donation, so it shows', async () => {
    const PX = '99999999-9999-4999-8999-999999999999';
    f.tables.payments.push(pay(PX, { business_id: null }));
    f.role = 'support';
    expect((await get()).data.map((p: any) => p.id)).toContain(PX);
    expect((await GET(req(`?id=${PX}`))).status).toBe(200);
  });

  it('at an ordinary shop too, donations are left out for support and operations, and its normal payments stay', async () => {
    const PC = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const PG = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    f.tables.services.push({ id: 'svc-give', service_type: 'giving' }, { id: 'svc-cut', service_type: 'booking' });
    f.tables.bookings.push({ id: 'bk-give', business_id: 'biz', service_id: 'svc-give', reference_code: 'WA-BK-T', user_id: null, guest_name: 'Tither Tee', guest_email: 'tither@example.invalid', guest_phone: '+447000000777' });
    f.tables.bookings[0].service_id = 'svc-cut';
    f.tables.payments.push(pay(PC, { campaign_id: 'camp1' }), pay(PG, { booking_id: 'bk-give' }));
    for (const role of ['support', 'operations']) {
      f.role = role;
      expect((await get()).data.map((p: any) => p.id)).toEqual([P1, P2, P3, GVISIT]);
      for (const id of [PC, PG]) expect((await GET(req(`?id=${id}`))).status).toBe(404);
    }
    for (const role of ['admin', 'finance']) {
      f.role = role;
      expect((await get()).data.map((p: any) => p.id)).toEqual(expect.arrayContaining([P1, P2, P3, PC, PG]));
      expect(JSON.stringify(await get())).not.toMatch(/campaign_id/);
    }
  });

  for (const role of ['admin', 'finance']) it(`${role}: still gets the gifts, in the list and by id`, async () => {
    f.role = role;
    expect((await get()).data.map((p: any) => p.id)).toEqual([P1, P2, P3, ...GIFTS, GVISIT]);
    const one = await get(`?id=${GTITHE2}`);
    expect(one.data.business_category).toBe('church');
    expect(one.data.customer.name).toBe('Donor Dee');
  });
});

describe('Refunded At for staff (Codex P2 on #1271)', () => {
  for (const role of ['support', 'finance', 'operations']) it(`${role}: the list carries refunded_at`, async () => {
    f.role = role;
    f.tables.payments[0].refunded_at = '2026-11-05T10:00:00Z';
    const row = (await get()).data.find((p: any) => p.id === P1);
    expect(row.refunded_at).toBe('2026-11-05T10:00:00Z');
  });
});

describe('Payment panel on ?id= (step 6 PR-5b; D1, D2, F24, F28)', () => {
  const INTERNAL = /metadata|fee_basis|tax_allocation|"secret"|payment_routing/;
  beforeEach(() => {
    f.honourOrder = true;
    f.tables.platform_fees = [
      { id: 'fee1', payment_id: P1, booking_id: 'bk1', transaction_amount: 100, fee_total: 5, fee_percentage: 5, gateway_fee: 2, waived: false, is_direct_transfer: false, refunded_at: null },
    ];
    f.tables.refunds.push({ id: 'rf3', amount: 10, business_id: 'biz', payment_id: P1, created_at: '2026-11-04T00:00:00Z', status: 'provider_pending' });
    f.tables.business_payouts = [
      { id: 'po-old', business_id: 'biz', currency: 'GBP', status: 'paid', transfer_reference: 'TRF-OLD', gateway_transfer_code: null, net_amount: 50, paid_at: '2026-11-01T00:00:00Z', created_at: '2026-11-01T00:00:00Z' },
      { id: 'po-new', business_id: 'biz', currency: 'GBP', status: 'paid', transfer_reference: null, gateway_transfer_code: null, net_amount: 80, paid_at: '2026-11-08T00:00:00Z', created_at: '2026-11-08T00:00:00Z' },
    ];
  });

  it('admin: route, amounts and the last payout marked paid with no reference (Owner Q3)', async () => {
    const { data } = await get(`?id=${P1}`);
    expect(data.panel.route.label).toBe('Held by Waaiio — owed to shop');
    expect(data.panel.shop_gets).toEqual({ amount: null, label: '—' });
    expect(data.panel.refund_words).toEqual(['Refund in progress']);
    expect(data.panel.balance).toMatchObject({ visible: true, applies: true, last_payout: { label: MARKED_PAID_NO_REFERENCE, reference: null } });
    expect(JSON.stringify(data)).not.toMatch(INTERNAL);
  });

  it('finance: the payout reference (D2), no "Refund in progress", no phone', async () => {
    f.role = 'finance';
    f.tables.business_payouts = [f.tables.business_payouts[0]];
    const { data } = await get(`?id=${P1}`);
    expect(data.panel.balance).toMatchObject({ visible: true, last_payout: { label: 'Paid', reference: 'TRF-OLD' } });
    expect(data.panel.refund_words).toEqual([]);
    expect(data.customer.phone).toBeUndefined();
    expect(JSON.stringify(data)).not.toMatch(INTERNAL);
  });

  for (const role of ['support', 'operations']) it(`${role}: the panel without balance data, and no payout read at all`, async () => {
    f.role = role;
    const { data } = await get(`?id=${P1}`);
    expect(data.panel.route.label).toBe('Held by Waaiio — owed to shop');
    expect(data.panel.balance).toEqual({ visible: false, label: 'Admins and finance only' });
    expect(JSON.stringify(data)).not.toMatch(/TRF-/);
    expect(JSON.stringify(data)).not.toMatch(INTERNAL);
    expect(reads().some(r => r.table === 'business_payouts')).toBe(false);
  });

  it('the last payout is the newest for this shop and this currency: another currency and another shop are ignored', async () => {
    f.tables.business_payouts = [
      // Newer, but in dollars: never this payment's (GBP) balance.
      { id: 'po-usd', business_id: 'biz', currency: 'USD', status: 'paid', transfer_reference: 'TRF-USD', gateway_transfer_code: null, net_amount: 5, paid_at: '2026-11-20T00:00:00Z', created_at: '2026-11-20T00:00:00Z' },
      // Newer, in pounds, but another shop's.
      { id: 'po-other', business_id: 'biz2', currency: 'GBP', status: 'paid', transfer_reference: 'TRF-OTHER', gateway_transfer_code: null, net_amount: 7, paid_at: '2026-11-21T00:00:00Z', created_at: '2026-11-21T00:00:00Z' },
      { id: 'po-gbp', business_id: 'biz', currency: 'GBP', status: 'paid', transfer_reference: 'TRF-GBP', gateway_transfer_code: null, net_amount: 50, paid_at: '2026-11-02T00:00:00Z', created_at: '2026-11-02T00:00:00Z' },
    ];
    const { data } = await get(`?id=${P1}`);
    expect(data.panel.balance).toMatchObject({ last_payout: { label: 'Paid', reference: 'TRF-GBP' } });
    expect(JSON.stringify(data)).not.toMatch(/TRF-USD|TRF-OTHER/);
  });

  it('a fee row from another shop or for another payment is never this payment\'s', async () => {
    f.tables.platform_fees = [{ id: 'fee-x', payment_id: P2, business_id: 'biz2', booking_id: null, transaction_amount: 100, fee_total: 9, fee_percentage: 9, gateway_fee: 1, waived: false, is_direct_transfer: false, refunded_at: null }];
    expect((await get(`?id=${P1}`)).data.panel.route.label).toBe('Fee not recorded');
  });

  describe('each F23 label through the real handler (metadata, fee_basis and gateway read on the server only)', () => {
    const cases: Array<[string, boolean | null, Record<string, unknown>]> = [
      ['Held by Waaiio — owed to shop', false, {}],
      ['Unclassified (old record)', null, {}],
      ["Paid straight to shop's bank", true, { gateway: 'direct' }],
      ['Split by provider to shop', true, { gateway: 'paystack', fee_basis: null, metadata: { provider_split: 'paystack_subaccount' } }],
      ['Split by provider to shop', true, { gateway: 'paystack', fee_basis: null, metadata: { payment_origin: 'platform', provider_account_id: 'ACCT_old' } }],
      ["Shop's own Stripe/Paystack account", true, { fee_basis: { payment_routing: 'byo' } }],
      ["Shop's own Stripe/Paystack account", true, { fee_basis: null, metadata: { byo: true } }],
      ['Split by provider to shop', true, { fee_basis: null, metadata: { connect: true } }],
      ['Split by provider to shop', true, { fee_basis: { payment_routing: 'connect' } }],
      ['Paid to shop directly (route not recorded)', true, { fee_basis: { payment_routing: 'platform' }, metadata: {} }],
    ];
    for (const [label, direct, over] of cases) it(`${label} (${JSON.stringify(over)})`, async () => {
      f.tables.platform_fees[0].is_direct_transfer = direct;
      Object.assign(f.tables.payments[0], over);
      const { data } = await get(`?id=${P1}`);
      expect(data.panel.route.label).toBe(label);
      expect(JSON.stringify(data)).not.toMatch(INTERNAL);
    });
  });

  it('D1: never another payment\'s fee. A booking with two payments and one old fee row shows "Fee not recorded" for each', async () => {
    // P1's own fee row goes; the booking has P1 and a second payment, and one old row with no payment_id.
    f.tables.platform_fees = [{ id: 'fee-old', payment_id: null, booking_id: 'bk1', transaction_amount: 100, fee_total: 5, fee_percentage: 5, gateway_fee: 2, waived: false, is_direct_transfer: false, refunded_at: null }];
    f.tables.payments.push(pay('dddddddd-dddd-4ddd-8ddd-dddddddddddd', { booking_id: 'bk1' }));
    for (const id of [P1, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd']) {
      const { data } = await get(`?id=${id}`);
      expect(data.panel.route.label).toBe('Fee not recorded');
      expect(data.panel.waaiio_fee.label).toBe('Not recorded');
    }
  });

  it('D1: the old row is used when the booking has exactly one payment and exactly one such row', async () => {
    f.tables.platform_fees = [{ id: 'fee-old', payment_id: null, booking_id: 'bk1', transaction_amount: 100, fee_total: 7, fee_percentage: 7, gateway_fee: 1, waived: false, is_direct_transfer: false, refunded_at: null }];
    const { data } = await get(`?id=${P1}`);
    expect(data.panel.waaiio_fee.amount).toBe(7);
  });

  it('D1: two old rows for the one-payment booking → "Fee not recorded"', async () => {
    const old = { payment_id: null, booking_id: 'bk1', transaction_amount: 100, fee_total: 7, fee_percentage: 7, gateway_fee: 1, waived: false, is_direct_transfer: false, refunded_at: null };
    f.tables.platform_fees = [{ id: 'a', ...old }, { id: 'b', ...old }];
    expect((await get(`?id=${P1}`)).data.panel.route.label).toBe('Fee not recorded');
  });

  it('D1: a fee row for another payment is never used, even on the same booking', async () => {
    const other = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    f.tables.payments.push(pay(other, { booking_id: 'bk1' }));
    f.tables.platform_fees = [{ id: 'fee-other', payment_id: other, booking_id: 'bk1', transaction_amount: 100, fee_total: 9, fee_percentage: 9, gateway_fee: 1, waived: false, is_direct_transfer: false, refunded_at: null }];
    expect((await get(`?id=${P1}`)).data.panel.route.label).toBe('Fee not recorded');
    expect((await get(`?id=${other}`)).data.panel.waaiio_fee.amount).toBe(9);
  });

  it('a merchant-connected payment: no payout read, no balance figure', async () => {
    f.tables.platform_fees[0].is_direct_transfer = true;
    f.tables.payments[0].fee_basis = { payment_routing: 'byo' };
    const { data } = await get(`?id=${P1}`);
    expect(data.panel.route.label).toBe("Shop's own Stripe/Paystack account");
    expect(data.panel.balance).toEqual({ visible: true, applies: false, shop_id: null, currency: null, last_payout: null });
    expect(reads().some(r => r.table === 'business_payouts')).toBe(false);
  });

  it('a failed panel read answers 503, never a partial panel', async () => {
    f.fail = 'platform_fees';
    expect((await GET(req(`?id=${P1}`))).status).toBe(503);
  });
});

describe('list output pinned to a fixture (requirements r5 §8, F46/S15b: the list read moved to the shared listPayments)', () => {
  // The snapshot file was written by the route as it was on main before the
  // move (origin/main 0901baba6), then checked unchanged against this route:
  // same rows, order, fields, paging and `truncated`, for every role.
  it('every role, first page and a later page, with a church\'s gifts and a crowdfunding gift in the data', async () => {
    f.honourOrder = true;
    f.tables.businesses.push({ id: 'church', name: 'Grace Chapel', category: 'church', country_code: 'GB' });
    f.tables.services = [{ id: 'svc-tithe', service_type: 'giving' }, { id: 'svc-visit', service_type: 'booking' }];
    f.tables.bookings.push(
      { id: 'gbk', business_id: 'church', service_id: 'svc-tithe', reference_code: 'WA-BK-G', user_id: null, guest_name: 'Donor Dee', guest_email: 'donor@example.invalid', guest_phone: '+447000000555' },
      { id: 'vbk', business_id: 'church', service_id: 'svc-visit', reference_code: 'WA-BK-V', user_id: null, guest_name: 'Visitor Vee', guest_email: 'visitor@example.invalid', guest_phone: '+447000000556' },
    );
    f.tables.payments.push(
      pay('55555555-5555-4555-8555-555555555555', { business_id: 'church', booking_id: 'gbk', created_at: '2026-11-05T00:00:00Z', currency: 'NGN', amount: 5000 }),
      pay('66666666-6666-4666-8666-666666666666', { business_id: null, booking_id: 'gbk', created_at: '2026-11-04T00:00:00Z' }),
      pay('77777777-7777-4777-8777-777777777777', { business_id: 'church', campaign_id: 'camp-roof', created_at: '2026-11-03T00:00:00Z', status: 'refunded', refund_amount: 100, refunded_at: '2026-11-06T00:00:00Z' }),
      pay('88888888-8888-4888-8888-888888888888', { business_id: 'church', booking_id: 'vbk', created_at: '2026-11-02T00:00:00Z', status: 'failed', paid_at: null }),
    );
    const out: Record<string, unknown> = {};
    for (const role of ['admin', 'finance', 'support', 'operations']) {
      f.role = role;
      out[`${role} first page`] = await get();
      out[`${role} ?offset=2`] = await get('?offset=2');
    }
    await expect(JSON.stringify(out, null, 2) + '\n').toMatchFileSnapshot('./__snapshots__/admin-payments-route-list.json');
  });
});
