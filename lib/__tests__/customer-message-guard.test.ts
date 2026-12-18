/**
 * #536 customer message guards: the TypeScript side.
 *
 * - The real guard functions run against a small in-memory database that
 *   answers the reads they make and replays the RPC results the M536 SQL
 *   returns (the SQL itself is proven in customer-message-guards-536.pg.test.ts).
 * - The real MetaCloudSender runs with the attempt, guard and financial modules
 *   mocked at their boundaries, to prove a refused reply creates no attempt,
 *   no financial authorization and no Meta call, and is never retried.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  createAttempt: vi.fn(),
  authorize: vi.fn(),
  markSending: vi.fn(),
  settings: {} as Record<string, unknown>,
}));

vi.mock('@/lib/logger', () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/circuit-breaker', () => ({
  isCircuitOpen: () => false, recordSuccess: vi.fn(), recordFailure: vi.fn(),
  CircuitBreakerOpenError: class extends Error {},
}));
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({ rpc: (...a: unknown[]) => h.authorize(...a) }),
}));
vi.mock('@/lib/channels/send-guard', () => ({
  assertMessagingAllowed: vi.fn().mockResolvedValue(undefined),
  MessagingSuspendedError: class extends Error {},
}));
vi.mock('@/lib/channels/phone-country', () => ({ resolveRecipientCountry: () => 'NG' }));
vi.mock('@/lib/channels/attempt-recording', () => ({
  createAttempt: (...a: unknown[]) => h.createAttempt(...a),
  updateAttemptContext: vi.fn().mockResolvedValue(undefined),
  markSending: (...a: unknown[]) => h.markSending(...a),
  markAccepted: vi.fn().mockResolvedValue(undefined),
  markFailed: vi.fn().mockResolvedValue(undefined),
  markAmbiguous: vi.fn().mockResolvedValue(undefined),
  isAmbiguousTransportError: () => false,
  GateBlockError: class extends Error {},
  AmbiguousSendError: class extends Error {},
  WamidPersistenceError: class extends Error {},
}));
vi.mock('@/lib/platformSettings', () => ({
  loadPlatformSettings: async () => ({
    customer_daily_reply_limit: 50,
    customer_daily_reply_limit_max: 500,
    customer_repeat_message_limit: 3,
    abuse_cooldown_soft_minutes: 5,
    ...h.settings,
  }),
  getPlatformSettingsSync: () => ({
    customer_daily_reply_limit: 50,
    customer_daily_reply_limit_max: 500,
    customer_repeat_message_limit: 3,
    abuse_cooldown_soft_minutes: 5,
    ...h.settings,
  }),
}));

import {
  createCustomerReplyGuard, CustomerDailyLimitError, isCustomerDailyLimitError, recordCustomerInbound,
  sendCustomerDailyLimitNotice, CUSTOMER_DAILY_LIMIT_MESSAGE, installCustomerReplyGuard,
  recordInvalidInput, resolveCustomerDailyReplyLimit, PAYMENT_STEP_IDS, INVALID_INPUT_PAUSE_THRESHOLD,
} from '@/lib/messaging/customer-message-guard';
import { isFinancialDenial, RefusedSendError } from '@/lib/bot/financial-denial';
import { MetaCloudSender } from '@/lib/channels/message-sender';
import { checkoutProgress, withCheckoutReply } from '@/lib/messaging/checkout-reply-progress';
import type { FlowContext } from '@/lib/bot/flows/types';

const BIZ = 'b0000000-0000-4000-a000-000000000536';
const CUSTOMER = '2348031234567';

type RpcResult = { data: unknown; error: unknown };

/** In-memory database for the reads the guard makes and scripted RPC answers. */
function fakeDb(opts: {
  metadata?: Record<string, unknown> | null;
  step?: string | null;
  sessionData?: Record<string, unknown>;
  rpc?: (name: string, args: Record<string, unknown>) => RpcResult;
  sessionError?: boolean;
  sessionId?: string;
}) {
  const rpcCalls: Array<[string, Record<string, unknown>]> = [];
  const db = {
    from: vi.fn((table: string) => {
      const chain: Record<string, unknown> = {};
      for (const m of ['select', 'eq', 'limit']) chain[m] = vi.fn(() => chain);
      chain.maybeSingle = vi.fn(async () => {
        if (table === 'businesses') return { data: { metadata: opts.metadata ?? {} }, error: null };
        if (table === 'bot_sessions') {
          if (opts.sessionError) return { data: null, error: { message: 'boom' } };
          return { data: opts.step ? { id: opts.sessionId, current_step: opts.step, session_data: opts.sessionData ?? {} } : null, error: null };
        }
        throw new Error(`unexpected table ${table}`);
      });
      return chain;
    }),
    rpc: vi.fn(async (name: string, args: Record<string, unknown>) => {
      rpcCalls.push([name, args]);
      return opts.rpc ? opts.rpc(name, args) : { data: null, error: null };
    }),
  };
  return { db: db as never, rpcCalls };
}

/** Replays M536: record_customer_daily_reply counts; claim_customer_daily_limit_notice is true once. */
function dailyCounter() {
  const counts = new Map<string, number>();
  const told = new Set<string>();
  return (name: string, args: Record<string, unknown>): RpcResult => {
    const key = `${args.p_business_id}:${args.p_phone}`;
    if (name === 'claim_customer_daily_limit_notice') {
      const first = counts.has(key) && !told.has(key);
      told.add(key);
      return { data: first, error: null };
    }
    if (name !== 'record_customer_daily_reply') return { data: null, error: null };
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    return { data: { reply_count: n, over_limit: n > (args.p_limit as number) }, error: null };
  };
}

beforeEach(() => {
  h.settings = {};
  h.createAttempt.mockReset().mockResolvedValue('attempt-1');
  h.authorize.mockReset().mockImplementation(async (name) => ({ data: name==='svc_genuine_dispatch_653' || name==='svc_genuine_cancel_dispatch_653' ? true : { enforcement_required: false }, error: null }));
  h.markSending.mockReset().mockResolvedValue(undefined);
});

describe('resolveCustomerDailyReplyLimit', () => {
  const settings = { customer_daily_reply_limit: 50, customer_daily_reply_limit_max: 500 };
  it('uses the platform default when the business has none', () => {
    expect(resolveCustomerDailyReplyLimit(settings, {})).toBe(50);
    expect(resolveCustomerDailyReplyLimit(settings, null)).toBe(50);
    expect(resolveCustomerDailyReplyLimit(settings, { customer_daily_reply_limit: '200' })).toBe(50);
    expect(resolveCustomerDailyReplyLimit(settings, { customer_daily_reply_limit: 12.5 })).toBe(50);
  });
  it('uses the business setting, never below 10 or above the ceiling', () => {
    expect(resolveCustomerDailyReplyLimit(settings, { customer_daily_reply_limit: 120 })).toBe(120);
    expect(resolveCustomerDailyReplyLimit(settings, { customer_daily_reply_limit: 3 })).toBe(10);
    expect(resolveCustomerDailyReplyLimit(settings, { customer_daily_reply_limit: 0 })).toBe(10);
    expect(resolveCustomerDailyReplyLimit(settings, { customer_daily_reply_limit: 100000 })).toBe(500);
  });
  it('clamps the platform default by the ceiling and survives bad admin values', () => {
    expect(resolveCustomerDailyReplyLimit({ customer_daily_reply_limit: 900, customer_daily_reply_limit_max: 500 }, {})).toBe(500);
    expect(resolveCustomerDailyReplyLimit({ customer_daily_reply_limit: -1, customer_daily_reply_limit_max: 0 }, {})).toBe(50);
  });
});

describe('createCustomerReplyGuard', () => {
  it('counts one inbound message once per business, however many replies it sends', async () => {
    const { db, rpcCalls } = fakeDb({ rpc: dailyCounter() });
    const { guard } = createCustomerReplyGuard(db, CUSTOMER);
    await guard(BIZ, CUSTOMER);
    await guard(BIZ, `+${CUSTOMER}`);
    await guard(BIZ, CUSTOMER);
    expect(rpcCalls).toEqual([['record_customer_daily_reply', { p_business_id: BIZ, p_phone: CUSTOMER, p_limit: 50 }]]);
  });

  it('does not limit or count sends to anyone else (owner, staff)', async () => {
    const { db, rpcCalls } = fakeDb({ rpc: dailyCounter() });
    await createCustomerReplyGuard(db, CUSTOMER).guard(BIZ, '2348099999999');
    expect(rpcCalls).toEqual([]);
  });

  it('refuses past the limit with one notice, then refuses quietly', async () => {
    const counter = dailyCounter();
    const { db } = fakeDb({ metadata: { customer_daily_reply_limit: 10 }, rpc: counter });
    for (let i = 0; i < 10; i++) {
      const allowed = createCustomerReplyGuard(db, CUSTOMER);
      await allowed.guard(BIZ, CUSTOMER);
      expect(allowed.takeLimitNotice()).toBe(false);
    }
    const crossing = createCustomerReplyGuard(db, CUSTOMER);
    const first = await crossing.guard(BIZ, CUSTOMER).catch(e => e);
    expect(first).toBeInstanceOf(CustomerDailyLimitError);
    // Every later send in the same message is refused too, with no second count.
    await expect(crossing.guard(BIZ, CUSTOMER)).rejects.toBeInstanceOf(CustomerDailyLimitError);
    expect(crossing.takeLimitNotice()).toBe(true);
    expect(crossing.takeLimitNotice()).toBe(false);
    const after = createCustomerReplyGuard(db, CUSTOMER);
    await expect(after.guard(BIZ, CUSTOMER)).rejects.toBeInstanceOf(CustomerDailyLimitError);
    expect(after.takeLimitNotice()).toBe(false);
  });

  it('never cuts off a customer at a payment step or with a payment under way', async () => {
    for (const step of ['await_payment', 'await_order_payment', 'process_order', 'process_tickets', 'create_reservation']) {
      expect(PAYMENT_STEP_IDS.has(step)).toBe(true);
      const { db } = fakeDb({ step, rpc: () => ({ data: { reply_count: 99, over_limit: true }, error: null }) });
      await expect(createCustomerReplyGuard(db, CUSTOMER).guard(BIZ, CUSTOMER)).resolves.toBeUndefined();
    }
    for (const sessionData of [{ _awaiting_card_pin: true }, { payment_reference: 'ref_1' }, { bank_transfer_reference: 'TRF-1' }]) {
      const { db } = fakeDb({ step: 'pick_time', sessionData, rpc: () => ({ data: { reply_count: 99, over_limit: true }, error: null }) });
      await expect(createCustomerReplyGuard(db, CUSTOMER).guard(BIZ, CUSTOMER)).resolves.toBeUndefined();
    }
    // The reservation check-out date picker is not a payment step.
    expect(PAYMENT_STEP_IDS.has('select_checkout')).toBe(false);
    for (const step of ['select_service', 'select_checkout']) {
      const { db } = fakeDb({ step, rpc: () => ({ data: { reply_count: 99, over_limit: true }, error: null }) });
      await expect(createCustomerReplyGuard(db, CUSTOMER).guard(BIZ, CUSTOMER)).rejects.toBeInstanceOf(CustomerDailyLimitError);
    }
  });

  it('crossing the limit while paying does not use up the notice', async () => {
    const counter = dailyCounter();
    const paying = fakeDb({ step: 'await_payment', metadata: { customer_daily_reply_limit: 10 }, rpc: counter });
    for (let i = 0; i < 12; i++) await createCustomerReplyGuard(paying.db, CUSTOMER).guard(BIZ, CUSTOMER);
    expect(paying.rpcCalls.map(c => c[0])).not.toContain('claim_customer_daily_limit_notice');
    const done = fakeDb({ step: 'select_service', metadata: { customer_daily_reply_limit: 10 }, rpc: counter });
    const refused = createCustomerReplyGuard(done.db, CUSTOMER);
    await expect(refused.guard(BIZ, CUSTOMER)).rejects.toBeInstanceOf(CustomerDailyLimitError);
    expect(refused.takeLimitNotice()).toBe(true);
  });

  it('allows the reply when the count or the payment-step check fails', async () => {
    const down = fakeDb({ rpc: () => ({ data: null, error: { message: 'db down' } }) });
    await expect(createCustomerReplyGuard(down.db, CUSTOMER).guard(BIZ, CUSTOMER)).resolves.toBeUndefined();
    const unsure = fakeDb({ sessionError: true, rpc: () => ({ data: { reply_count: 99, over_limit: true }, error: null }) });
    await expect(createCustomerReplyGuard(unsure.db, CUSTOMER).guard(BIZ, CUSTOMER)).resolves.toBeUndefined();
  });

  it('is a financial denial, so the existing paths pass it up instead of retrying', () => {
    const err = new CustomerDailyLimitError();
    expect(isFinancialDenial(err)).toBe(true);
    expect(isCustomerDailyLimitError(err)).toBe(true);
    expect(isCustomerDailyLimitError(new RefusedSendError(err, 'Pick a time'))).toBe(true);
    expect(isCustomerDailyLimitError(new Error('Financial authorization denied: spend_cap_exceeded'))).toBe(false);
    expect(isCustomerDailyLimitError(new RefusedSendError(new Error('Financial authorization denied: x'), 't'))).toBe(false);
  });

  it('sends the notice as a free platform message, unbinding the business first', async () => {
    const order: string[] = [];
    const sender = {
      enterPlatformDiscovery: vi.fn(() => { order.push('unbind'); }),
      sendPlatformText: vi.fn(async (m: { to: string; text: string }) => { order.push(`send:${m.to}:${m.text}`); }),
    };
    await sendCustomerDailyLimitNotice(sender, CUSTOMER);
    expect(order).toEqual(['unbind', `send:${CUSTOMER}:${CUSTOMER_DAILY_LIMIT_MESSAGE}`]);
    await expect(sendCustomerDailyLimitNotice({ sendPlatformText: async () => { throw new Error('meta down'); } }, CUSTOMER)).resolves.toBeUndefined();
  });
});

describe('recordCustomerInbound', () => {
  const answer = (data: unknown) => fakeDb({ rpc: () => ({ data, error: null }) });

  it('ignores the same text after 3 in a row, and hashes, never stores, the text', async () => {
    const { db, rpcCalls } = answer({ repeat_count: 3, paused: false });
    expect((await recordCustomerInbound(db, CUSTOMER, ' Hello ', 'text')).ignore).toBe(false);
    expect(rpcCalls[0][1].p_text_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(rpcCalls)).not.toContain('Hello');
    expect((await recordCustomerInbound(answer({ repeat_count: 4, paused: false }).db, CUSTOMER, 'Hello', 'text')).ignore).toBe(true);
  });

  it('follows the admin repeat setting', async () => {
    h.settings = { customer_repeat_message_limit: 5 };
    expect((await recordCustomerInbound(answer({ repeat_count: 5, paused: false }).db, CUSTOMER, 'hi', 'text')).ignore).toBe(false);
    expect((await recordCustomerInbound(answer({ repeat_count: 6, paused: false }).db, CUSTOMER, 'hi', 'text')).ignore).toBe(true);
  });

  it('never treats taps or media as repeats', async () => {
    const { db, rpcCalls } = answer({ repeat_count: 0, paused: false });
    expect((await recordCustomerInbound(db, CUSTOMER, 'menu_book', 'interactive')).ignore).toBe(false);
    expect(rpcCalls[0][1].p_text_hash).toBeNull();
  });

  it('ignores a paused customer and reports the notice and minutes left', async () => {
    const until = new Date(Date.now() + 4 * 60_000 + 5_000).toISOString();
    expect(await recordCustomerInbound(answer({ paused: true, cooldown_until: until, cooldown_notice_due: true }).db, CUSTOMER, 'hi', 'text'))
      .toEqual({ ignore: true, pausedNoticeDue: true, pausedMinutes: 5 });
    expect(await recordCustomerInbound(answer({ paused: true, cooldown_until: until, cooldown_notice_due: false }).db, CUSTOMER, 'hi', 'text'))
      .toMatchObject({ ignore: true, pausedNoticeDue: false });
  });

  it('processes the message when the guard store fails', async () => {
    const { db } = fakeDb({ rpc: () => ({ data: null, error: { message: 'down' } }) });
    expect(await recordCustomerInbound(db, CUSTOMER, 'hi', 'text')).toEqual({ ignore: false, pausedNoticeDue: false, pausedMinutes: 0 });
  });
});

describe('recordInvalidInput', () => {
  it('pauses on the 5th invalid reply in a row at one step, already told', async () => {
    let n = 0;
    const { db, rpcCalls } = fakeDb({ rpc: (name) => ({ data: name === 'record_customer_invalid_input' ? ++n : '2026-11-12T00:00:00Z', error: null }) });
    for (let i = 1; i < INVALID_INPUT_PAUSE_THRESHOLD; i++) {
      expect((await recordInvalidInput(db, CUSTOMER, 's1:pick_date')).paused).toBe(false);
    }
    expect(await recordInvalidInput(db, CUSTOMER, 's1:pick_date')).toEqual({ paused: true, minutes: 5 });
    expect(rpcCalls.at(-1)).toEqual(['set_customer_cooldown', { p_phone: CUSTOMER, p_seconds: 300, p_notice_sent: true }]);
  });

  it('does not pause when the count fails', async () => {
    const { db, rpcCalls } = fakeDb({ rpc: () => ({ data: null, error: { message: 'down' } }) });
    expect((await recordInvalidInput(db, CUSTOMER, 's1:x')).paused).toBe(false);
    expect(rpcCalls.map(c => c[0])).toEqual(['record_customer_invalid_input']);
  });
});

it('preserves a legacy payment-step allowance across replies in the same inbound', async () => {
  const state = { step: 'process_order', rpc: (name: string) => ({ data: name === 'record_customer_daily_reply' ? { over_limit: true } : false, error: null }) };
  const { db, rpcCalls } = fakeDb(state);
  const handle = createCustomerReplyGuard(db, CUSTOMER);
  await expect(handle.guard(BIZ, CUSTOMER)).resolves.toBeUndefined();
  state.step = 'select_capability';
  await expect(handle.guard(BIZ, CUSTOMER)).resolves.toBeUndefined();
  expect(rpcCalls.filter(([name]) => name === 'record_customer_daily_reply')).toHaveLength(1);
});

describe('MetaCloudSender with the customer reply guard', () => {
  function sender(guard?: (b: string, r: string) => Promise<void>) {
    const cloud = { sendText: vi.fn().mockResolvedValue({ messageId: 'wamid.1' }) };
    const s = new MetaCloudSender(cloud as never, {} as never);
    s.bindBusiness(BIZ);
    s.customerReplyGuard = guard;
    return { s, cloud };
  }

  it('refuses before any attempt, financial authorization or Meta call, and does not retry', async () => {
    const guard = vi.fn().mockRejectedValue(new CustomerDailyLimitError());
    const { s, cloud } = sender(guard);
    await expect(s.sendText({ to: CUSTOMER, text: 'hi' })).rejects.toBeInstanceOf(CustomerDailyLimitError);
    expect(guard).toHaveBeenCalledTimes(1);
    expect(guard).toHaveBeenCalledWith(BIZ, CUSTOMER);
    expect(h.createAttempt).not.toHaveBeenCalled();
    expect(h.authorize).not.toHaveBeenCalled();
    expect(cloud.sendText).not.toHaveBeenCalled();
  });

  it('a payment-link reply (payingCustomer) is never refused; ordinary replies still are', async () => {
    const guard = vi.fn().mockRejectedValue(new CustomerDailyLimitError());
    const { s, cloud } = sender(guard);
    await s.sendText({ to: CUSTOMER, text: 'Pay here: https://pay.example/q', payingCustomer: true });
    expect(guard).not.toHaveBeenCalled();
    expect(cloud.sendText).toHaveBeenCalledTimes(1);
    await expect(s.sendText({ to: CUSTOMER, text: 'This quote is no longer available.' })).rejects.toBeInstanceOf(CustomerDailyLimitError);
    expect(cloud.sendText).toHaveBeenCalledTimes(1);
  });

  it.each(['insufficient_allowance_balance', 'spend_cap_exceeded'])('checkout progress still reaches financial authority and respects %s', async (reason) => {
    const { db, rpcCalls } = fakeDb({ step: 'collect_address', sessionId: 's1060', rpc: name => ({ data: name === 'record_customer_daily_reply' ? { over_limit: true } : false, error: null }) });
    const handle = createCustomerReplyGuard(db, CUSTOMER);
    const { s, cloud } = sender(handle.guard);
    const ctx = { supabase: db, from: CUSTOMER, business: { id: BIZ }, session: { id: 's1060', business_id: BIZ, session_data: { active_capability: 'ordering', cart: [{ product_id: 'p1', price: 1, quantity: 1 }] } } } as unknown as FlowContext;
    h.authorize.mockResolvedValue({ data: { enforcement_required: true, authorized: false, reason }, error: null });
    await expect(withCheckoutReply(checkoutProgress(ctx, 'select_delivery_zone', 'collect_address'), () => s.sendText({ to: CUSTOMER, text: 'Address prompt' }))).rejects.toThrow(reason);
    expect(rpcCalls.filter(([name]) => name === 'record_customer_daily_reply')).toHaveLength(1);
    expect(h.createAttempt).toHaveBeenCalledOnce();
    expect(h.authorize).toHaveBeenCalledWith('check_or_authorize_send', { p_attempt_id: 'attempt-1' });
    expect(cloud.sendText).not.toHaveBeenCalled();
  });

  it('M653: authorized Verify service replies alone bypass the daily reply limit', async () => {
    const guard = vi.fn().mockRejectedValue(new CustomerDailyLimitError());
    const { s, cloud } = sender(guard);
    await s.sendText({ to: CUSTOMER, text: 'Verify result', messageCategory: 'service', billingPurpose: 'genuine_check' });
    expect(guard).not.toHaveBeenCalled();
    expect(h.createAttempt).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      businessId: BIZ, attemptScope: 'business', billingPurpose: 'genuine_check', messageCategory: 'service',
    }));
    expect(h.authorize).toHaveBeenCalledWith('check_or_authorize_send', { p_attempt_id: 'attempt-1' });
    expect(h.authorize).toHaveBeenCalledWith('svc_genuine_dispatch_653', {
      p_attempt_id:'attempt-1',p_business_id:BIZ,p_claim:expect.any(String),p_reserved:false,
    });
    expect(h.markSending).not.toHaveBeenCalled();
    expect(cloud.sendText).toHaveBeenCalledOnce();
    await expect(s.sendText({ to: CUSTOMER, text: 'ordinary menu', messageCategory: 'service' })).rejects.toBeInstanceOf(CustomerDailyLimitError);
    expect(guard).toHaveBeenCalledOnce();
    expect(cloud.sendText).toHaveBeenCalledOnce();
  });

  it('M653: rejects a non-service Verify purpose without recording or provider emission', async () => {
    const { s, cloud } = sender(vi.fn());
    await expect(s.sendText({ to: CUSTOMER, text: 'invalid', messageCategory: 'marketing', billingPurpose: 'genuine_check' })).rejects.toThrow('Verify billing purpose requires a business service reply');
    expect(h.createAttempt).not.toHaveBeenCalled();
    expect(h.authorize).not.toHaveBeenCalled();
    expect(cloud.sendText).not.toHaveBeenCalled();
  });

  it('M653: never emits a Verify reply after a missing or denied attempt', async () => {
    const { s, cloud } = sender(vi.fn());
    h.createAttempt.mockResolvedValueOnce(null);
    await expect(s.sendText({ to: CUSTOMER, text: 'Verify', messageCategory: 'service', billingPurpose: 'genuine_check' })).rejects.toThrow('Verify reply requires authorized attempt recording');
    expect(h.authorize).not.toHaveBeenCalled();
    expect(cloud.sendText).not.toHaveBeenCalled();
    h.authorize.mockResolvedValueOnce({ data: { authorized: false, reason: 'invalid_gate_config' }, error: null });
    await expect(s.sendText({ to: CUSTOMER, text: 'Verify', messageCategory: 'service', billingPurpose: 'genuine_check' })).rejects.toThrow('invalid_gate_config');
    expect(cloud.sendText).not.toHaveBeenCalled();
  });

  it.each([
    { name:'both ordinary gates OFF', financial:{ enforcement_required:false } },
    { name:'financial reservation', financial:{ authorized:true } },
    { name:'own-number payer', financial:{ enforcement_required:false, reason:'merchant_account' } },
  ])('M653: $name cannot emit after the final rollout marker refuses', async ({financial}) => {
    const {s,cloud}=sender(vi.fn());
    h.authorize.mockResolvedValueOnce({data:financial,error:null}).mockResolvedValueOnce({data:false,error:null});
    await expect(s.sendText({to:CUSTOMER,text:'Verify',messageCategory:'service',billingPurpose:'genuine_check'})).rejects.toThrow('Verify dispatch authorization not granted');
    const claim=h.createAttempt.mock.calls[0][1].verifyDispatchClaim;
    expect(h.authorize.mock.calls).toEqual([
      ['check_or_authorize_send',{p_attempt_id:'attempt-1'}],
      ['svc_genuine_dispatch_653',{p_attempt_id:'attempt-1',p_business_id:BIZ,p_claim:claim,p_reserved:'authorized' in financial}],
      ['svc_genuine_cancel_dispatch_653',{p_attempt_id:'attempt-1',p_business_id:BIZ,p_claim:claim}],
    ]);
    expect(h.markSending).not.toHaveBeenCalled();
    expect(cloud.sendText).not.toHaveBeenCalled();
  });

  it('M653: ambiguous marker acknowledgement retries compensation only, never provider or marker', async () => {
    const {s,cloud}=sender(vi.fn());
    h.authorize.mockResolvedValueOnce({data:{authorized:true},error:null})
      .mockRejectedValueOnce(new Error('lost marker ACK'))
      .mockRejectedValueOnce(new Error('lost cancel ACK'))
      .mockResolvedValueOnce({data:true,error:null});
    await expect(s.sendText({to:CUSTOMER,text:'Verify',messageCategory:'service',billingPurpose:'genuine_check'})).rejects.toThrow('Verify dispatch authorization not granted');
    const claim=h.createAttempt.mock.calls[0][1].verifyDispatchClaim;
    const cancels=h.authorize.mock.calls.filter(([name])=>name==='svc_genuine_cancel_dispatch_653');
    expect(cancels).toEqual([
      ['svc_genuine_cancel_dispatch_653',{p_attempt_id:'attempt-1',p_business_id:BIZ,p_claim:claim}],
      ['svc_genuine_cancel_dispatch_653',{p_attempt_id:'attempt-1',p_business_id:BIZ,p_claim:claim}],
    ]);
    expect(h.authorize.mock.calls.filter(([name])=>name==='svc_genuine_dispatch_653')).toHaveLength(1);
    expect(h.markSending).not.toHaveBeenCalled();
    expect(cloud.sendText).not.toHaveBeenCalled();
  });
  it('sends normally when the guard allows it', async () => {
    const { s, cloud } = sender(vi.fn().mockResolvedValue(undefined));
    await s.sendText({ to: CUSTOMER, text: 'hi' });
    expect(cloud.sendText).toHaveBeenCalledTimes(1);
    expect(h.markSending).toHaveBeenCalledOnce();
  });

  it('guards platform-style replies the business pays for (business bound on a dedicated number)', async () => {
    const guard = vi.fn().mockRejectedValue(new CustomerDailyLimitError());
    const { s, cloud } = sender(guard);
    await expect(s.sendPlatformText!({ to: CUSTOMER, text: 'Reply YES to get updates' })).rejects.toBeInstanceOf(CustomerDailyLimitError);
    expect(guard).toHaveBeenCalledWith(BIZ, CUSTOMER);
    expect(cloud.sendText).not.toHaveBeenCalled();
  });

  it('never guards platform sends (free notices)', async () => {
    const guard = vi.fn().mockRejectedValue(new CustomerDailyLimitError());
    const cloud = { sendText: vi.fn().mockResolvedValue({ messageId: 'wamid.2' }) };
    const s = new MetaCloudSender(cloud as never, {} as never);
    s.customerReplyGuard = guard;
    await s.sendPlatformText!({ to: CUSTOMER, text: "You've reached today's limit" });
    expect(guard).not.toHaveBeenCalled();
    expect(cloud.sendText).toHaveBeenCalledTimes(1);
  });
});

describe('installCustomerReplyGuard (webhook wiring)', () => {
  function realSender() {
    const cloud = { sendText: vi.fn().mockResolvedValue({ messageId: 'wamid.n' }) };
    const s = new MetaCloudSender(cloud as never, {} as never);
    s.bindBusiness(BIZ);
    return { s, cloud };
  }
  const overLimit = () => fakeDb({ rpc: (name) => name === 'claim_customer_daily_limit_notice'
    ? { data: true, error: null } : { data: { reply_count: 51, over_limit: true }, error: null } });

  it('guards every paid reply to this customer, then clears, sends one notice and binds the business again', async () => {
    const { s, cloud } = realSender();
    const { db } = overLimit();
    const installed = installCustomerReplyGuard(s, db, CUSTOMER);
    await expect(s.sendText({ to: CUSTOMER, text: "I can't process images yet" })).rejects.toBeInstanceOf(CustomerDailyLimitError);
    await expect(s.sendText({ to: CUSTOMER, text: 'menu' })).rejects.toBeInstanceOf(CustomerDailyLimitError);
    expect(cloud.sendText).not.toHaveBeenCalled();
    await installed.finish(BIZ);
    expect(s.customerReplyGuard).toBeUndefined();
    expect(cloud.sendText).toHaveBeenCalledTimes(1);
    expect(cloud.sendText.mock.calls[0][0]).toMatchObject({ to: CUSTOMER, text: CUSTOMER_DAILY_LIMIT_MESSAGE });
    expect(s.boundBusinessId).toBe(BIZ);
    // The next message in the batch is not affected.
    await s.sendText({ to: CUSTOMER, text: 'hello' });
    expect(cloud.sendText).toHaveBeenCalledTimes(2);
  });

  it('sends nothing extra when no reply was refused, and clears even after a throw', async () => {
    const { s, cloud } = realSender();
    const { db } = fakeDb({ rpc: () => ({ data: { reply_count: 1, over_limit: false }, error: null }) });
    const installed = installCustomerReplyGuard(s, db, CUSTOMER);
    try { throw new Error('bot crashed'); } catch { /* the route's catch */ } finally { await installed.finish(BIZ); }
    expect(s.customerReplyGuard).toBeUndefined();
    expect(cloud.sendText).not.toHaveBeenCalled();
  });

  it('never limits STOP/START commands or catalog orders', async () => {
    const quote = 'accept_quote_0b4ac1a2-1111-4222-8333-944455556666';
    for (const inbound of [{ text: 'STOP' }, { text: ' start ' }, { text: 'opt-out' }, { isCatalogOrder: true }]) {
      const { s, cloud } = realSender();
      const installed = installCustomerReplyGuard(s, overLimit().db, CUSTOMER, inbound);
      expect(s.customerReplyGuard).toBeUndefined();
      await s.sendText({ to: CUSTOMER, text: 'Pay here: https://pay.example/x' });
      expect(cloud.sendText).toHaveBeenCalledTimes(1);
      await installed.finish(BIZ);
    }
    // Button ids prove nothing by their text (they can be typed): always guarded.
    for (const text of [quote, quote.replace('accept', 'reject'), 'biz_1', 'stop_merchant', 'STOP_PLATFORM']) {
      const guarded = realSender();
      installCustomerReplyGuard(guarded.s, overLimit().db, CUSTOMER, { text });
      expect(guarded.s.customerReplyGuard).toBeTypeOf('function');
      // Over the limit, the bot's reply to it is refused: no business-paid send.
      await expect(guarded.s.sendText({ to: CUSTOMER, text: 'Welcome back! Pick an option' })).rejects.toBeInstanceOf(CustomerDailyLimitError);
      await expect(guarded.s.sendPlatformText!({ to: CUSTOMER, text: 'Which business?' })).rejects.toBeInstanceOf(CustomerDailyLimitError);
      expect(guarded.cloud.sendText).not.toHaveBeenCalled();
    }
    const chatting = realSender();
    installCustomerReplyGuard(chatting.s, overLimit().db, CUSTOMER, { text: 'stop it please' });
    expect(chatting.s.customerReplyGuard).toBeTypeOf('function');
  });

  it('does nothing for a sender that is not a MetaCloudSender', async () => {
    const installed = installCustomerReplyGuard({ sendText: vi.fn() }, overLimit().db, CUSTOMER);
    await expect(installed.finish(BIZ)).resolves.toBeUndefined();
  });
});

describe('consent words', () => {
  it('match the STOP/START lists BotService answers', async () => {
    const { readFileSync } = await import('fs');
    const { STOP_WORDS, START_WORDS } = await import('@/lib/bot/consent-words');
    const source = readFileSync('lib/bot/bot.service.ts', 'utf-8');
    expect(source).toContain(`const STOP_WORDS = ${JSON.stringify(STOP_WORDS).replace(/"/g, "'").replace(/,/g, ', ')};`);
    expect(source).toContain(`const START_WORDS = ${JSON.stringify(START_WORDS).replace(/"/g, "'").replace(/,/g, ', ')};`);
  });
});
