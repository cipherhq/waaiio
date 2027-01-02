/**
 * Small-fixes items 41/42 (2026-12-08). The orders table has no customer_email,
 * customer_phone or customer_name column (002 + every later ALTER).
 * - Customer delete now clears order contact fields (delivery_phone,
 *   delivery_address, pickup_address, dropoff_address, notes), matching the
 *   phone with and without "+", keeps money/status/items/custom/package fields,
 *   and reports a failure instead of success (Owner choice 2026-12-08).
 * - It refuses while the customer has open (not delivered/cancelled) orders in
 *   this business, before any write (Owner 2026-12-08, "Block until orders finish").
 * - findCustomerEmail no longer queries orders; its results are unchanged.
 * - #1764 (Owner 2027-01-01 "Clear on request"): it also clears the customer's name,
 *   phone and email from this shop's Scan to Pay payments through M722's
 *   svc_erase_scan_to_pay_contacts. The function itself is proven on real PostgreSQL
 *   in scan-to-pay-contact-erase-722-db.test.ts.
 * - #1757 (M727): it also clears the first name shown on a table bill
 *   (table_orderer_first_name); the guard that allows this is proven in
 *   waaiio-pay-table-ordering-727-db.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

type Call = { table: string; op: string; payload?: unknown; filters: unknown[][] };

const m = vi.hoisted(() => ({
  calls: [] as Call[],
  results: {} as Record<string, { data: unknown; error: unknown }>,
  audit: vi.fn(),
  inFlight: vi.fn(async () => false as boolean),
}));

function makeDb() {
  return {
    async rpc(name: string, args: unknown) {
      m.calls.push({ table: 'rpc', op: name, payload: args, filters: [] });
      return m.results[`rpc.${name}`] ?? { data: { records: 0, quotes: 0 }, error: null };
    },
    from(table: string) {
      const call: Call = { table, op: 'select', filters: [] };
      m.calls.push(call);
      const result = () => m.results[`${table}.${call.op}`] ?? { data: null, error: null };
      const b: Record<string, unknown> = {};
      const chain = (name: string) => (...args: unknown[]) => { call.filters.push([name, ...args]); return b; };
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
// The check itself runs on real PostgreSQL in scan-to-pay-contact-erase-722-db.test.ts.
vi.mock('@/lib/customers/scan-to-pay-in-flight', () => ({ scanToPayConfirmationInFlight: m.inFlight }));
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
const ordersCall = () => m.calls.find((c) => c.table === 'orders' && c.op === 'update');
const openCheck = () => m.calls.find((c) => c.table === 'orders' && c.op === 'select');

beforeEach(() => {
  m.calls = [];
  m.results = {};
  m.audit.mockReset();
  m.inFlight.mockReset();
  m.inFlight.mockResolvedValue(false);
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
      table_orderer_first_name: null,
    });
    // Money, status, items, custom order answers and package fields are never written.
    for (const kept of ['total_amount', 'platform_fee', 'status', 'custom_order_data', 'package_description', 'package_photo_url', 'user_id']) {
      expect(call.payload).not.toHaveProperty(kept);
    }
    expect(call.filters).toContainEqual(['eq', 'business_id', 'biz-1']);
    expect(call.filters).toContainEqual(['in', 'delivery_phone', ['2348031234567', '+2348031234567']]);
    // Review B P2-1: an order that opens between the check and this update is left untouched.
    expect(call.filters).toContainEqual(['in', 'status', ['delivered', 'cancelled']]);
    expect(call.filters.some(([, col]) => String(col).startsWith('customer_'))).toBe(false);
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
    expect(m.calls.map((c) => `${c.table}.${c.op}`)).toEqual(['orders.select', 'rpc.svc_erase_scan_to_pay_contacts', 'rpc.svc_wdq_erase_customer', 'orders.update']);
    expect(m.audit).not.toHaveBeenCalled();
  });

  it('refuses while the customer has an open order here, and changes nothing', async () => {
    m.results['orders.select'] = { data: [{ id: 'open-1' }], error: null };
    const res = await post('2348031234567');
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "Finish or cancel this customer's open orders first." });
    // Only the read ran: no order, customer profile, booking, chat or session writes, no audit row.
    expect(m.calls.map((c) => `${c.table}.${c.op}`)).toEqual(['orders.select']);
    expect(m.audit).not.toHaveBeenCalled();
    const check = openCheck()!;
    expect(check.filters).toContainEqual(['eq', 'business_id', 'biz-1']);
    expect(check.filters).toContainEqual(['in', 'delivery_phone', ['2348031234567', '+2348031234567']]);
    expect(check.filters).toContainEqual(['not', 'status', 'in', '(delivered,cancelled)']);
  });

  it('proceeds and clears as before when only delivered or cancelled orders remain', async () => {
    m.results['orders.select'] = { data: [], error: null };
    m.results['orders.update'] = { data: [{ id: 'done-1' }], error: null };
    const res = await post('+2348031234567');
    expect(res.status).toBe(200);
    expect((await res.json()).anonymized.orders).toBe(1);
    expect(m.calls.map((c) => `${c.table}.${c.op}`).slice(0, 5))
      .toEqual(['orders.select', 'rpc.svc_erase_scan_to_pay_contacts', 'rpc.svc_wdq_erase_customer', 'orders.update', 'customer_profiles.update']);
  });

  // PR #1319 review A P2-3: the M604 address guard lets the order address be cleared only after the Waaiio Delivery
  // drop-offs of this customer at this shop are erased, so the route erases them first.
  it('erases the Waaiio Delivery drop-offs of this customer here before clearing the order fields', async () => {
    const res = await post('+2348031234567');
    expect(res.status).toBe(200);
    const order = m.calls.map((c) => `${c.table}.${c.op}`);
    expect(order.indexOf('rpc.svc_wdq_erase_customer')).toBeLessThan(order.indexOf('orders.update'));
    expect(m.calls.find((c) => c.table === 'rpc')!.payload).toEqual({ p_business_id: 'biz-1', p_phone: '2348031234567' });
  });

  it('forgets this customer\'s last chat start at this shop (M625 bot_visit_starts, digits only)', async () => {
    m.results['bot_visit_starts.delete'] = { data: [{ business_id: 'biz-1' }], error: null };
    const res = await post('+2348031234567');
    expect(res.status).toBe(200);
    const call = m.calls.find((c) => c.table === 'bot_visit_starts')!;
    expect(call.op).toBe('delete');
    expect(call.filters).toEqual([['eq', 'business_id', 'biz-1'], ['eq', 'customer_phone', '2348031234567']]);
    expect((await res.json()).anonymized.bot_visit_starts).toBe(1);
  });

  it('reports a failure, and clears no order, when the Waaiio Delivery erase errors', async () => {
    m.results['rpc.svc_wdq_erase_customer'] = { data: null, error: { message: 'boom' } };
    const res = await post('2348031234567');
    expect(res.status).toBe(500);
    expect(m.calls.map((c) => `${c.table}.${c.op}`)).toEqual(['orders.select', 'rpc.svc_erase_scan_to_pay_contacts', 'rpc.svc_wdq_erase_customer']);
    expect(m.audit).not.toHaveBeenCalled();
  });

  it('reports a failure, and changes nothing, when the open-order check errors', async () => {
    m.results['orders.select'] = { data: null, error: { message: 'boom' } };
    const res = await post('2348031234567');
    expect(res.status).toBe(500);
    expect(m.calls.map((c) => `${c.table}.${c.op}`)).toEqual(['orders.select']);
    expect(m.audit).not.toHaveBeenCalled();
  });
});

describe('customer delete clears Scan to Pay contact details (#1764)', () => {
  const s2pCall = () => m.calls.find((c) => c.table === 'rpc' && c.op === 'svc_erase_scan_to_pay_contacts');

  it('calls the M722 erase for this shop and the customer\'s phone (without "+"), and counts the payments', async () => {
    m.results['rpc.svc_erase_scan_to_pay_contacts'] = { data: 2, error: null };
    const res = await post('+2348031234567');
    expect(res.status).toBe(200);
    expect(s2pCall()!.payload).toEqual({ p_business_id: 'biz-1', p_phone: '2348031234567' });
    expect((await res.json()).anonymized.scan_to_pay_payments).toBe(2);
    // It is the first write (right after the open-order read), so M722's own in-flight refusal stops
    // the delete before anything changes, and a failed run can still be retried from the dashboard.
    const order = m.calls.map((c) => `${c.table}.${c.op}`);
    expect(order.slice(0, 2)).toEqual(['orders.select', 'rpc.svc_erase_scan_to_pay_contacts']);
    expect(m.audit).toHaveBeenCalledTimes(1);
    expect(m.audit.mock.calls[0][1].changes.anonymized_records.scan_to_pay_payments).toBe(2);
  });

  it('reports a failure before anything changes, when the erase errors', async () => {
    m.results['rpc.svc_erase_scan_to_pay_contacts'] = { data: null, error: { message: 'boom' } };
    const res = await post('2348031234567');
    expect(res.status).toBe(500);
    expect((await res.json()).success).toBeUndefined();
    expect(m.calls.map((c) => `${c.table}.${c.op}`)).toEqual(['orders.select', 'rpc.svc_erase_scan_to_pay_contacts']);
    expect(m.audit).not.toHaveBeenCalled();
  });

  it('asks to wait, with nothing changed, when M722 itself finds a confirmation in flight (it started after the first check)', async () => {
    m.results['rpc.svc_erase_scan_to_pay_contacts'] = { data: null, error: { code: '55006', message: 's2p_erase_refused: confirmation_in_flight' } };
    const res = await post('2348031234567');
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'A payment from this customer is still being confirmed. Try again in a few minutes.' });
    expect(m.calls.map((c) => `${c.table}.${c.op}`)).toEqual(['orders.select', 'rpc.svc_erase_scan_to_pay_contacts']);
    expect(m.audit).not.toHaveBeenCalled();
  });

  it('passes digits only when the shop sends a formatted phone', async () => {
    await post('+234 (803) 123-4567');
    expect(s2pCall()!.payload).toEqual({ p_business_id: 'biz-1', p_phone: '2348031234567' });
  });

  it('refuses, before anything changes, while one of this customer\'s Scan to Pay payments is being confirmed (Owner "Ask to wait")', async () => {
    m.inFlight.mockResolvedValue(true);
    const res = await post('+234 (803) 123-4567');
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'A payment from this customer is still being confirmed. Try again in a few minutes.' });
    expect(m.inFlight).toHaveBeenCalledWith(expect.anything(), 'biz-1', '2348031234567');
    // Only the open-order read ran: no erase, no order, profile, booking, chat or session write, no audit.
    expect(m.calls.map((c) => `${c.table}.${c.op}`)).toEqual(['orders.select']);
    expect(m.audit).not.toHaveBeenCalled();
  });

  it('proceeds once no confirmation is in flight (sent, ended, or never started)', async () => {
    m.inFlight.mockResolvedValue(false);
    expect((await post('2348031234567')).status).toBe(200);
    expect(s2pCall()).toBeDefined();
  });

  it('reports a failure, and changes nothing, when the in-flight check cannot read', async () => {
    m.inFlight.mockRejectedValue(new Error('boom'));
    expect((await post('2348031234567')).status).toBe(500);
    expect(m.calls.map((c) => `${c.table}.${c.op}`)).toEqual(['orders.select']);
    expect(m.audit).not.toHaveBeenCalled();
  });

  it('skips the Scan to Pay steps for a phone that is more than formatting around digits', async () => {
    for (const phone of ['abc2348031234567', '2348031234567; x', '12']) {
      m.calls = []; m.inFlight.mockClear();
      const res = await post(phone);
      expect(res.status).toBe(200);
      expect(m.inFlight).not.toHaveBeenCalled();
      expect(s2pCall()).toBeUndefined();
      expect((await res.json()).anonymized.scan_to_pay_payments).toBe(0);
    }
  });

  it('never runs while the customer has an open order', async () => {
    m.results['orders.select'] = { data: [{ id: 'open-1' }], error: null };
    expect((await post('2348031234567')).status).toBe(409);
    expect(s2pCall()).toBeUndefined();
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
