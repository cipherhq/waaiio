/**
 * Rules and Sequences triggers fire from the real event paths, exactly once.
 *
 * Runs the real handlers (dashboard booking status route, dashboard order
 * single and bulk status routes, the bot's "cancel booking" handler, the
 * After Payment hook) with the real rules engine and sequence service against
 * an in-memory table store. Mocked: auth, capability guard, rate limiter,
 * channel lookup (records sends), customer localization, waitlist notify,
 * rider dispatch, email fallback, logger.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { readFileSync } from 'fs';
import { join } from 'path';

type Row = Record<string, any>;

// ── In-memory table store with the PostgREST-style chain the code uses ──
const m = vi.hoisted(() => ({
  tables: {} as Record<string, Row[]>,
  sends: [] as Array<{ to: string; text: string }>,
  user: { id: 'owner-1' } as { id: string } | null,
}));

function makeDb() {
  class Q {
    private filters: Array<(r: Row) => boolean> = [];
    private op: 'select' | 'update' | 'insert' | 'delete' = 'select';
    private patch: Row | null = null;
    private returning = false;
    private mode: 'many' | 'single' | 'maybe' = 'many';
    private sortKey: string | null = null;
    private asc = true;
    private max: number | null = null;
    constructor(private table: string) {}
    private rows() { return (m.tables[this.table] ||= []); }
    select() { if (this.op !== 'select') this.returning = true; return this; }
    eq(c: string, v: unknown) { this.filters.push(r => r[c] === v); return this; }
    neq(c: string, v: unknown) { this.filters.push(r => r[c] !== v); return this; }
    in(c: string, vs: unknown[]) { this.filters.push(r => vs.includes(r[c])); return this; }
    or() { return this; }
    order(c: string, o: { ascending?: boolean } = {}) { this.sortKey = c; this.asc = o.ascending !== false; return this; }
    limit(n: number) { this.max = n; return this; }
    single() { this.mode = 'single'; return this; }
    maybeSingle() { this.mode = 'maybe'; return this; }
    update(p: Row) { this.op = 'update'; this.patch = p; return this; }
    delete() { this.op = 'delete'; return this; }
    insert(p: Row | Row[]) {
      const list = Array.isArray(p) ? p : [p];
      for (const row of list) {
        if (this.table === 'bot_sequence_enrollments' && row.status === 'active' && this.rows().some(r =>
          r.status === 'active' && r.sequence_id === row.sequence_id && r.customer_phone === row.customer_phone)) {
          return Promise.resolve({ data: null, error: { code: '23505', message: 'duplicate' } });
        }
        this.rows().push({ id: `${this.table}-${this.rows().length + 1}`, ...row });
      }
      return Promise.resolve({ data: null, error: null });
    }
    private run() {
      let hit = this.rows().filter(r => this.filters.every(f => f(r)));
      if (this.op === 'update') { hit.forEach(r => Object.assign(r, this.patch)); }
      if (this.op === 'delete') { m.tables[this.table] = this.rows().filter(r => !hit.includes(r)); }
      if (this.sortKey) {
        const k = this.sortKey;
        hit = [...hit].sort((a, b) => (a[k] > b[k] ? 1 : a[k] < b[k] ? -1 : 0) * (this.asc ? 1 : -1));
      }
      if (this.max != null) hit = hit.slice(0, this.max);
      if (this.op !== 'select' && !this.returning) return { data: null, error: null };
      if (this.mode === 'single') return hit.length === 1 ? { data: hit[0], error: null } : { data: null, error: { message: 'not single' } };
      if (this.mode === 'maybe') return { data: hit[0] ?? null, error: null };
      return { data: hit, error: null };
    }
    then(res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) { return Promise.resolve(this.run()).then(res, rej); }
  }
  return {
    from: (t: string) => new Q(t),
    auth: { getUser: async () => ({ data: { user: m.user } }) },
    rpc: async (fn: string, args: Row) => {
      const bookings = m.tables.bookings || [];
      if (fn === 'mark_booking_no_show') {
        const b = bookings.find(r => r.id === args.p_booking_id);
        if (!b || b.no_show_at) return { data: { marked: false, reason: 'already' }, error: null };
        b.no_show_at = 'now'; b.status = 'no_show';
        return { data: { marked: true, slot_released: true }, error: null };
      }
      if (fn === 'cancel_booking_with_release') {
        const b = bookings.find(r => r.id === args.p_booking_id);
        if (!b || !['pending', 'confirmed'].includes(b.status)) return { data: { cancelled: false, reason: 'not_cancellable' }, error: null };
        b.status = 'cancelled';
        return { data: { cancelled: true, session_released: false }, error: null };
      }
      return { data: null, error: null };
    },
  };
}
const db = makeDb();

vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => db }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => db }));
vi.mock('@/lib/capabilities/api-guard', () => ({
  requireCapability: async () => ({ allowed: true }),
  requireAnyCapability: async () => ({ allowed: true }),
}));
vi.mock('@/lib/api-auth', () => ({ authenticateRequest: async () => ({ user: { id: 'owner-1' } }) }));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: async () => null, getRateLimitKey: () => 'k' }));
vi.mock('@/lib/channels/channel-resolver', () => ({
  ChannelResolver: class {
    resolveByBusinessId = async () => ({ sender: {
      sendText: async (a: { to: string; text: string }) => { m.sends.push(a); return { success: true }; },
    } });
  },
}));
vi.mock('@/lib/channels/send-or-email', () => ({ sendOrEmail: async () => ({}), findCustomerEmail: async () => null }));
vi.mock('@/lib/payments/proactive-localization', () => ({ resolveProactiveLocalization: async () => ({ language: 'en' }) }));
vi.mock('@/lib/waitlist/auto-notify', () => ({ notifyWaitlistOnSlotOpen: async () => {} }));
vi.mock('@/lib/rider-dispatch/ready', () => ({ dispatchAfterReady: async () => new Set() }));
vi.mock('@/lib/logger', () => {
  const log = () => {};
  const logger: Row = { debug: log, info: log, warn: log, error: log };
  logger.withContext = () => logger;
  return { logger };
});

import { PATCH as bookingStatus } from '@/app/api/bookings/[id]/status/route';
import { POST as orderStatus } from '@/app/api/orders/update-status/route';
import { POST as orderBulkStatus } from '@/app/api/orders/bulk-update-status/route';
import { handleModifyBooking } from '@/lib/bot/handlers/my-bookings';
import { enrollAfterPaymentOnce } from '../after-payment';
import { fireCustomerOrderCancelled } from '../order-status-automation';
import { evaluateRules } from '../rules-engine';
import { RULE_PRIORITY_HINT, RULE_PRIORITY_RUNS_HIGHEST_FIRST } from '../rule-priority';

const BIZ = 'biz-1';
const CUSTOMER = '+2348011112222';
const req = (method: string, body: Row) => new NextRequest('http://localhost/x', {
  method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' },
});

function rule(trigger: string, message: string, priority = 10): Row {
  return {
    id: `rule-${trigger}-${priority}`, business_id: BIZ, name: `R ${trigger}`, trigger_event: trigger,
    conditions: [], action_type: 'send_message', action_payload: { message }, priority, is_active: true,
  };
}
function sequence(trigger: string): Row {
  return { id: `seq-${trigger}`, business_id: BIZ, trigger_event: trigger, is_active: true };
}
const ruleSends = (text: string) => m.sends.filter(s => s.text === text);
const enrollments = (seqTrigger: string) => (m.tables.bot_sequence_enrollments || []).filter(e => e.sequence_id === `seq-${seqTrigger}`);

beforeEach(() => {
  m.sends.length = 0;
  m.tables = {
    businesses: [{ id: BIZ, name: 'Ada Shop', owner_id: 'owner-1', phone: '+2348099990000' }],
    bookings: [{
      id: 'bk-1', business_id: BIZ, service_id: 'svc-1', user_id: 'cust-user', guest_phone: CUSTOMER, guest_name: 'Tola',
      reference_code: 'BK1', date: '2026-12-20', time: '10:00', status: 'confirmed', checked_in_at: null, checked_out_at: null,
      no_show_at: null, staff_id: null, services: { name: 'Haircut' }, total_amount: 8000,
      businesses: { name: 'Ada Shop', country_code: 'NG', owner_id: 'owner-1', metadata: {} },
    }],
    orders: [
      { id: 'or-1', business_id: BIZ, reference_code: 'OR1', delivery_phone: CUSTOMER, status: 'confirmed', payment_due: null, total_amount: 5000 },
      { id: 'or-2', business_id: BIZ, reference_code: 'OR2', delivery_phone: '+2348033334444', status: 'confirmed', payment_due: null, total_amount: 7000 },
    ],
    profiles: [],
    customer_suspensions: [],
    bot_rules: [],
    bot_sequences: [],
    bot_sequence_steps: [],
    bot_sequence_enrollments: [],
    bot_sessions: [],
  };
});

describe('booking triggers from the dashboard status route', () => {
  it('No-Show fires the rule and After No-Show enrolls, once; a second click fires nothing', async () => {
    m.tables.bot_rules.push(rule('booking_no_show', 'We missed you {{customer_name}}'));
    m.tables.bot_sequences.push(sequence('after_no_show'));

    const first = await bookingStatus(req('PATCH', { action: 'no_show', notify_customer: false }), { params: Promise.resolve({ id: 'bk-1' }) });
    expect(first.status).toBe(200);
    const second = await bookingStatus(req('PATCH', { action: 'no_show', notify_customer: false }), { params: Promise.resolve({ id: 'bk-1' }) });
    expect(second.status).toBe(400);

    expect(ruleSends('We missed you Tola')).toEqual([{ to: '2348011112222', text: 'We missed you Tola' }]);
    expect(enrollments('after_no_show')).toHaveLength(1);
    expect(enrollments('after_no_show')[0]).toMatchObject({ business_id: BIZ, customer_phone: '2348011112222', status: 'active' });
  });

  it('a shop cancel fires Booking Cancelled and After Cancellation once; a repeat is refused and fires nothing', async () => {
    m.tables.bot_rules.push(rule('booking_cancelled', 'Booking {{reference_code}} cancelled'));
    m.tables.bot_sequences.push(sequence('after_cancellation'));

    expect((await bookingStatus(req('PATCH', { action: 'cancel', notify_customer: false }), { params: Promise.resolve({ id: 'bk-1' }) })).status).toBe(200);
    expect((await bookingStatus(req('PATCH', { action: 'cancel', notify_customer: false }), { params: Promise.resolve({ id: 'bk-1' }) })).status).toBe(400);

    expect(ruleSends('Booking BK1 cancelled')).toHaveLength(1);
    expect(enrollments('after_cancellation')).toHaveLength(1);
  });

  it('conditions on service_name and total_amount (the Rules page suggestions) match booking events', async () => {
    m.tables.bot_rules.push({
      ...rule('booking_no_show', 'Missed {{service_name}} worth {{total_amount}}'),
      conditions: [{ field: 'service_name', op: 'eq', value: 'Haircut' }, { field: 'total_amount', op: 'gt', value: 5000 }],
    });
    m.tables.bot_rules.push({ ...rule('booking_no_show', 'never', 5), conditions: [{ field: 'total_amount', op: 'gt', value: 9000 }] });
    await bookingStatus(req('PATCH', { action: 'no_show', notify_customer: false }), { params: Promise.resolve({ id: 'bk-1' }) });
    expect(ruleSends('Missed Haircut worth 8000')).toHaveLength(1);
    expect(ruleSends('never')).toHaveLength(0);
  });

  it('a suspended customer gets no rule message (the #1103 block still applies)', async () => {
    m.tables.customer_suspensions.push({ id: 's-1', phone: '2348011112222' });
    m.tables.bot_rules.push(rule('booking_no_show', 'We missed you {{customer_name}}'));

    expect((await bookingStatus(req('PATCH', { action: 'no_show', notify_customer: false }), { params: Promise.resolve({ id: 'bk-1' }) })).status).toBe(200);
    expect(ruleSends('We missed you Tola')).toHaveLength(0);
  });

  it('check-in fires neither trigger', async () => {
    m.tables.bot_rules.push(rule('booking_cancelled', 'x'), rule('booking_no_show', 'y'));
    m.tables.bot_sequences.push(sequence('after_cancellation'), sequence('after_no_show'));
    await bookingStatus(req('PATCH', { action: 'check_in', notify_customer: false }), { params: Promise.resolve({ id: 'bk-1' }) });
    expect(m.sends).toHaveLength(0);
    expect(m.tables.bot_sequence_enrollments).toHaveLength(0);
  });
});

describe('booking cancelled by the customer in the bot', () => {
  it('fires Booking Cancelled and After Cancellation once', async () => {
    m.tables.bot_rules.push(rule('booking_cancelled', 'Sorry to see you go {{customer_name}}'));
    m.tables.bot_sequences.push(sequence('after_cancellation'));
    const session = { id: 'sess-1', user_id: 'cust-user', business_id: BIZ, session_data: { selected_booking_id: 'bk-1' } } as any;
    const botSends: Array<{ to: string; text: string }> = [];
    const sender = { sendText: async (a: { to: string; text: string }) => { botSends.push(a); return { success: true }; } } as any;
    const sendText = async () => {};

    await handleModifyBooking(db as any, sender, sendText, {} as any, session, '2348011112222', 'cancel_booking');
    // A second tap on the same button: the booking is no longer cancellable.
    await handleModifyBooking(db as any, sender, sendText, {} as any, session, '2348011112222', 'cancel_booking');

    // The rule message goes out on the booking's own shop channel (ChannelResolver for
    // bookings.business_id), never on the session-bound inbound sender.
    expect(ruleSends('Sorry to see you go Tola')).toEqual([{ to: '2348011112222', text: 'Sorry to see you go Tola' }]);
    expect(botSends.filter(s => s.text === 'Sorry to see you go Tola')).toHaveLength(0);
    expect(enrollments('after_cancellation')).toHaveLength(1);
  });
});

describe('order triggers from the dashboard status routes', () => {
  it('Order Delivered fires once; setting the same status again fires nothing', async () => {
    m.tables.bot_rules.push(rule('order_delivered', 'Enjoy order {{reference_code}}'));
    await orderStatus(req('POST', { orderId: 'or-1', businessId: BIZ, status: 'delivered' }));
    await orderStatus(req('POST', { orderId: 'or-1', businessId: BIZ, status: 'delivered' }));
    expect(ruleSends('Enjoy order OR1')).toHaveLength(1);
  });

  it('Order Cancelled + After Cancellation fire once per order from bulk; a repeat fires nothing', async () => {
    m.tables.bot_rules.push(rule('order_cancelled', 'Order {{reference_code}} cancelled'));
    m.tables.bot_sequences.push(sequence('after_cancellation'));
    await orderBulkStatus(req('POST', { orderIds: ['or-1', 'or-2'], businessId: BIZ, status: 'cancelled' }));
    await orderBulkStatus(req('POST', { orderIds: ['or-1', 'or-2'], businessId: BIZ, status: 'cancelled' }));
    expect(ruleSends('Order OR1 cancelled')).toHaveLength(1);
    expect(ruleSends('Order OR2 cancelled')).toHaveLength(1);
    expect(enrollments('after_cancellation').map(e => e.customer_phone).sort()).toEqual(['2348011112222', '2348033334444']);
  });

  it('other statuses fire no order automation', async () => {
    m.tables.bot_rules.push(rule('order_delivered', 'd'), rule('order_cancelled', 'c'));
    m.tables.bot_sequences.push(sequence('after_cancellation'));
    await orderStatus(req('POST', { orderId: 'or-1', businessId: BIZ, status: 'processing' }));
    expect(ruleSends('d')).toHaveLength(0);
    expect(ruleSends('c')).toHaveLength(0);
    expect(m.tables.bot_sequence_enrollments).toHaveLength(0);
  });
});

describe('order cancelled by the customer in chat (Owner Q3: only a person cancelling fires)', () => {
  it('fires Order Cancelled + After Cancellation once, only when cancel_order_immediate really cancelled', async () => {
    m.tables.bot_rules.push(rule('order_cancelled', 'Order {{reference_code}} cancelled'));
    m.tables.bot_sequences.push(sequence('after_cancellation'));
    const sends: Array<{ to: string; text: string }> = [];
    const send = async (to: string, text: string) => { sends.push({ to, text }); };

    await fireCustomerOrderCancelled(db as any, BIZ, 'Ada Shop', 'or-1', { cancelled: true }, send);
    // A repeat tap: the RPC refuses (already cancelled / paid) and nothing fires.
    await fireCustomerOrderCancelled(db as any, BIZ, 'Ada Shop', 'or-1', { cancelled: false }, send);
    await fireCustomerOrderCancelled(db as any, BIZ, 'Ada Shop', 'or-1', null, send);
    // Another shop's order id never fires this shop's automation.
    await fireCustomerOrderCancelled(db as any, 'biz-other', 'X', 'or-1', { cancelled: true }, send);

    expect(sends).toEqual([{ to: '2348011112222', text: 'Order OR1 cancelled' }]);
    expect(enrollments('after_cancellation')).toHaveLength(1);
  });

  it('all three customer cancel paths in the ordering flow hand the RPC result to the trigger', () => {
    const src = readFileSync(join(process.cwd(), 'lib/bot/flows/ordering.flow.ts'), 'utf8');
    expect(src.match(/\(\{ data: cancelResult \} = await ctx\.supabase\.rpc\('cancel_order_immediate'/g)).toHaveLength(3);
    expect(src.match(/fireCustomerOrderCancelled\(ctx\.supabase, ctx\.business\.id, ctx\.business\.name \|\| '', orderId, cancelResult,/g)).toHaveLength(3);
  });

  it('automatic expiry and navigation clean-up never fire order automation', () => {
    for (const f of ['lib/bot/handlers/escape-hatches.ts', 'app/api/cron/expire-transfers/route.ts', 'app/api/cron/cleanup/route.ts']) {
      const src = readFileSync(join(process.cwd(), f), 'utf8');
      expect(src, f).not.toMatch(/fireCustomerOrderCancelled|fireOrderStatusAutomation|fireAutomationEvent|order_cancelled/);
    }
  });
});

describe('After Payment', () => {
  it('enrolls only on the first Stage 2 run for an order (spend freshly applied)', async () => {
    m.tables.bot_sequences.push(sequence('after_payment'));
    await enrollAfterPaymentOnce(db as any, 'or-1', { applied: true, already_applied: false });
    // Completed enrollment, then a webhook replay: already_applied=true must not re-enroll.
    enrollments('after_payment')[0].status = 'completed';
    await enrollAfterPaymentOnce(db as any, 'or-1', { applied: true, already_applied: true });
    await enrollAfterPaymentOnce(db as any, 'or-1', { applied: false });
    await enrollAfterPaymentOnce(db as any, 'or-1', null);
    expect(enrollments('after_payment')).toHaveLength(1);
    expect(enrollments('after_payment')[0]).toMatchObject({ customer_phone: '2348011112222', business_id: BIZ });
  });

  it('process-success hands the spend result to enrollAfterPaymentOnce in its own try', () => {
    const src = readFileSync(join(process.cwd(), 'lib/payments/process-success.ts'), 'utf8');
    expect(src).toContain("enrollAfterPaymentOnce(supabase, orderId, spendResult)");
  });
});

describe('Rules priority hint matches the evaluation order', () => {
  it('rules run highest priority number first, and the hint says so', async () => {
    m.tables.bot_rules.push(rule('booking_created', 'low', 1), rule('booking_created', 'high', 20), rule('booking_created', 'mid', 10));
    const order: string[] = [];
    await evaluateRules(db as any, BIZ, 'booking_created', { customer_phone: CUSTOMER }, async (_p, text) => { order.push(text); });
    expect(order).toEqual(['high', 'mid', 'low']);
    expect(RULE_PRIORITY_RUNS_HIGHEST_FIRST).toBe(true);
    expect(RULE_PRIORITY_HINT).toBe('Higher number runs first');
  });

  it('the Rules page shows the shared hint, not the old backwards text', () => {
    const page = readFileSync(join(process.cwd(), 'app/dashboard/rules/page.tsx'), 'utf8');
    expect(page).toContain('{RULE_PRIORITY_HINT}');
    expect(page).not.toContain('Lower number = higher priority');
  });
});
