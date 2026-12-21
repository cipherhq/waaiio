import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getStep } from './helpers';
import { orderingFlow } from '../ordering.flow';
import { CANCEL_IDS, cancellationFixture, failure, success } from './order-cancellation-fixture';

const mocked = vi.hoisted(() => ({
  automation: vi.fn(async () => {}), initialize: vi.fn(), overrides: vi.fn(async () => new Map()), branch: vi.fn(),
}));
vi.mock('@/lib/bot/step-overrides', () => ({ loadOverrides: mocked.overrides, evaluateBranchConditions: mocked.branch }));
vi.mock('@/lib/bot/conversation-guard', () => ({
  checkConversationLimit: vi.fn(async () => ({ allowed: true })), trackOutboundMessage: vi.fn(async () => {}),
  getConversationLimitMessage: vi.fn(() => 'Limit reached'), checkSpendThresholds: vi.fn(async () => {}),
}));
vi.mock('@/lib/bot/language-policy', () => ({ getEffectiveLanguages: vi.fn(() => ({ allowed: ['en'] })), loadBusinessLanguages: vi.fn(async () => null) }));
vi.mock('@/lib/bot/flow-analytics', () => ({ logDropoff: vi.fn() }));
vi.mock('@/lib/bot/translate', () => ({ translateBotResponse: vi.fn(async (text: string) => text) }));
vi.mock('@/lib/messaging/low-balance-alerts', () => ({ checkLowBalanceAlerts: vi.fn(async () => {}) }));
vi.mock('@/lib/bot/automation/order-status-automation', () => ({ fireCustomerOrderCancelled: mocked.automation }));
vi.mock('@/lib/bot/flows/shared/payment', () => ({ initializePayment: mocked.initialize }));

const process = getStep(orderingFlow, 'process_order');
const awaiting = getStep(orderingFlow, 'await_order_payment');
type Fixture = ReturnType<typeof cancellationFixture>;
const cancelCalls = (f: Fixture) => f.rpc.mock.calls.filter(([name]) => name === 'cancel_order_immediate');
const sent = (f: Fixture) => vi.mocked(f.context.sender.sendText).mock.calls.map(([message]) => message.text).join('\n');

beforeEach(() => {
  vi.clearAllMocks();
  mocked.overrides.mockResolvedValue(new Map());
  mocked.branch.mockReset();
});

describe('Explicit ordering cancellation authority', () => {
  it.each(['process_order', 'await_order_payment'] as const)('cancels the exact scoped order once on %s', async step => {
    const f = cancellationFixture(step);
    const flow = step === 'process_order' ? process : awaiting;
    const result = await flow.validate('cancel_order', f.context);
    expect(result).toEqual({ valid: true, data: { _action: step === 'process_order' ? 'cancelled' : 'cancel' } });
    expect(cancelCalls(f)).toEqual([['cancel_order_immediate', { p_order_id: CANCEL_IDS.order, p_reason: 'customer_cancel' }]]);
    expect(f.rpc).toHaveBeenCalledWith('svc_dva_ive_paid', {
      p_order_id: CANCEL_IDS.order, p_business_id: CANCEL_IDS.business, p_customer_id: CANCEL_IDS.user,
    });
    expect(f.reads.filter(r => r.table === 'orders')).toHaveLength(2);
    expect(f.reads.filter(r => r.table === 'bot_sessions')).toHaveLength(2);
    expect(f.reads.at(-1)).toMatchObject({ table: 'bot_sessions', filters: {
      id: CANCEL_IDS.session, business_id: CANCEL_IDS.business, version: 7, is_active: true,
    } });
    expect(sent(f)).toMatch(/cancelled.*Send \*Hi\*/);
    expect(sent(f)).not.toContain('old payment link');
    expect(mocked.automation).toHaveBeenCalledTimes(1);
    expect(mocked.automation).toHaveBeenCalledWith(f.context.supabase, CANCEL_IDS.business, 'Test Shop',
      CANCEL_IDS.order, { cancelled: true }, expect.any(Function));
    f.state.cancel = success({ cancelled: false, reason: 'cancelled' });
    const replay = await flow.validate('cancel_order', f.context);
    expect(replay.valid).toBe(true);
    expect(sent(f)).toContain('already cancelled');
    expect(mocked.automation).toHaveBeenCalledTimes(1);
  });

  it.each(['cancel', 'go_back', 'cancel_order'])('retains the existing await-payment explicit alias %s', async input => {
    const f = cancellationFixture('await_order_payment');
    expect((await awaiting.validate(input, f.context)).valid).toBe(true);
    expect(cancelCalls(f)).toHaveLength(1);
  });

  it('uses the saved-card next() reason and consumes the intent after success', async () => {
    const f = cancellationFixture();
    f.context.session.session_data._saved_card_cancelled = true;
    expect(await process.next(f.context)).toBeNull();
    expect(cancelCalls(f)).toEqual([['cancel_order_immediate', { p_order_id: CANCEL_IDS.order, p_reason: 'saved_card_cancelled' }]]);
    expect(f.context.session.session_data._saved_card_cancelled).toBeUndefined();
    expect(f.context.session.session_data._action).toBe('cancelled');
    expect(mocked.automation).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['missing result', success(null)], ['missing cancelled field', success({})],
    ['malformed success', success({ cancelled: 'true' })], ['not found', success({ cancelled: false, reason: 'not_found' })],
    ['managed web RPC refusal', success({ cancelled: false, reason: 'managed_web_authority_required' })],
    ['POD RPC refusal', success({ cancelled: false, reason: 'pay_on_delivery' })],
    ['financial finalization active', success({ cancelled: false, reason: 'has_successful_payment' })],
    ['paid pending approval', success({ cancelled: false, reason: 'paid_pending_approval' })],
    ['progressed', success({ cancelled: false, reason: 'shipped' })],
    ['unknown reason', success({ cancelled: false, reason: 'unknown' })], ['RPC error', failure()],
  ])('preserves the transaction on %s across all three paths', async (_name, reply) => {
    for (const step of [process, awaiting]) {
      const f = cancellationFixture(step === process ? 'process_order' : 'await_order_payment');
      f.state.cancel = reply;
      const snapshot = { ...f.context.session.session_data };
      const result = await step.validate('cancel_order', f.context);
      expect(result.valid).toBe(false);
      expect(result.errorMessage).toBeTruthy();
      expect(result.errorMessage).not.toMatch(/Payment Confirmed|payment received|order cancelled|Order cancelled|Get New Link/);
      expect(result.data?._action).toBeUndefined();
      expect(f.context.session.session_data).toEqual(snapshot);
      expect(await step.prompt(f.context)).toEqual([]);
      expect(cancelCalls(f)).toHaveLength(1);
    }
    const f = cancellationFixture();
    f.state.cancel = reply;
    f.context.session.session_data._saved_card_cancelled = true;
    expect(await process.next(f.context)).toBe('await_order_payment');
    expect(f.context.session.session_data._saved_card_cancelled).toBeUndefined();
    expect(f.context.session.session_data.order_id).toBe(CANCEL_IDS.order);
    expect(f.context.session.session_data.cart).toHaveLength(1);
    expect(await awaiting.prompt(f.context)).toEqual([]);
    expect(sent(f)).not.toMatch(/Payment Confirmed|payment received|Order cancelled|Get New Link/);
    expect(cancelCalls(f)).toHaveLength(1);
    expect(mocked.automation).not.toHaveBeenCalled();
    expect(mocked.initialize).not.toHaveBeenCalled();
  });

  it('handles a thrown cancellation RPC without another attempt or new link', async () => {
    const f = cancellationFixture();
    f.state.beforeRpc = name => { if (name === 'cancel_order_immediate') throw new Error('response unavailable'); };
    expect(await process.validate('cancel_order', f.context)).toMatchObject({ valid: false });
    expect(await process.prompt(f.context)).toEqual([]);
    expect(cancelCalls(f)).toHaveLength(1);
    expect(mocked.automation).not.toHaveBeenCalled();
  });

  it.each([
    ['missing order UUID', (f: Fixture) => { delete f.context.session.session_data.order_id; }],
    ['invalid order UUID', (f: Fixture) => { f.context.session.session_data.order_id = 'old-locator'; }],
    ['conflicting business context', (f: Fixture) => { f.context.business!.id = CANCEL_IDS.otherBusiness; }],
    ['foreign order tenant', (f: Fixture) => { f.state.order.business_id = CANCEL_IDS.otherBusiness; }],
    ['foreign order owner', (f: Fixture) => { f.state.order.user_id = CANCEL_IDS.otherUser; }],
    ['missing owned-order identity', (f: Fixture) => { f.context.session.user_id = null; f.state.live.user_id = null; }],
    ['stale revision', (f: Fixture) => { f.state.live.version += 1; }],
    ['stale session locator', (f: Fixture) => { f.state.live.session_data.order_id = CANCEL_IDS.otherSession; }],
    ['foreign session owner', (f: Fixture) => { f.state.live.user_id = CANCEL_IDS.otherUser; }],
    ['foreign session tenant', (f: Fixture) => { f.state.live.business_id = CANCEL_IDS.otherBusiness; }],
    ['different inbound phone', (f: Fixture) => { f.state.live.whatsapp_number = '15550109999'; }],
    ['inactive session', (f: Fixture) => { f.state.live.is_active = false; }],
    ['expired session', (f: Fixture) => { f.state.live.expires_at = new Date(0).toISOString(); }],
    ['changed step', (f: Fixture) => { f.state.live.current_step = 'browse_catalog'; }],
    ['legacy raw phone only', (f: Fixture) => { f.state.order.user_id = null; f.state.order.bot_session_id = CANCEL_IDS.otherSession; }],
    ['legacy different recipient', (f: Fixture) => { f.state.order.user_id = null; f.state.order.delivery_phone = '+15550109999'; }],
    ['web order channel', (f: Fixture) => { f.state.order.channel = 'web'; }],
    ['POD order', (f: Fixture) => { f.state.order.payment_due = '100'; }],
    ['managed tender', (f: Fixture) => { f.state.tender = success({ order_id: CANCEL_IDS.order, business_id: CANCEL_IDS.business, customer_user_id: CANCEL_IDS.user, verified_phone: f.state.order.delivery_phone }); }],
    ['tender lookup unavailable', (f: Fixture) => { f.state.tender = failure(); }],
  ] as const)('denies %s before any cancellation, held-payment disclosure or automation', async (_name, modify) => {
    const f = cancellationFixture();
    modify(f);
    const result = await process.validate('cancel_order', f.context);
    expect(result.valid).toBe(false);
    expect(f.rpc).not.toHaveBeenCalled();
    expect(f.reads.some(r => ['payments', 'late_payments'].includes(r.table))).toBe(false);
    expect(await process.prompt(f.context)).toEqual([]);
    expect(mocked.automation).not.toHaveBeenCalled();
    expect(sent(f)).toBe('');
  });

  it('allows the exact legacy phone-only order and asks the nullable canonical DVA authority', async () => {
    const f = cancellationFixture();
    f.state.order.user_id = null;
    f.context.session.user_id = null;
    f.state.live.user_id = null;
    expect((await process.validate('cancel_order', f.context)).valid).toBe(true);
    expect(f.rpc).toHaveBeenCalledWith('svc_dva_ive_paid', { p_order_id: CANCEL_IDS.order, p_business_id: CANCEL_IDS.business, p_customer_id: null });
    expect(cancelCalls(f)).toHaveLength(1);
  });

  it('allows a phone-linked legacy order even after its exact private session acquires a verified user', async () => {
    const f = cancellationFixture();
    f.state.order.user_id = null;
    expect((await process.validate('cancel_order', f.context)).valid).toBe(true);
    expect(f.rpc).toHaveBeenCalledWith('svc_dva_ive_paid', { p_order_id: CANCEL_IDS.order, p_business_id: CANCEL_IDS.business, p_customer_id: null });
    expect(cancelCalls(f)).toHaveLength(1);
  });

  it('refuses when the session changes during the asynchronous scope reads', async () => {
    const f = cancellationFixture();
    f.state.beforeRead = (table, count) => { if (table === 'bot_sessions' && count === 2) f.state.live.version += 1; };
    const result = await process.validate('cancel_order', f.context);
    expect(result.valid).toBe(false);
    expect(cancelCalls(f)).toHaveLength(0);
    expect(mocked.automation).not.toHaveBeenCalled();
  });

  it('refuses changed order ownership immediately before cancel', async () => {
    const f = cancellationFixture();
    f.state.beforeRead = (table, count) => { if (table === 'orders' && count === 2) f.state.order.user_id = CANCEL_IDS.otherUser; };
    expect((await process.validate('cancel_order', f.context)).valid).toBe(false);
    expect(cancelCalls(f)).toHaveLength(0);
  });

  it.each(['review', 'returning', 'returned', 'reversed'])('preserves authoritative DVA %s and existing retry hold', async status => {
    const f = cancellationFixture('await_order_payment');
    f.state.dva = success({ status, created_at: new Date().toISOString() });
    const result = await awaiting.validate('cancel_order', f.context);
    expect(result.valid).toBe(false);
    expect(result.persistSessionDataOnFailure).toBe(true);
    expect(f.context.session.session_data._late_payment_recorded).toBe(true);
    expect(await awaiting.prompt(f.context)).toEqual([]);
    expect(cancelCalls(f)).toHaveLength(0);
  });

  it('returns the canonical finalized DVA confirmation without another cancel', async () => {
    const f = cancellationFixture();
    f.state.dva = success({ status: 'finalized', amount: 50, reference_code: f.state.order.reference_code });
    const result = await process.validate('cancel_order', f.context);
    expect(result).toEqual({ valid: true, data: { _action: 'already_confirmed' } });
    expect(sent(f)).toContain('Payment Confirmed');
    expect(cancelCalls(f)).toHaveLength(0);
    expect(mocked.automation).not.toHaveBeenCalled();
  });

  it('blocks unresolved ordinary late payment even when DVA returns none', async () => {
    const f = cancellationFixture();
    f.state.late = success([{ kind: 'payment_review', state: 'open', reason: 'other', custody: 'waaiio',
      created_at: new Date().toISOString(), order_id: CANCEL_IDS.order, business_id: CANCEL_IDS.business }]);
    expect(await process.validate('cancel_order', f.context)).toMatchObject({ valid: false, persistSessionDataOnFailure: true });
    expect(f.context.session.session_data._payment_retry_blocked).toBe(true);
    expect(cancelCalls(f)).toHaveLength(0);
  });

  it('fails closed on a reclassified foreign unresolved review for the exact order', async () => {
    const f = cancellationFixture();
    f.state.late = success([{ kind: 'payment_review', state: 'open', reason: 'business_mismatch', custody: 'waaiio',
      created_at: new Date().toISOString(), order_id: CANCEL_IDS.order, business_id: CANCEL_IDS.otherBusiness }]);
    expect(await process.validate('cancel_order', f.context)).toMatchObject({ valid: false, errorMessage: 'Something went wrong. Please try again.' });
    expect(f.reads.some(r => r.table === 'businesses')).toBe(false);
    expect(cancelCalls(f)).toHaveLength(0);
    expect(mocked.automation).not.toHaveBeenCalled();
  });

  it('checks foreign unresolved reviews beyond the newest same-business rows', async () => {
    const f = cancellationFixture();
    f.state.foreignLate = success({ id: 'older-foreign-review' });
    f.state.late = success([{ kind: 'payment_review', state: 'open', reason: 'pending_order_closed', custody: 'waaiio',
      created_at: new Date().toISOString(), order_id: CANCEL_IDS.order, business_id: CANCEL_IDS.business }]);
    expect(await process.validate('cancel_order', f.context)).toMatchObject({ valid: false, errorMessage: 'Something went wrong. Please try again.' });
    expect(f.reads.some(r => r.table === 'late_payments' && r.filters.business_id_neq === CANCEL_IDS.business)).toBe(true);
    expect(f.reads.some(r => r.table === 'businesses')).toBe(false);
    expect(cancelCalls(f)).toHaveLength(0);
  });

  it('rejects a tenant mismatch newly observed in the current order-review result', async () => {
    const f = cancellationFixture();
    f.state.foreignLate = success(null);
    f.state.late = success([{ kind: 'payment_review', state: 'open', reason: 'business_mismatch',
      created_at: new Date().toISOString(), order_id: CANCEL_IDS.order, business_id: CANCEL_IDS.otherBusiness }]);
    expect(await process.validate('cancel_order', f.context)).toMatchObject({ valid: false, errorMessage: 'Something went wrong. Please try again.' });
    expect(f.reads.some(r => r.table === 'businesses')).toBe(false);
    expect(cancelCalls(f)).toHaveLength(0);
  });

  it.each(['dva', 'late'] as const)('fails closed on unknown %s without inventing a permanent hold', async key => {
    const f = cancellationFixture();
    f.state[key] = failure();
    expect(await process.validate('cancel_order', f.context)).toMatchObject({ valid: false });
    expect(f.context.session.session_data._late_payment_recorded).toBeUndefined();
    expect(cancelCalls(f)).toHaveLength(0);
    expect(await process.prompt(f.context)).toEqual([]);
  });

  it('honors a later locked confirmed refusal without declaring paid or firing automation', async () => {
    const f = cancellationFixture();
    f.state.cancel = success({ cancelled: false, reason: 'confirmed' });
    expect(await process.validate('cancel_order', f.context)).toEqual({ valid: true, data: { _action: 'already_confirmed' } });
    expect(sent(f)).toContain('already confirmed');
    expect(sent(f)).not.toContain('Payment Confirmed');
    expect(cancelCalls(f)).toHaveLength(1);
    expect(mocked.automation).not.toHaveBeenCalled();
  });
});

describe('Cancellation link-exposure wording', () => {
  it.each([
    ['actual historical checkout URL', (f: Fixture) => { f.state.payments = success([{ id: 'payment', order_id: CANCEL_IDS.order, business_id: CANCEL_IDS.business, metadata: { checkout_url: 'https://example.invalid/checkout' } }]); }],
    ['unknown payment history', (f: Fixture) => { f.state.payments = failure(); }],
    ['existing reference without matching metadata', (f: Fixture) => { f.context.session.session_data.payment_reference = 'previous-ordinary-payment'; }],
    ['unclassified old payment row', (f: Fixture) => { f.state.payments = success([{ id: 'payment', order_id: CANCEL_IDS.order, business_id: CANCEL_IDS.business, metadata: {} }]); }],
  ] as const)('warns conservatively for %s', async (_name, configure) => {
    const f = cancellationFixture();
    configure(f);
    expect((await process.validate('cancel_order', f.context)).valid).toBe(true);
    expect(sent(f).match(/Please don't use the old payment link/g)).toHaveLength(1);
    expect(sent(f)).toContain('If you have just paid, contact *Test Shop* with your receipt.');
    expect(sent(f)).not.toContain('https://');
    expect(sent(f)).not.toContain('unpaid');
  });

  it('does not infer an exposed link merely from the saved-card synthetic reference and explicit saved-card history', async () => {
    const f = cancellationFixture();
    f.context.session.session_data.payment_reference = 'WA-OR-TEST-saved';
    f.state.payments = success([{ id: 'payment', order_id: CANCEL_IDS.order, business_id: CANCEL_IDS.business,
      payment_method: 'saved_card', metadata: { saved_method: true } }]);
    expect((await process.validate('cancel_order', f.context)).valid).toBe(true);
    expect(sent(f)).toBe('Order cancelled. Send *Hi* to start over.');
  });
});

describe('Cancellation through the real flow executor', () => {
  async function execute(f: Fixture, input: string) {
    const { FlowExecutor } = await import('../executor');
    const session = f.context.session;
    Object.assign(session.session_data, { active_capability: 'ordering', capabilities: ['ordering'] });
    f.state.live.session_data = { ...session.session_data };
    const executor = new FlowExecutor(f.context.supabase, f.context.sender, f.context.standalone, f.context.intelligence);
    await executor.execute(f.context.from, input, session, f.context.business,
      undefined, undefined, undefined, true);
  }

  it('keeps the real process-order step on refusal without running its payment prompt', async () => {
    const f = cancellationFixture();
    f.state.cancel = success({ cancelled: false, reason: 'has_successful_payment' });
    await execute(f, 'cancel_order');
    expect(f.state.live.is_active).toBe(true);
    expect(f.state.live.current_step).toBe('process_order');
    expect(f.state.live.session_data.order_id).toBe(CANCEL_IDS.order);
    expect(sent(f)).toContain('being processed');
    expect(sent(f)).not.toContain('Get New Link');
    expect(cancelCalls(f)).toHaveLength(1);
    expect(mocked.initialize).not.toHaveBeenCalled();
    expect(mocked.automation).not.toHaveBeenCalled();
  });

  it('does not route a successful explicit cancel through a merchant payment branch', async () => {
    const f = cancellationFixture();
    mocked.overrides.mockResolvedValue(new Map([
      ['process_order', { action: 'default', branchConditions: [{ field: '_action', operator: 'eq', value: 'cancelled', targetStepId: 'process_order' }] }],
    ]));
    mocked.branch.mockReturnValue('process_order');
    await execute(f, 'cancel_order');
    expect(f.state.live.is_active).toBe(false);
    expect(f.state.live.session_data._action).toBe('cancelled');
    expect(cancelCalls(f)).toHaveLength(1);
    expect(mocked.branch).not.toHaveBeenCalled();
    expect(mocked.initialize).not.toHaveBeenCalled();
    expect(mocked.automation).toHaveBeenCalledTimes(1);
  });

  it.each([
    { cancelled: true }, { cancelled: false, reason: 'cancelled' }, { cancelled: false, reason: 'confirmed' },
  ])('prioritizes the actual terminal payment-step cancellation over stale retry intent: %j', async reply => {
    const f = cancellationFixture('await_order_payment');
    f.state.cancel = success(reply);
    f.context.session.session_data._retry_payment = true;
    await execute(f, 'go_back');
    expect(f.state.live.current_step).not.toBe('process_order');
    expect(f.state.live.session_data._retry_payment).toBeUndefined();
    expect(cancelCalls(f)).toHaveLength(1);
    expect(mocked.initialize).not.toHaveBeenCalled();
    expect(mocked.automation).toHaveBeenCalledTimes(reply.cancelled ? 1 : 0);
  });

  it('prioritizes the current saved-card cancellation over stale PIN, paid, indeterminate and action markers', async () => {
    const f = cancellationFixture();
    Object.assign(f.context.session.session_data, {
      _saved_method_id: 'test-saved-method', _awaiting_card_pin: true, _saved_card_paid: true,
      _saved_card_indeterminate: true, _saved_card_requires_auth: true, _action: 'already_confirmed',
      _saved_card_payment_id: 'older-saved-payment',
    });
    f.state.cancel = success({ cancelled: false, reason: 'has_successful_payment' });
    await execute(f, 'go_back');
    expect(cancelCalls(f)).toEqual([['cancel_order_immediate', { p_order_id: CANCEL_IDS.order, p_reason: 'saved_card_cancelled' }]]);
    expect(f.state.live.current_step).toBe('await_order_payment');
    expect(f.state.live.is_active).toBe(true);
    expect(f.state.live.session_data._saved_card_cancelled).toBeUndefined();
    expect(f.state.live.session_data._saved_card_paid).toBe(true);
    expect(sent(f)).toContain('being processed');
    expect(mocked.initialize).not.toHaveBeenCalled();
    expect(mocked.automation).not.toHaveBeenCalled();
  });

  it.each(['skip', 'custom'] as const)('consumes saved-card cancel and preserves recovery despite %s destination override', async action => {
    const f = cancellationFixture();
    f.context.session.session_data._saved_method_id = 'test-saved-method';
    f.state.cancel = success({ cancelled: false, reason: 'has_successful_payment' });
    mocked.overrides.mockResolvedValue(new Map([
      ['process_order', { action: 'default', branchConditions: [{ field: '_saved_card_cancelled', operator: 'eq', value: true, targetStepId: 'process_order' }] }],
      ['await_order_payment', { action, customPrompt: 'Do not show this recovery override' }],
    ]));
    mocked.branch.mockReturnValue('process_order');
    await execute(f, 'go_back');
    expect(f.state.live.current_step).toBe('await_order_payment');
    expect(f.state.live.is_active).toBe(true);
    expect(f.state.live.session_data.order_id).toBe(CANCEL_IDS.order);
    expect(f.state.live.session_data._saved_card_cancelled).toBeUndefined();
    expect(f.state.live.session_data.cart).toHaveLength(1);
    expect(cancelCalls(f)).toEqual([['cancel_order_immediate', { p_order_id: CANCEL_IDS.order, p_reason: 'saved_card_cancelled' }]]);
    expect(sent(f)).toContain('being processed');
    expect(sent(f)).not.toMatch(/Get New Link|Do not show this recovery override/);
    expect(mocked.branch).not.toHaveBeenCalled();
    expect(mocked.initialize).not.toHaveBeenCalled();
    expect(mocked.automation).not.toHaveBeenCalled();
  });
});
