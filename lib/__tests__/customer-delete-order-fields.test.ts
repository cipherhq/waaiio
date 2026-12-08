/**
 * Small-fixes items 41/42 (2026-12-08). The orders table has no customer_email,
 * customer_phone or customer_name column (002 + every later ALTER).
 * - Customer delete now clears order contact fields (delivery_phone,
 *   delivery_address, pickup_address, dropoff_address, notes), matching the
 *   phone with and without "+", keeps money/status/items/custom/package fields,
 *   and reports a failure instead of success (Owner choice 2026-12-08).
 * - findCustomerEmail no longer queries orders; its results are unchanged.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

type Call = { table: string; op: string; payload?: unknown; filters: Array<[string, string, unknown]> };

const m = vi.hoisted(() => ({
  calls: [] as Call[],
  results: {} as Record<string, { data: unknown; error: unknown }>,
  audit: vi.fn(),
}));

function makeDb() {
  return {
    from(table: string) {
      const call: Call = { table, op: 'select', filters: [] };
      m.calls.push(call);
      const result = () => m.results[`${table}.${call.op}`] ?? { data: null, error: null };
      const b: Record<string, unknown> = {};
      const chain = (name: string) => (...args: unknown[]) => { call.filters.push([name, String(args[0]), args[1]]); return b; };
      for (const f of ['eq', 'in', 'or', 'not', 'order', 'limit']) b[f] = chain(f);
      b.select = () => b;
      b.update = (payload: unknown) => { call.op = 'update'; call.payload = payload; return b; };
      b.delete = () => { call.op = 'delete'; return b; };
      b.maybeSingle = async () => result();
      b.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(result()).then(res, rej);
      return b;
    },
  };
}

vi.mock('@/lib/api-auth', () => ({
  authenticateRequest: vi.fn(async () => ({ user: { id: 'owner-1' }, businessId: 'biz-1', service: makeDb() })),
}));
vi.mock('@/lib/audit/log', () => ({ logAudit: m.audit }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/email/client', () => ({ sendEmail: vi.fn() }));
vi.mock('@/lib/sms/send', () => ({ sendBusinessSms: vi.fn() }));
vi.mock('@/lib/customer-block', () => ({ customerEmailSendBlocked: vi.fn() }));

import { POST } from '@/app/api/customers/delete/route';
import { findCustomerEmail } from '@/lib/channels/send-or-email';

const post = (phone: string) => POST(new NextRequest('http://localhost/api/customers/delete', {
  method: 'POST',
  body: JSON.stringify({ business_id: 'biz-1', customer_phone: phone }),
}));
const ordersCall = () => m.calls.find((c) => c.table === 'orders');

beforeEach(() => {
  m.calls = [];
  m.results = {};
  m.audit.mockReset();
});

describe('customer delete clears order contact fields (item 42)', () => {
  it('nulls exactly the five contact fields on this shop’s orders and counts them', async () => {
    m.results['orders.update'] = { data: [{ id: 'o1' }, { id: 'o2' }], error: null };
    const res = await post('2348031234567');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.anonymized.orders).toBe(2);

    const call = ordersCall()!;
    expect(call.op).toBe('update');
    expect(call.payload).toEqual({
      delivery_phone: null, delivery_address: null, pickup_address: null, dropoff_address: null, notes: null,
    });
    // Money, status, items, custom order answers and package fields are never written.
    for (const kept of ['total_amount', 'platform_fee', 'status', 'custom_order_data', 'package_description', 'package_photo_url', 'user_id']) {
      expect(call.payload).not.toHaveProperty(kept);
    }
    expect(call.filters).toContainEqual(['eq', 'business_id', 'biz-1']);
    expect(call.filters).toContainEqual(['in', 'delivery_phone', ['2348031234567', '+2348031234567']]);
    expect(call.filters.some(([, col]) => col.startsWith('customer_'))).toBe(false);
  });

  it('matches the same two forms when the shop sends the phone with "+"', async () => {
    await post('+2348031234567');
    expect(ordersCall()!.filters).toContainEqual(['in', 'delivery_phone', ['2348031234567', '+2348031234567']]);
  });

  it('reports a failure, and changes nothing else, when the order update errors', async () => {
    m.results['orders.update'] = { data: null, error: { message: 'boom' } };
    const res = await post('2348031234567');
    expect(res.status).toBe(500);
    expect((await res.json()).success).toBeUndefined();
    expect(m.calls.map((c) => c.table)).toEqual(['orders']);
    expect(m.audit).not.toHaveBeenCalled();
  });
});

describe('findCustomerEmail without the orders branch (item 41)', () => {
  it('returns the profile email first', async () => {
    m.results['customer_profiles.select'] = { data: { email: 'p@x.test' }, error: null };
    m.results['bookings.select'] = { data: { guest_email: 'b@x.test' }, error: null };
    expect(await findCustomerEmail(makeDb() as never, '2348031234567', 'biz-1')).toBe('p@x.test');
  });

  it('falls back to the latest booking email', async () => {
    m.results['bookings.select'] = { data: { guest_email: 'b@x.test' }, error: null };
    expect(await findCustomerEmail(makeDb() as never, '2348031234567', 'biz-1')).toBe('b@x.test');
  });

  it('returns null when neither has one, and never queries orders', async () => {
    expect(await findCustomerEmail(makeDb() as never, '2348031234567', 'biz-1')).toBeNull();
    expect(m.calls.map((c) => c.table)).toEqual(['customer_profiles', 'bookings']);
  });
});
