/**
 * Rules and Sequences triggers fire from the real event paths, exactly once.
 *
 * Runs the real handlers (dashboard booking status route, dashboard order
 * single and bulk status routes, the bot's "cancel booking" handler, the
 * After Payment hook) with the real rules engine and sequence service against
 * an in-memory table store. Mocked: auth, capability guard, rate limiter,
 * channel lookup (records sends), customer localization, waitlist notify,
 * rider dispatch, email fallback, alerts, PostHog, logger. The proactive
 * sender's STOP opt-out and 24-hour window checks run for real against the store.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { readFileSync } from 'fs';
import { join } from 'path';

type Row = Record<string, any>;

// ── In-memory table store with the PostgREST-style chain the code uses ──
const m = vi.hoisted(() => ({
  tables: {} as Record<string, Row[]>,
  visitClaimFails: false,
  sends: [] as Array<{ to: string; text: string }>,
  /** For each entry in sends, the business whose channel sent it. */
  sentVia: [] as string[],
  user: { id: 'owner-1' } as { id: string } | null,
  /** #1396: a business whose channel resolution throws (strictReads read error). */
  throwResolveFor: null as string | null,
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
    gte(c: string, v: any) { this.filters.push(r => r[c] >= v); return this; }
    lte(c: string, v: any) { this.filters.push(r => r[c] <= v); return this; }
    lt(c: string, v: any) { this.filters.push(r => r[c] < v); return this; }
    is(c: string, v: unknown) { this.filters.push(r => (r[c] ?? null) === v); return this; }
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
      if (fn === 'svc_claim_bot_visit_start') {
        // M625's claim, as the SQL does it (the real one is proven in bot-visit-starts-625.pg.test.ts).
        if (m.visitClaimFails) return { data: null, error: { message: 'claim failed' } };
        if (!/^[0-9]{6,20}$/.test(String(args.p_customer_phone))) return { data: null, error: { message: 'visit_start_invalid' } };
        const rows = (m.tables.bot_visit_starts ||= []);
        const row = rows.find(r => r.business_id === args.p_business_id && r.customer_phone === args.p_customer_phone);
        const now = Date.now();
        if (!row) { rows.push({ business_id: args.p_business_id, customer_phone: args.p_customer_phone, last_session_at: now }); return { data: true, error: null }; }
        const prev = row.last_session_at as number;
        row.last_session_at = now;
        return { data: prev < now - 24 * 3600_000, error: null };
      }
      if (fn === 'mark_booking_no_show') {
        const b = bookings.find(r => r.id === args.p_booking_id);
        if (!b || b.no_show_at) return { data: { marked: false, reason: 'already' }, error: null };
        b.no_show_at = 'now'; b.status = 'no_show';
        return { data: { marked: true, slot_released: true }, error: null };
      }
      if (fn === 'cancel_order_immediate') {
        const o = (m.tables.orders || []).find(r => r.id === args.p_order_id);
        if (!o || o.status !== 'pending') return { data: { cancelled: false, reason: o ? o.status : 'not_found' }, error: null };
        o.status = 'cancelled';
        return { data: { cancelled: true }, error: null };
      }
      if (fn === 'cancel_pending_booking_for_navigation') {
        const b = bookings.find(r => r.id === args.p_booking_id);
        if (!b || b.status !== 'pending') return { data: { cancelled: false, reason: 'not_pending' }, error: null };
        b.status = 'cancelled';
        return { data: { cancelled: true }, error: null };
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
    resolveByBusinessId = async (businessId: string) => {
      if (m.throwResolveFor === businessId) throw new Error('Channel business lookup unavailable.');
      return {
      channel: { id: 'ch-1', channel_type: 'dedicated', business_id: businessId },
      sender: { sendText: async (a: { to: string; text: string }) => { m.sends.push(a); m.sentVia.push(businessId); return { success: true }; } },
      };
    };
  },
}));
vi.mock('@/lib/channels/send-or-email', () => ({ sendOrEmail: async () => ({}), findCustomerEmail: async () => null }));
vi.mock('@/lib/payments/proactive-localization', () => ({ resolveProactiveLocalization: async () => ({ language: 'en' }) }));
vi.mock('@/lib/waitlist/auto-notify', () => ({ notifyWaitlistOnSlotOpen: async () => {} }));
vi.mock('@/lib/rider-dispatch/ready', () => ({ dispatchAfterReady: async () => new Set() }));
vi.mock('@/lib/alerts/create-alert', () => ({ createAlert: async () => {} }));
vi.mock('@/lib/posthog/server', () => ({ getServerPostHog: () => null }));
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
import { processPaystackChargeFailed } from '@/lib/payments/webhook-handler';
import { firePaymentFailedAutomation, markFirstFailed } from '../payment-failed-automation';
import { proactiveRuleSender } from '../proactive-sender';
import { fireVisitAutomation } from '../visit-automation';
import { fireCustomerBookingCancelled, firePersonCancelAutomation } from '../booking-cancel-automation';
import { shopUsesVisitAutomation } from '../visit-automation';
import { safeFlowCleanup, type FlowCleanupReport } from '@/lib/bot/handlers/escape-hatches';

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
  m.visitClaimFails = false;
  m.sends.length = 0;
  m.sentVia.length = 0;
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
    bot_visit_starts: [],
    messaging_opt_outs: [],
    // The customer wrote to the shop's own number an hour ago: the 24-hour window is open.
    whatsapp_inbound_receipts: [{ channel_id: 'ch-1', sender_phone: '2348011112222', provider_timestamp: new Date(Date.now() - 3600_000).toISOString() },
      { channel_id: 'ch-1', sender_phone: '2348033334444', provider_timestamp: new Date(Date.now() - 3600_000).toISOString() }],
    payments: [
      { id: 'pay-or', business_id: BIZ, order_id: 'or-1', booking_id: null, amount: 5000, status: 'pending', gateway_reference: 'ref-or' },
      { id: 'pay-bk', business_id: BIZ, order_id: null, booking_id: 'bk-1', amount: 8000, status: 'pending', gateway_reference: 'ref-bk' },
      { id: 'pay-inv', business_id: BIZ, order_id: null, booking_id: null, invoice_id: 'inv-1', amount: 100, status: 'pending', gateway_reference: 'ref-inv' },
    ],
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

    expect(ruleSends('We missed you Tola')).toEqual([{ to: '2348011112222', text: 'We missed you Tola', messageCategory: 'service' }]);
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
    expect(ruleSends('Sorry to see you go Tola')).toEqual([{ to: '2348011112222', text: 'Sorry to see you go Tola', messageCategory: 'service' }]);
    expect(botSends.filter(s => s.text === 'Sorry to see you go Tola')).toHaveLength(0);
    expect(enrollments('after_cancellation')).toHaveLength(1);
  });
});

describe('My Bookings cancel from another shop\'s chat (review P1: wrong-shop sender)', () => {
  it('a session on shop A cancelling a shop B booking sends B\'s rule on B\'s channel, never A\'s', async () => {
    m.tables.businesses.push({ id: 'biz-B', name: 'Bisi Salon', owner_id: 'owner-2' });
    m.tables.bookings.push({
      ...m.tables.bookings[0], id: 'bk-B', business_id: 'biz-B', reference_code: 'BKB',
      businesses: { name: 'Bisi Salon', country_code: 'NG', owner_id: 'owner-2', metadata: {} },
    });
    m.tables.bot_rules.push({ ...rule('booking_cancelled', 'Shop B: sorry to see you go'), business_id: 'biz-B' });
    m.tables.bot_rules.push(rule('booking_cancelled', 'Shop A text'));
    const session = { id: 'sess-A', user_id: 'cust-user', business_id: BIZ, session_data: { selected_booking_id: 'bk-B' } } as any;
    const botSends: Array<{ to: string; text: string }> = [];
    const shopASender = { sendText: async (a: { to: string; text: string }) => { botSends.push(a); return { success: true }; } } as any;

    await handleModifyBooking(db as any, shopASender, async () => {}, {} as any, session, '2348011112222', 'cancel_booking');

    expect(m.tables.bookings.find(b => b.id === 'bk-B')?.status).toBe('cancelled');
    expect(ruleSends('Shop B: sorry to see you go')).toHaveLength(1);
    expect(m.sentVia[m.sends.findIndex(x => x.text === 'Shop B: sorry to see you go')]).toBe('biz-B');
    expect(botSends.map(x => x.text)).not.toContain('Shop B: sorry to see you go');
    expect(ruleSends('Shop A text')).toHaveLength(0);
  });
});

describe('booking cancelled by the customer at the payment step (scheduling flow)', () => {
  it('fires Booking Cancelled + After Cancellation only when the guarded update cancelled it', async () => {
    m.tables.bot_rules.push(rule('booking_cancelled', 'Cancelled {{reference_code}} ({{service_name}})'));
    m.tables.bot_sequences.push(sequence('after_cancellation'));
    const sends: Array<{ to: string; text: string }> = [];
    const send = async (to: string, text: string) => { sends.push({ to, text }); };
    await fireCustomerBookingCancelled(db as any, BIZ, 'Ada Shop', 'bk-1', true, send);
    await fireCustomerBookingCancelled(db as any, BIZ, 'Ada Shop', 'bk-1', false, send);
    await fireCustomerBookingCancelled(db as any, 'biz-other', 'X', 'bk-1', true, send);
    expect(sends).toEqual([{ to: '2348011112222', text: 'Cancelled BK1 (Haircut)' }]);
    expect(enrollments('after_cancellation')).toHaveLength(1);
  });

  it('the payment-step Cancel Booking passes the guarded update\'s result', () => {
    const src = readFileSync(join(process.cwd(), 'lib/bot/flows/scheduling.flow.ts'), 'utf8');
    expect(src).toContain("bookingCancelledNow = (cancelResult?.length ?? 0) > 0;");
    expect(src).toMatch(/if \(bookingCancelledNow && ctx\.business\?\.id\) \{[\s\S]{0,200}fireCustomerBookingCancelled\(/);
    expect(src.match(/fireCustomerBookingCancelled\(/g)).toHaveLength(1);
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

  it('bulk: past the time limit the rest is logged as not reached, never dropped silently; the route runs it via after()', async () => {
    m.tables.bot_rules.push(rule('order_cancelled', 'Order {{reference_code}} cancelled'));
    const { fireOrderStatusAutomation } = await import('../order-status-automation');
    const { logger } = await import('@/lib/logger');
    const spy = vi.spyOn(logger, 'error');
    await fireOrderStatusAutomation(db as any, BIZ, 'Ada Shop', 'cancelled',
      [{ id: 'or-1', reference_code: 'OR1', delivery_phone: CUSTOMER }, { id: 'or-2', reference_code: 'OR2', delivery_phone: '+2348033334444' }],
      Date.now() - 1);
    expect(m.sends).toHaveLength(0);
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('orders not reached'), expect.objectContaining({ notReached: ['or-1', 'or-2'] }));
    spy.mockRestore();
    const src = readFileSync(join(process.cwd(), 'app/api/orders/bulk-update-status/route.ts'), 'utf8');
    expect(src).toMatch(/startedAt \+ AUTOMATION_BUDGET_MS\);\s*try \{ after\(work\); \} catch \{ await work;/);
  });

  it('bulk: every customer\'s status text goes out before any rule message', async () => {
    m.tables.bot_rules.push(rule('order_cancelled', 'Rule for {{reference_code}}'));
    await orderBulkStatus(req('POST', { orderIds: ['or-1', 'or-2'], businessId: BIZ, status: 'cancelled' }));
    const texts = m.sends.map(x => x.text);
    const lastStatus = Math.max(...texts.map((t, i) => (t.includes('has been cancelled') ? i : -1)));
    const firstRule = texts.findIndex(t => t.startsWith('Rule for'));
    expect(lastStatus).toBeGreaterThanOrEqual(1);
    expect(firstRule).toBeGreaterThan(lastStatus);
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
    const helper = readFileSync(join(process.cwd(), 'lib/bot/flows/shared/order-cancellation.ts'), 'utf8');
    expect(src.match(/explicitOrderCancellation\(ctx, 'customer_cancel'/g)).toHaveLength(2);
    expect(src.match(/explicitSavedCardCancellation\(ctx\)/g)).toHaveLength(2);
    expect(helper.match(/explicitOrderCancellation\(ctx, 'saved_card_cancelled'/g)).toHaveLength(1);
    expect(helper.match(/fireCustomerOrderCancelled\(ctx\.supabase/g)).toHaveLength(1);
    expect(helper).toMatch(/if \(outcome\.cancelled === true\) \{[\s\S]*?fireCustomerOrderCancelled/);
  });

  it('automatic expiry and clean-up crons never fire order automation', () => {
    for (const f of ['app/api/cron/expire-transfers/route.ts', 'app/api/cron/cleanup/route.ts']) {
      const src = readFileSync(join(process.cwd(), f), 'utf8');
      expect(src, f).not.toMatch(/fireCustomerOrderCancelled|fireOrderStatusAutomation|fireAutomationEvent|firePersonCancelAutomation|order_cancelled/);
    }
  });

  it('a typed "cancel" fires for what the clean-up really cancelled, once; menu/restart/exit do not fire', async () => {
    m.tables.orders[0].status = 'pending';
    m.tables.bookings[0].status = 'pending';
    m.tables.bot_rules.push(rule('order_cancelled', 'Order {{reference_code}} cancelled'), rule('booking_cancelled', 'Booking {{reference_code}} cancelled'));
    m.tables.bot_sequences.push(sequence('after_cancellation'));
    const sends: Array<{ to: string; text: string }> = [];
    const send = async (to: string, text: string) => { sends.push({ to, text }); };
    const sessionData = { order_id: 'or-1', booking_id: 'bk-1' };

    const first: FlowCleanupReport = {};
    expect(await safeFlowCleanup(db as any, sessionData, 'cust-user', first)).toBe(true);
    expect(first).toEqual({ cancelledOrderId: 'or-1', cancelledBookingId: 'bk-1' });
    await firePersonCancelAutomation(db as any, BIZ, 'Ada Shop', first, send);
    // A second "cancel": nothing left to cancel, so nothing is reported and nothing fires.
    const second: FlowCleanupReport = {};
    await safeFlowCleanup(db as any, sessionData, 'cust-user', second);
    expect(second).toEqual({});
    await firePersonCancelAutomation(db as any, BIZ, 'Ada Shop', second, send);

    expect(sends.map(x => x.text).sort()).toEqual(['Booking BK1 cancelled', 'Order OR1 cancelled']);
    // One active enrolment per customer and sequence (same customer for both).
    expect(enrollments('after_cancellation')).toHaveLength(1);

    const esc = readFileSync(join(process.cwd(), 'lib/bot/handlers/escape-hatches.ts'), 'utf8');
    expect(esc.match(/firePersonCancelAutomation\(/g)).toHaveLength(1);
    expect(esc.match(/safeFlowCleanup\(supabase, session\.session_data \|\| \{\}, session\.user_id, cancelReport\)/g)).toHaveLength(1);
    expect(esc).toMatch(/if \(isCancel && session\.business_id\) \{[\s\S]{0,600}cancelReport\)/);
    const exec = readFileSync(join(process.cwd(), 'lib/bot/flows/executor.ts'), 'utf8');
    expect(exec).toMatch(/recognizeNavigationCommand\(input\) === 'cancel'\) \{[\s\S]{0,200}firePersonCancelAutomation\(/);
    expect(exec.match(/firePersonCancelAutomation\(/g)).toHaveLength(1);
    // Review B P2-5: the rule messages go through the execution's scoped sender (message counting), not this.sender.
    expect(exec).toMatch(/firePersonCancelAutomation\([\s\S]{0,250}async \(to, txt\) => \{ await this\.sendText\(to, txt, scopedSender\); \}\);/);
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

describe('rule messages sent outside a live chat respect STOP and the 24-hour window', () => {
  it('a customer who sent STOP to this shop gets no rule message', async () => {
    m.tables.messaging_opt_outs.push({ phone: '2348011112222', channel: 'whatsapp', business_id: BIZ, resubscribed_at: null });
    m.tables.bot_rules.push(rule('booking_no_show', 'We missed you'));
    await bookingStatus(req('PATCH', { action: 'no_show', notify_customer: false }), { params: Promise.resolve({ id: 'bk-1' }) });
    expect(ruleSends('We missed you')).toHaveLength(0);
  });

  it('a STOP to another shop, or a resubscribe, does not block', async () => {
    m.tables.messaging_opt_outs.push({ phone: '2348011112222', channel: 'whatsapp', business_id: 'biz-other', resubscribed_at: null },
      { phone: '+2348011112222', channel: 'all', business_id: null, resubscribed_at: '2026-12-01T00:00:00Z' });
    await proactiveRuleSender(db as any, BIZ)('2348011112222', 'hello');
    expect(ruleSends('hello')).toHaveLength(1);
  });

  it('no message when the 24-hour window is closed', async () => {
    m.tables.whatsapp_inbound_receipts = [{ channel_id: 'ch-1', sender_phone: '2348011112222', provider_timestamp: new Date(Date.now() - 30 * 3600_000).toISOString() }];
    m.tables.bot_rules.push(rule('order_delivered', 'Enjoy'));
    await orderStatus(req('POST', { orderId: 'or-1', businessId: BIZ, status: 'delivered' }));
    expect(ruleSends('Enjoy')).toHaveLength(0);
    await expect(proactiveRuleSender(db as any, BIZ)('2348011112222', 'x')).rejects.toThrow('outside_service_window');
  });
});

describe('#1396 AT19: proactive Rules messages go out as a free service reply (Owner)', () => {
  it('order status route (order-status-automation): category service', async () => {
    m.tables.bot_rules.push(rule('order_delivered', 'Enjoy your order'));
    await orderStatus(req('POST', { orderId: 'or-1', businessId: BIZ, status: 'delivered' }));
    expect(ruleSends('Enjoy your order')).toEqual([{ to: '2348011112222', text: 'Enjoy your order', messageCategory: 'service' }]);
  });

  it('the sender process-success uses (proactiveRuleSender): category service', async () => {
    await proactiveRuleSender(db as any, BIZ)('2348011112222', 'Paid, thanks');
    expect(ruleSends('Paid, thanks')).toEqual([{ to: '2348011112222', text: 'Paid, thanks', messageCategory: 'service' }]);
  });

  it('a channel read error under strictReads refuses the send as no_channel', async () => {
    // The mocked resolver throws for this business, as resolveByBusinessId(…, strictReads=true) does on a read error.
    const failing = proactiveRuleSender(db as any, 'biz-throws', { strictReads: true });
    m.throwResolveFor = 'biz-throws';
    await expect(failing('2348011112222', 'x')).rejects.toThrow('no_channel');
    m.throwResolveFor = null;
    expect(ruleSends('x')).toHaveLength(0);
  });
});

describe('Payment Failed (Owner Q2)', () => {
  beforeEach(() => {
    // Awaiting payment: Payment Failed only fires while the order or booking is still pending.
    m.tables.orders.find(o => o.id === 'or-1')!.status = 'pending';
    m.tables.bookings.find(b => b.id === 'bk-1')!.status = 'pending';
  });

  it('a stale attempt never fires: the order is no longer pending, or it already has a success payment (review B P1-3)', async () => {
    m.tables.bot_rules.push(rule('payment_failed', 'Payment for {{reference_code}} failed'));
    m.tables.orders.find(o => o.id === 'or-1')!.status = 'confirmed';
    await firePaymentFailedAutomation(db as any, 'pay-or', 'expired');
    m.tables.orders.find(o => o.id === 'or-1')!.status = 'pending';
    m.tables.payments.push({ id: 'pay-or-new', business_id: BIZ, order_id: 'or-1', booking_id: null, amount: 5000, status: 'success' });
    await firePaymentFailedAutomation(db as any, 'pay-or', 'expired');
    m.tables.bookings.find(b => b.id === 'bk-1')!.status = 'confirmed';
    await firePaymentFailedAutomation(db as any, 'pay-bk', 'expired');
    expect(m.sends).toHaveLength(0);
    // Still pending and no success: it fires.
    m.tables.payments = m.tables.payments.filter(p => p.id !== 'pay-or-new');
    await firePaymentFailedAutomation(db as any, 'pay-or', 'expired');
    expect(ruleSends('Payment for OR1 failed')).toHaveLength(1);
  });

  it('a read error on the success check fires nothing (fails closed)', async () => {
    m.tables.bot_rules.push(rule('payment_failed', 'x'));
    const failingChain = (): any => new Proxy({}, { get: (_t, p) => (p === 'then'
      ? (res: (v: unknown) => unknown) => Promise.resolve({ data: null, error: { message: 'x' } }).then(res)
      : () => failingChain()) });
    let paymentReads = 0;
    const failing = { ...db, from: (t: string) => (t === 'payments' && ++paymentReads === 2 ? failingChain() : db.from(t)) };
    await firePaymentFailedAutomation(failing as any, 'pay-or', 'expired');
    expect(m.sends).toHaveLength(0);
  });

  it('Paystack charge.failed (platform webhook path) fires once, on the first move into failed', async () => {
    m.tables.bot_rules.push(rule('payment_failed', 'Payment for {{reference_code}} failed'));
    await processPaystackChargeFailed({ gateway_response: 'Declined' }, 'ref-or', db as any);
    // A replay finds the payment already failed and fires nothing.
    await processPaystackChargeFailed({ gateway_response: 'Declined' }, 'ref-or', db as any);
    expect(ruleSends('Payment for OR1 failed')).toEqual([{ to: '2348011112222', text: 'Payment for OR1 failed', messageCategory: 'service' }]);
    expect(m.tables.payments.find(p => p.id === 'pay-or')).toMatchObject({ status: 'failed', gateway_status: 'Declined' });
  });

  it('Paystack charge.failed (merchant-connected BYO scope path) fires once for a booking payment', async () => {
    m.tables.bot_rules.push(rule('payment_failed', 'Booking {{reference_code}} payment {{failure_reason}}'));
    const scope = { paymentId: 'pay-bk', businessId: BIZ } as any;
    await processPaystackChargeFailed({ gateway_response: 'Insufficient funds' }, 'ref-bk', db as any, scope);
    await processPaystackChargeFailed({ gateway_response: 'Insufficient funds' }, 'ref-bk', db as any, scope);
    expect(ruleSends('Booking BK1 payment Insufficient funds')).toHaveLength(1);
  });

  it('a payment that is not a customer order or booking (e.g. an invoice) fires nothing', async () => {
    m.tables.bot_rules.push(rule('payment_failed', 'x'));
    await processPaystackChargeFailed({ gateway_response: 'Declined' }, 'ref-inv', db as any);
    expect(m.sends).toHaveLength(0);
  });

  it('the guarded twin reports only rows entering failed for the first time, and errors give none', async () => {
    const twin = () => markFirstFailed(() => (db as any).from('payments').update({ status: 'failed', gateway_status: 'denied' })
      .eq('id', 'pay-or').neq('status', 'failed').select('id'));
    expect(await twin()).toEqual(['pay-or']);
    expect(await twin()).toEqual([]);
    expect(await markFirstFailed(async () => ({ data: null, error: { message: 'boom' } }))).toEqual([]);
    expect(await markFirstFailed(() => { throw new Error('boom'); })).toEqual([]);
  });

  it('firePaymentFailedAutomation never throws', async () => {
    const broken = { from: () => { throw new Error('db down'); } };
    await expect(firePaymentFailedAutomation(broken as any, 'pay-or', 'x')).resolves.toBeUndefined();
  });

  it('Stripe expired, PayPal denied and Square FAILED use the guarded twin; amount mismatch and subscription invoices do not fire', () => {
    const stripe = readFileSync(join(process.cwd(), 'app/api/payments/stripe-webhook/route.ts'), 'utf8');
    const paypal = readFileSync(join(process.cwd(), 'app/api/payments/paypal-webhook/route.ts'), 'utf8');
    const square = readFileSync(join(process.cwd(), 'app/api/payments/square-webhook/route.ts'), 'utf8');
    expect(stripe.match(/firePaymentFailedOnce\(/g)).toHaveLength(2);
    expect(stripe).toContain("if (released && expiredPayment.status === 'pending') await firePaymentFailedOnce(supabase, [expiredPayment.id], 'expired');");
    expect(paypal.match(/firePaymentFailedOnce\(/g)).toHaveLength(1);
    // Review B P2-2: the PayPal twin never moves a paid or refunded row.
    expect(paypal).toMatch(/\.neq\('status', 'failed'\)\s*\.neq\('status', 'success'\)\s*\.neq\('status', 'refunded'\)\s*\.select\('id'\)\)/);
    expect(square).toMatch(/\.neq\('status', 'failed'\)\s*\.neq\('status', 'success'\)\s*\.neq\('status', 'refunded'\)\s*\.select\('id'\)\)/);
    expect(square.match(/firePaymentFailedOnce\(/g)).toHaveLength(1);
    for (const src of [stripe, paypal, square]) {
      expect(src).toMatch(/markFirstFailed\(\(\) => supabase[\s\S]{0,200}\.neq\('status', 'failed'\)[\s\S]{0,140}\.select\('id'\)\)/);
      const mismatch = src.indexOf('amount_mismatch');
      if (mismatch >= 0) expect(src.slice(mismatch, mismatch + 300)).not.toContain('firePaymentFailed');
    }
    const invoiceFailed = stripe.indexOf("'invoice.payment_failed'");
    if (invoiceFailed >= 0) expect(stripe.slice(invoiceFailed, invoiceFailed + 3000)).not.toContain('firePaymentFailedOnce');
  });
});

describe('Payment Received (real sender, once per order)', () => {
  it('process-success sends rule messages only from the run that first applied the spend', () => {
    const src = readFileSync(join(process.cwd(), 'lib/payments/process-success.ts'), 'utf8');
    expect(src).toContain("spendFresh = spendResult?.applied === true && spendResult?.already_applied === false;");
    expect(src).toContain('const sendMessage = spendFresh ? proactiveRuleSender(supabase, orderForAutomation.business_id) : noopSend;');
    expect(src).toMatch(/'payment_received', \{[\s\S]{0,300}\}, sendMessage\);/);
  });
});

describe('Customer First Visit / Return Visit / After Signup (Owner Q1)', () => {
  const visitSends: Array<{ to: string; text: string }> = [];
  const send = async (to: string, text: string) => { visitSends.push({ to, text }); };
  beforeEach(() => {
    visitSends.length = 0;
    m.tables.bot_rules.push(rule('customer_first_visit', 'Welcome {{business_name}}'), rule('customer_return_visit', 'Welcome back'));
    m.tables.bot_sequences.push(sequence('after_signup'));
  });

  it('a customer with no past orders or bookings: First Visit + After Signup, not Return Visit', async () => {
    await fireVisitAutomation({ supabase: db as any, businessId: BIZ, businessName: 'Ada Shop', customerPhone: '2348055556666', sendMessage: send });
    expect(visitSends).toEqual([{ to: '2348055556666', text: 'Welcome Ada Shop' }]);
    expect(enrollments('after_signup')).toHaveLength(1);
  });

  it('a customer with a past order or booking: Return Visit only', async () => {
    await fireVisitAutomation({ supabase: db as any, businessId: BIZ, businessName: 'Ada Shop', customerPhone: '2348011112222', sendMessage: send });
    expect(visitSends).toEqual([{ to: '2348011112222', text: 'Welcome back' }]);
    expect(enrollments('after_signup')).toHaveLength(0);
  });

  it('a cancelled order alone does not make a returning customer', async () => {
    m.tables.bookings = [];
    m.tables.orders = [{ id: 'or-9', business_id: BIZ, delivery_phone: '+2348077778888', status: 'cancelled' }];
    await fireVisitAutomation({ supabase: db as any, businessId: BIZ, businessName: 'Ada Shop', customerPhone: '2348077778888', sendMessage: send });
    expect(visitSends.map(s => s.text)).toEqual(['Welcome Ada Shop']);
  });

  it('a history read error fires nothing (never a false First Visit)', async () => {
    const failingChain = (): any => new Proxy({}, { get: (_t, p) => (p === 'then'
      ? (res: (v: unknown) => unknown) => Promise.resolve({ data: null, error: { message: 'x' } }).then(res)
      : () => failingChain()) });
    const failing = { ...db, from: (t: string) => (t === 'orders' ? failingChain() : db.from(t)) };
    await fireVisitAutomation({ supabase: failing as any, businessId: BIZ, businessName: 'Ada Shop', customerPhone: '2348055556666', sendMessage: send });
    expect(visitSends).toHaveLength(0);
    expect(enrollments('after_signup')).toHaveLength(0);
  });

  // The bot keeps one bot_sessions row per number and shop and deletes it before each new one
  // (idx_bot_sessions_phone_business, M004), so the record of a conversation start is
  // bot_visit_starts (M625). The real restart path on PostgreSQL: bot-visit-starts-625.pg.test.ts.
  const fire = () => fireVisitAutomation({ supabase: db as any, businessId: BIZ, businessName: 'Ada Shop', customerPhone: '2348055556666', sendMessage: send });
  const lastStart = (ago: number, biz = BIZ) => m.tables.bot_visit_starts.push({ business_id: biz, customer_phone: '2348055556666', last_session_at: Date.now() - ago });

  it('a re-greet within 24 hours of the last conversation start fires nothing; another shop\'s start or one over 24 hours old does not count', async () => {
    lastStart(60 * 60_000);
    await fire();
    expect(visitSends).toHaveLength(0);
    m.tables.bot_visit_starts = [];
    lastStart(60 * 60_000, 'biz-other');
    lastStart(48 * 3600_000);
    await fire();
    expect(visitSends.map(x => x.text)).toEqual(['Welcome Ada Shop']);
  });

  it('the claim is made with the digits of the number, so +234… and 234… are one customer', async () => {
    await fireVisitAutomation({ supabase: db as any, businessId: BIZ, businessName: 'Ada Shop', customerPhone: '+2348055556666', sendMessage: send });
    await fire();
    expect(visitSends.map(x => x.text)).toEqual(['Welcome Ada Shop']);
    expect(m.tables.bot_visit_starts).toEqual([expect.objectContaining({ business_id: BIZ, customer_phone: '2348055556666' })]);
  });

  it('a claim error fires nothing (fails closed)', async () => {
    m.visitClaimFails = true;
    await fire();
    expect(visitSends).toHaveLength(0);
    expect(enrollments('after_signup')).toHaveLength(0);
  });

  it('repeated "hi", restarts and re-greets fire once: each new session claims, only the first is a start (review A/B P1)', async () => {
    await fire(); // "Hi"
    await fire(); // "hi" again: restart, old row deleted, new row
    await fire(); // "start over"
    await fire(); // cancel, then the bot's re-greet
    expect(visitSends.map(x => x.text)).toEqual(['Welcome Ada Shop']);
    expect(enrollments('after_signup')).toHaveLength(1);
  });

  it('After Signup fires only the first time ever: a later first-visit conversation sends First Visit but enrolls nothing', async () => {
    m.tables.bot_sequence_enrollments.push({ id: 'old-enr', sequence_id: 'seq-after_signup', business_id: BIZ, customer_phone: '2348055556666', status: 'completed' });
    await fireVisitAutomation({ supabase: db as any, businessId: BIZ, businessName: 'Ada Shop', customerPhone: '2348055556666', sendMessage: send });
    expect(visitSends.map(x => x.text)).toEqual(['Welcome Ada Shop']);
    expect(enrollments('after_signup')).toHaveLength(1); // only the old one
  });

  it('an enrollment read error skips After Signup (fails closed) but still sends First Visit', async () => {
    const failingChain = (): any => new Proxy({}, { get: (_t, p) => (p === 'then'
      ? (res: (v: unknown) => unknown) => Promise.resolve({ data: null, error: { message: 'x' } }).then(res)
      : () => failingChain()) });
    const failing = { ...db, from: (t: string) => (t === 'bot_sequence_enrollments' ? failingChain() : db.from(t)) };
    await fireVisitAutomation({ supabase: failing as any, businessId: BIZ, businessName: 'Ada Shop', customerPhone: '2348055556666', sendMessage: send });
    expect(visitSends.map(x => x.text)).toEqual(['Welcome Ada Shop']);
    expect(enrollments('after_signup')).toHaveLength(0);
  });

  it('only a shop with an active visit rule or After Signup sequence pays for the history read', () => {
    expect(shopUsesVisitAutomation({ bot_rules: [], bot_sequences: [] })).toBe(false);
    expect(shopUsesVisitAutomation({ bot_rules: [{ trigger_event: 'customer_first_visit', is_active: false }], bot_sequences: [{ trigger_event: 'after_order', is_active: true }] })).toBe(false);
    expect(shopUsesVisitAutomation({ bot_rules: [{ trigger_event: 'customer_return_visit', is_active: true }] })).toBe(true);
    expect(shopUsesVisitAutomation({ bot_sequences: [{ trigger_event: 'after_signup', is_active: true }] })).toBe(true);
    expect(shopUsesVisitAutomation(null)).toBe(false);
  });

  it('the bot fires it only for an ordinary new session or a CAS-claimed deferred Verify first contact, both kept alive with after()', () => {
    const src = readFileSync(join(process.cwd(), 'lib/bot/bot.service.ts'), 'utf8');
    expect(src.match(/fireVisitAutomation\(/g)).toHaveLength(2);
    expect(src).toContain('${VISIT_AUTOMATION_EMBED}`)');
    expect(src).toMatch(/if \(businessId && newSession && !friendlyIdle && usesVisitAutomation\) \{[\s\S]{0,300}fireVisitAutomation\(\{[\s\S]{0,300}customerPhone: from,[\s\S]{0,200}after\(visit\)/);
    // Q25 A: a Verify-created session defers the first visit until the
    // first ordinary interaction wins the marker CAS; Talk must not fire it.
    const start = src.indexOf('private async releaseVerifyFirstContact(');
    const end = src.indexOf('private async tappedMessageIsFrom(', start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const deferred = src.slice(start, end);
    expect(deferred.match(/fireVisitAutomation\(/g)).toHaveLength(1);
    const orderedGuards = [
      'const deferred = session.session_data._verify_created_by_check === true;',
      'if (!await stillBound()) return false;',
      'delete data._verify_created_by_check;',
      "this.supabase.rpc('update_session_cas'",
      'p_expected_version: session.version',
      'if (response.error || !response.data?.success) return false;',
      'session.version = response.data.version;',
      'if (!await stillBound()) return false;',
      'if (!deferred || !session.business_id) return true;',
      "if (action.kind === 'talk') return true;",
      'if (shopUsesVisitAutomation(shop.data',
      'fireVisitAutomation({',
      'after(visit)',
    ];
    let previous = -1;
    for (const guard of orderedGuards) {
      const position = deferred.indexOf(guard, previous + 1);
      expect(position, `deferred visit guard: ${guard}`).toBeGreaterThan(previous);
      previous = position;
    }
    expect(deferred).toMatch(/fireVisitAutomation\(\{[\s\S]{0,300}customerPhone: from,[\s\S]{0,250}after\(visit\)/);
    const visit = readFileSync(join(process.cwd(), 'lib/bot/automation/visit-automation.ts'), 'utf8');
    expect(visit).toContain("supabase.rpc('svc_claim_bot_visit_start'");
    expect(visit).not.toMatch(/from\('bot_sessions'\)/);
  });
});
