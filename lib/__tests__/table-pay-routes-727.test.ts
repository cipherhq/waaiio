/**
 * Waaiio Pay slice 2a (#1757): the table routes' handlers, with the database mocked. What the
 * database functions do (stock once, the bill, the token used once, refusals, guards) is proven on
 * real PostgreSQL in waaiio-pay-table-ordering-727-db.test.ts.
 *
 * - POST /api/table/[token]/order: a bad, replaced or switched-off code is refused with the "no longer
 *   in use" message before anything else; the web checkout gate (F33), Premium or the trial (F30),
 *   "Closed now" where hours are set (Q27 B) and the blocked-customer check (S9) all refuse before the
 *   order function; a good send passes a table order (no delivery, no zone, shipping 0) and returns
 *   the order and bill; a repeat of a used token goes straight to the database with no customer;
 *   database answers and errors map to the guest's messages.
 * - GET /api/table/[token]/bill: first names, items and amounts, never a phone or email; a replaced
 *   code is refused; no open bill gives bill null.
 * - /api/table-codes: owner only; POST refuses outside Premium before any write, and sends a fresh
 *   144-bit token; GET lists tables with their current code.
 * - POST /api/orders/[id]/table-accept: owner only; maps the function's answers.
 * - tableClosedNow: no hours set stays open; hours set and outside them is closed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

type Call = { table: string; op: string; payload?: unknown; filters: unknown[][]; columns?: string };

const m = vi.hoisted(() => ({
  calls: [] as Call[],
  results: {} as Record<string, { data: unknown; error: unknown }>,
  user: { id: 'owner-1' } as { id: string } | null,
  guard: { allowed: true } as { allowed: boolean; status?: number; denial?: unknown },
  biz: { id: 'biz-1', name: 'Shop', country_code: 'NG', bot_code: 'B1', timezone: 'Africa/Lagos', gateway: 'paystack', currency: 'NGN' } as unknown,
  blocked: false,
  quote: { server_total: 200, server_discount: 0, server_volume_discount: 0, tax_snapshot: null } as Record<string, unknown>,
  withinHours: true,
}));

function makeDb() {
  return {
    async rpc(name: string, args: unknown) {
      m.calls.push({ table: 'rpc', op: name, payload: args, filters: [] });
      return m.results[`rpc.${name}`] ?? { data: null, error: null };
    },
    from(table: string) {
      const call: Call = { table, op: 'select', filters: [] };
      m.calls.push(call);
      const result = () => m.results[`${table}.${call.op}`] ?? { data: null, error: null };
      const b: Record<string, unknown> = {};
      const chain = (name: string) => (...args: unknown[]) => { call.filters.push([name, ...args]); return b; };
      for (const f of ['eq', 'in', 'is', 'neq', 'or', 'not', 'order', 'limit']) b[f] = chain(f);
      b.select = (columns?: string) => { call.columns = columns; return b; };
      b.maybeSingle = async () => result();
      b.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(result()).then(res, rej);
      return b;
    },
  };
}

vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => makeDb() }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getUser: async () => ({ data: { user: m.user } }) } }) }));
vi.mock('@/lib/capabilities/api-guard', () => ({ requireCapability: vi.fn(async () => m.guard) }));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: vi.fn(async () => null), getRateLimitKey: vi.fn(() => 'k') }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), withContext: () => ({ error: vi.fn(), info: vi.fn() }) } }));
vi.mock('@/lib/shop/web-checkout-gate', () => ({ loadWebCheckoutBusiness: vi.fn(async () => m.biz) }));
vi.mock('@/lib/customer-block', () => ({ webCheckoutBlocked: vi.fn(async () => m.blocked) }));
vi.mock('@/lib/tax/server-quote', () => ({ quoteOrderTax: vi.fn(async () => m.quote) }));
vi.mock('@/lib/shop/web-guest-user', () => ({ resolveWebGuestUser: vi.fn(async () => 'guest-1') }));
vi.mock('@/lib/promotions/checkout-eligibility', () => ({ validatePromoForCheckout: vi.fn(() => ({ ok: true })) }));
vi.mock('@/lib/shop/web-checkout-lines', async (orig) => ({
  ...(await orig<typeof import('@/lib/shop/web-checkout-lines')>()),
  buildOrderLines: vi.fn(() => ({ ok: true, subtotal: 200, addonsTotal: 0,
    lines: [{ product_id: PRODUCT, quantity: 2, unit_price: 100, variant_id: '', variant_label: '', addons: null }] })),
}));
vi.mock('@/lib/bot/business-hours', () => ({ isWithinBusinessHours: vi.fn(() => m.withinHours) }));

import { POST as order } from '@/app/api/table/[token]/order/route';
import { GET as bill } from '@/app/api/table/[token]/bill/route';
import { GET as listCodes, POST as issueCode } from '@/app/api/table-codes/route';
import { POST as accept } from '@/app/api/orders/[id]/table-accept/route';
import { tableClosedNow, TABLE_CODE_GONE, SETTLED_BILL_WINDOW_MS } from '@/lib/table-pay/server';

const PRODUCT = '11111111-1111-4111-8111-111111111111';
const TOKEN_ID = '22222222-2222-4222-8222-222222222222';
const ORDER = '33333333-3333-4333-8333-333333333333';
const BILL = '44444444-4444-4444-8444-444444444444';
const BIZ = '55555555-5555-4555-8555-555555555555';
const SEAT = '66666666-6666-4666-8666-666666666666';
const CODE = 'AbCdEfGhIjKlMnOpQrStUvWx';

const ctx = (token = CODE) => ({ params: Promise.resolve({ token }) });
const sendOrder = (body: Record<string, unknown> = {}, token = CODE) => order(new NextRequest(`http://localhost/api/table/${token}/order`, {
  method: 'POST', body: JSON.stringify({ tokenId: TOKEN_ID, items: [{ product_id: PRODUCT, quantity: 2, unit_price: 100 }], ...body }),
}), ctx(token));
const rpcCalls = () => m.calls.filter(c => c.table === 'rpc');

function liveTable(o: { codeActive?: boolean; tableOn?: boolean } = {}) {
  m.results['table_codes.select'] = { data: { business_id: 'biz-1', seating_resource_id: SEAT, is_active: o.codeActive ?? true }, error: null };
  m.results['seating_resources.select'] = { data: { id: SEAT, name: 'Table 5', is_active: o.tableOn ?? true }, error: null };
}
function verifiedToken(o: Record<string, unknown> = {}) {
  m.results['web_checkout_tokens.select'] = { data: {
    id: TOKEN_ID, business_id: 'biz-1', phone_e164: '+2348031234567', phone_verified: true, name_first: 'Ada', name_last: '',
    email: null, email_verified: false, expires_at: new Date(Date.now() + 600_000).toISOString(), used_at: null, order_id: null, ...o,
  }, error: null };
}
const premium = (tier = 'business') => { m.results['businesses.select'] = { data: { subscription_tier: tier, feature_trial_ends_at: null, name: 'Shop', country_code: 'NG' }, error: null }; };

beforeEach(() => {
  m.calls = [];
  m.results = {};
  m.user = { id: 'owner-1' };
  m.guard = { allowed: true };
  m.blocked = false;
  m.withinHours = true;
  m.biz = { id: 'biz-1', name: 'Shop', country_code: 'NG', bot_code: 'B1', timezone: 'Africa/Lagos', gateway: 'paystack', currency: 'NGN' };
  m.quote = { server_total: 200, server_discount: 0, server_volume_discount: 0, tax_snapshot: null };
  vi.stubEnv('WAAIIO_PAY_TABLES_ENABLED', 'true');
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('the Waaiio Pay tables switch (off by default)', () => {
  it('every table route refuses with 404 before any read, write or function call while the switch is off or unset', async () => {
    liveTable();
    verifiedToken();
    premium();
    for (const value of [undefined, 'false', '1', 'TRUE']) {
      if (value === undefined) vi.stubEnv('WAAIIO_PAY_TABLES_ENABLED', undefined as unknown as string);
      else vi.stubEnv('WAAIIO_PAY_TABLES_ENABLED', value);
      m.calls = [];
      const responses = [
        await sendOrder(),
        await bill(new NextRequest(`http://localhost/api/table/${CODE}/bill`), ctx()),
        await listCodes(new NextRequest(`http://localhost/api/table-codes?businessId=${BIZ}`)),
        await issueCode(new NextRequest('http://localhost/api/table-codes', { method: 'POST', body: JSON.stringify({ businessId: BIZ, resourceId: SEAT }) })),
        await accept(new NextRequest(`http://localhost/api/orders/${ORDER}/table-accept`, { method: 'POST', body: JSON.stringify({ businessId: BIZ }) }),
          { params: Promise.resolve({ id: ORDER }) }),
      ];
      for (const res of responses) {
        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({ error: 'Not found' });
      }
      expect(m.calls).toEqual([]);
    }
  });
});

describe('POST /api/table/[token]/order', () => {
  it('refuses a malformed, replaced or switched-off code with the "no longer in use" message, before reading the token', async () => {
    let res = await sendOrder({}, 'short');
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe(TABLE_CODE_GONE);
    liveTable({ codeActive: false });
    res = await sendOrder();
    expect(res.status).toBe(410);
    expect((await res.json()).error).toBe(TABLE_CODE_GONE);
    liveTable({ tableOn: false });
    res = await sendOrder();
    expect(res.status).toBe(410);
    expect(m.calls.some(c => c.table === 'web_checkout_tokens')).toBe(false);
    expect(rpcCalls()).toEqual([]);
  });

  it('refuses outside the web checkout gate, outside Premium, when closed now, and for a blocked customer, without calling the order function', async () => {
    liveTable(); verifiedToken(); premium();
    m.biz = null;
    expect((await sendOrder()).status).toBe(400);
    m.biz = { id: 'biz-1', name: 'Shop', country_code: 'NG', bot_code: 'B1', timezone: null, gateway: 'paystack', currency: 'NGN' };
    premium('free');
    const starter = await sendOrder();
    expect(starter.status).toBe(403);
    expect((await starter.json()).code).toBe('NOT_AVAILABLE');
    premium();
    m.results['whatsapp_config.select'] = { data: { auto_reply_enabled: true, business_hours: { monday: { enabled: true, open: '09:00', close: '17:00' } } }, error: null };
    m.withinHours = false;
    const closed = await sendOrder();
    expect(closed.status).toBe(409);
    expect(await closed.json()).toMatchObject({ code: 'CLOSED', error: 'Closed now' });
    m.withinHours = true;
    m.blocked = true;
    expect((await sendOrder()).status).toBe(403);
    expect(rpcCalls()).toEqual([]);
  });

  it('sends a table order (no delivery, shipping 0) and returns the order and bill', async () => {
    liveTable(); verifiedToken(); premium();
    m.results['rpc.svc_table_order_place_727'] = { data: { created: true, order_id: ORDER, reference_code: 'REF1', bill_id: BILL }, error: null };
    const res = await sendOrder({ notes: ' no onions ', expectedTotal: 200 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ orderId: ORDER, referenceCode: 'REF1', billId: BILL, tableName: 'Table 5' });
    const [call] = rpcCalls();
    expect(call.op).toBe('svc_table_order_place_727');
    expect(call.payload).toEqual({
      p_table_token: CODE, p_token_id: TOKEN_ID, p_user_id: 'guest-1',
      p_order: {
        total_amount: 200, discount_amount: 0, volume_discount_amount: 0, addons_total: 0, promo_code_id: null, notes: 'no onions',
        items: [{ product_id: PRODUCT, quantity: 2, unit_price: 100, variant_id: '', variant_label: '', addons: null }], tax_snapshot: null,
      },
    });
  });

  it('refuses a changed total before the order function', async () => {
    liveTable(); verifiedToken(); premium();
    const res = await sendOrder({ expectedTotal: 150 });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'TOTAL_CHANGED', total: 200 });
    expect(rpcCalls()).toEqual([]);
  });

  it('a repeat of a used token goes straight to the database, with no customer, and returns the same order', async () => {
    liveTable(); verifiedToken({ used_at: new Date().toISOString(), order_id: ORDER }); premium('free');
    m.results['rpc.svc_table_order_place_727'] = { data: { replay: true, order_id: ORDER, reference_code: 'REF1', bill_id: BILL }, error: null };
    const res = await sendOrder();
    expect(res.status).toBe(200);
    expect((await res.json()).orderId).toBe(ORDER);
    // The repeat sends nothing from the request: no customer and an empty order; the database answers from the token.
    expect(rpcCalls()[0].payload).toEqual({ p_table_token: CODE, p_token_id: TOKEN_ID, p_user_id: null, p_order: {} });
  });

  it('maps the database answers and errors to the guest\'s messages', async () => {
    liveTable(); verifiedToken(); premium();
    m.results['rpc.svc_table_order_place_727'] = { data: { error: 'table_off' }, error: null };
    expect(await (await sendOrder()).json()).toMatchObject({ code: 'CODE_INACTIVE', error: TABLE_CODE_GONE });
    m.results['rpc.svc_table_order_place_727'] = { data: { error: 'promo_already_used' }, error: null };
    expect((await (await sendOrder()).json()).code).toBe('PROMO_USED');
    m.results['rpc.svc_table_order_place_727'] = { data: null, error: { message: 'insufficient_stock:Product x has insufficient stock' } };
    const sold = await sendOrder();
    expect(sold.status).toBe(409);
    expect((await sold.json()).code).toBe('OUT_OF_STOCK');
    m.results['rpc.svc_table_order_place_727'] = { data: { error: 'token_already_used' }, error: null };
    expect((await sendOrder()).status).toBe(401);
  });
});

describe('GET /api/table/[token]/bill', () => {
  const read = (qs = '') => bill(new NextRequest(`http://localhost/api/table/${CODE}/bill${qs}`), ctx());

  it('shows first names, items and amounts, and never a phone or email', async () => {
    liveTable(); premium();
    m.results['table_bills.select'] = { data: { id: BILL, status: 'open', total_amount: '300.00', paid_amount: '100.00', opened_at: 't0', closed_at: null }, error: null };
    m.results['orders.select'] = { data: [{
      id: ORDER, reference_code: 'REF1', table_orderer_first_name: 'Ada', total_amount: '300.00', status: 'pending', created_at: 't1',
      order_items: [{ quantity: 2, unit_price: '150.00', variant_label: 'Large', addons: [{ id: 'a', name: 'Egg', price: 0, quantity: 1 }], products: { name: 'Rice' } }],
    }], error: null };
    const res = await read();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      tableName: 'Table 5', shopName: 'Shop', countryCode: 'NG',
      bill: { id: BILL, status: 'open', total: 300, paid: 100, left: 200, openedAt: 't0', closedAt: null },
      orders: [{ id: ORDER, referenceCode: 'REF1', firstName: 'Ada', status: 'pending', total: 300, placedAt: 't1',
        items: [{ name: 'Rice', variantLabel: 'Large', quantity: 2, unitPrice: 150, addons: [{ name: 'Egg', quantity: 1, price: 0 }] }] }],
    });
    const ordersRead = m.calls.find(c => c.table === 'orders')!;
    expect(ordersRead.columns).not.toMatch(/phone|email|address|user_id/);
    expect(ordersRead.filters).toContainEqual(['eq', 'table_bill_id', BILL]);
    expect(m.calls.find(c => c.table === 'table_bills')!.filters).toContainEqual(['eq', 'status', 'open']);
  });

  it('refuses a replaced code, and gives bill null when the table has no open bill', async () => {
    liveTable({ codeActive: false });
    expect((await read()).status).toBe(410);
    liveTable(); premium();
    const res = await read();
    expect(await res.json()).toEqual({ tableName: 'Table 5', shopName: 'Shop', countryCode: 'NG', bill: null });
  });

  it('with ?bill=<id>, reads that bill of this table and shop instead of the open one', async () => {
    liveTable(); premium();
    await read(`?bill=${BILL}`);
    const filters = m.calls.find(c => c.table === 'table_bills')!.filters;
    expect(filters).toContainEqual(['eq', 'id', BILL]);
    expect(filters).toContainEqual(['eq', 'seating_resource_id', SEAT]);
    expect(filters).toContainEqual(['eq', 'business_id', 'biz-1']); // the code's own shop
    expect(filters).not.toContainEqual(['eq', 'status', 'open']);
  });

  it('with ?bill=<id>, shows a bill settled just now, but an older settled bill of the same table reads as no bill', async () => {
    const settled = (minutesAgo: number) => ({ data: {
      id: BILL, status: 'paid', total_amount: '300.00', paid_amount: '300.00', opened_at: 't0',
      closed_at: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    }, error: null });
    liveTable(); premium();
    m.results['table_bills.select'] = settled(2);
    const recent = await (await read(`?bill=${BILL}`)).json();
    expect(recent.bill).toMatchObject({ id: BILL, status: 'paid', left: 0 });

    m.calls = [];
    m.results['table_bills.select'] = settled(SETTLED_BILL_WINDOW_MS / 60_000 + 1);
    const old = await read(`?bill=${BILL}`);
    expect(old.status).toBe(200);
    expect(await old.json()).toEqual({ tableName: 'Table 5', shopName: 'Shop', countryCode: 'NG', bill: null });
    expect(m.calls.some(c => c.table === 'orders')).toBe(false); // nothing of the old bill is read
  });
});

describe('/api/table-codes', () => {
  const post = (body: Record<string, unknown>) => issueCode(new NextRequest('http://localhost/api/table-codes', { method: 'POST', body: JSON.stringify(body) }));

  it('is owner only', async () => {
    m.user = null;
    expect((await post({ businessId: BIZ, resourceId: SEAT })).status).toBe(401);
    m.user = { id: 'owner-1' };
    m.guard = { allowed: false, status: 403, denial: { success: false, reason: 'business_not_found' } };
    expect((await post({ businessId: BIZ, resourceId: SEAT })).status).toBe(403);
    expect(rpcCalls()).toEqual([]);
  });

  it('refuses outside Premium before any write', async () => {
    premium('growth');
    const res = await post({ businessId: BIZ, resourceId: SEAT });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Waaiio Pay tables and Charge are part of Premium.', code: 'PREMIUM_REQUIRED' });
    expect(rpcCalls()).toEqual([]);
  });

  it('issues or replaces a code with a fresh 144-bit token', async () => {
    premium();
    m.results['rpc.svc_table_code_issue_727'] = { data: { token: CODE, created: true, replaced: true }, error: null };
    const res = await post({ businessId: BIZ, resourceId: SEAT, replace: true });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ token: CODE, created: true, replaced: true });
    const args = rpcCalls()[0].payload as Record<string, unknown>;
    expect(args).toMatchObject({ p_business_id: BIZ, p_resource_id: SEAT, p_user_id: 'owner-1', p_replace: true });
    expect(args.p_token).toMatch(/^[A-Za-z0-9_-]{24}$/);
    m.results['rpc.svc_table_code_issue_727'] = { data: { error: 'not_found' }, error: null };
    expect((await post({ businessId: BIZ, resourceId: SEAT })).status).toBe(404);
  });

  it('lists tables with their current code', async () => {
    premium();
    m.results['seating_resources.select'] = { data: [{ id: SEAT, name: 'Table 5', is_active: true }, { id: 't2', name: 'Bar', is_active: false }], error: null };
    m.results['table_codes.select'] = { data: [{ seating_resource_id: SEAT, token: CODE, created_at: 't' }], error: null };
    const res = await listCodes(new NextRequest(`http://localhost/api/table-codes?businessId=${BIZ}`));
    expect(await res.json()).toEqual({ premium: true, tables: [
      { id: SEAT, name: 'Table 5', isActive: true, token: CODE }, { id: 't2', name: 'Bar', isActive: false, token: null },
    ] });
  });
});

describe('POST /api/orders/[id]/table-accept', () => {
  const post = () => accept(new NextRequest(`http://localhost/api/orders/${ORDER}/table-accept`, {
    method: 'POST', body: JSON.stringify({ businessId: BIZ }),
  }), { params: Promise.resolve({ id: ORDER }) });

  it('is owner only and maps the function\'s answers', async () => {
    m.guard = { allowed: false, status: 403, denial: { success: false } };
    expect((await post()).status).toBe(403);
    expect(rpcCalls()).toEqual([]);
    m.guard = { allowed: true };
    m.results['rpc.svc_table_order_accept_727'] = { data: { accepted: true, already: false }, error: null };
    expect(await (await post()).json()).toEqual({ accepted: true, already: false });
    expect(rpcCalls()[0].payload).toEqual({ p_business_id: BIZ, p_order_id: ORDER, p_user_id: 'owner-1' });
    for (const [answer, status] of [['not_found', 404], ['not_table_order', 400], ['not_pending', 409]] as const) {
      m.results['rpc.svc_table_order_accept_727'] = { data: { error: answer }, error: null };
      expect((await post()).status).toBe(status);
    }
  });
});

describe('tableClosedNow (Q27 B; hours count only while auto-reply is on, Owner 2027-01-02)', () => {
  const hours = { friday: { enabled: true, open: '09:00', close: '17:00' } };
  it('auto-reply ON: stays open with no hours set or a failed read, and is closed outside set hours', async () => {
    const db = makeDb() as never;
    expect(await tableClosedNow(db, 'biz-1', null)).toBe(false);
    m.results['whatsapp_config.select'] = { data: { auto_reply_enabled: true, business_hours: {} }, error: null };
    expect(await tableClosedNow(db, 'biz-1', null)).toBe(false);
    m.results['whatsapp_config.select'] = { data: null, error: { message: 'boom' } };
    expect(await tableClosedNow(db, 'biz-1', null)).toBe(false);
    m.results['whatsapp_config.select'] = { data: { auto_reply_enabled: true, business_hours: hours }, error: null };
    m.withinHours = false;
    expect(await tableClosedNow(db, 'biz-1', 'Africa/Lagos')).toBe(true);
    m.withinHours = true;
    expect(await tableClosedNow(db, 'biz-1', 'Africa/Lagos')).toBe(false);
    expect(m.calls.find(c => c.table === 'whatsapp_config')?.columns).toBe('business_hours, auto_reply_enabled');
  });
  it('auto-reply OFF (or not set): saved hours are ignored and table ordering stays open, even outside those hours', async () => {
    const db = makeDb() as never;
    m.withinHours = false;
    for (const flag of [false, null, undefined]) {
      m.results['whatsapp_config.select'] = { data: { auto_reply_enabled: flag, business_hours: hours }, error: null };
      expect(await tableClosedNow(db, 'biz-1', 'Africa/Lagos')).toBe(false);
    }
  });
  it('the order route takes a table order outside saved hours when auto-reply is off', async () => {
    liveTable(); verifiedToken(); premium();
    m.withinHours = false;
    m.results['whatsapp_config.select'] = { data: { auto_reply_enabled: false, business_hours: hours }, error: null };
    m.results['rpc.svc_table_order_place_727'] = { data: { order_id: ORDER, reference_code: 'WA-1', bill_id: BILL }, error: null };
    const res = await sendOrder({ expectedTotal: 200 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ orderId: ORDER, referenceCode: 'WA-1', billId: BILL, tableName: 'Table 5' });
    expect(rpcCalls().some(c => c.op === 'svc_table_order_place_727')).toBe(true);
  });
});
