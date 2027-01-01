/**
 * Flow-editor branch rules through the real FlowExecutor.
 *
 * The flow editor saves bot_step_overrides.branch_conditions as
 * [{ field, operator, value, targetStepId }]. The executor loads them with
 * loadOverrides (here from a mock Supabase) and evaluates them after validate()
 * has saved the reply and before step.next(). A matching rule must route to its
 * target; a malformed rule or an unknown target must fall through to the
 * step's own next() and never throw or end the session.
 *
 * Uses the real scheduling flow: collect_name.next() is 'ask_referral_code'; the
 * branch target in these tests is 'select_date', which the default path never reaches.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { FlowExecutor } from '@/lib/bot/flows/executor';
import { getFlowCopy } from '@/lib/bot/flows/flow-localization';

vi.mock('@sentry/nextjs', () => ({
  captureMessage: vi.fn(),
  captureException: vi.fn(),
}));

type Sent = { kind: string; payload: Record<string, unknown> };
let sent: Sent[] = [];
let casCalls: Array<Record<string, unknown>> = [];
let deactivated = 0;

function buildExecutorSupabase(stepOverrides: Array<Record<string, unknown>>) {
  const chain = (table: string): Record<string, any> => {
    const c: Record<string, any> = {};
    for (const m of ['select', 'insert', 'update', 'delete', 'eq', 'neq', 'or', 'is', 'not', 'in', 'ilike', 'like', 'gt', 'gte', 'lt', 'lte', 'order', 'limit', 'range']) {
      c[m] = vi.fn().mockReturnValue(c);
    }
    c.single = vi.fn().mockResolvedValue({ data: null, error: null });
    c.maybeSingle = vi.fn().mockResolvedValue({ data: null, error: null });
    const rows = table === 'bot_step_overrides' ? stepOverrides : [];
    c.then = (resolve: (v: unknown) => unknown) => resolve({ data: rows, error: null, count: 0 });
    return c;
  };
  return {
    from: vi.fn((table: string) => chain(table)),
    rpc: vi.fn(async (name: string, params: Record<string, unknown>) => {
      if (name === 'deactivate_session_atomic') deactivated++;
      if (name === 'update_session_cas') {
        casCalls.push(params);
        return { data: { success: true, version: casCalls.length + 1 }, error: null };
      }
      return { data: null, error: null };
    }),
  };
}

function buildSender() {
  const record = (kind: string) => vi.fn(async (payload: Record<string, unknown>) => {
    sent.push({ kind, payload });
    return {};
  });
  return {
    sendText: record('text'),
    sendButtons: record('buttons'),
    sendList: record('list'),
    sendDocument: vi.fn().mockResolvedValue({}),
    sendImage: vi.fn().mockResolvedValue({}),
    markAsRead: vi.fn().mockResolvedValue({}),
  };
}

let bizCounter = 0;
function setup(branchConditions: unknown, customPrompt?: string) {
  // Distinct business id per test: loadOverrides caches per business and flow type.
  const businessId = `biz-branch-${++bizCounter}`;
  const business = {
    id: businessId, name: 'Branch Salon', slug: `branch-salon-${bizCounter}`,
    category: 'salon', flow_type: 'scheduling',
    subscription_tier: 'growth', trial_ends_at: null,
    metadata: {}, country_code: 'NG',
  };
  const overrides = [{
    step_id: 'collect_name', action: customPrompt ? 'custom' : 'default', custom_prompt: customPrompt ?? null, custom_options: null,
    branch_conditions: branchConditions,
  }];
  const session = {
    id: `sess-${businessId}`,
    user_id: null,
    business_id: businessId,
    current_step: 'collect_name',
    session_data: {
      active_capability: 'scheduling',
      capabilities: ['scheduling'],
      service_id: 'svc-1',
      _step_history: ['select_service', 'select_date', 'select_time', 'collect_name'],
    } as Record<string, unknown>,
    conversation_log: [],
    version: 1,
  };
  const executor = new FlowExecutor(buildExecutorSupabase(overrides) as any, buildSender() as any, {} as any, {} as any);
  return { executor, business, session };
}

const GENERIC_ERROR = /something went wrong|went wrong/i;
const steps = () => casCalls.map(c => c.p_current_step);

beforeEach(() => {
  sent = [];
  casCalls = [];
  deactivated = 0;
});

describe('flow-editor branch rules (real executor, rules loaded through loadOverrides)', () => {
  it('an editor-shaped rule that matches routes to its target step', async () => {
    const { executor, business, session } = setup([
      { field: 'first_name', operator: 'eq', value: 'Ada', targetStepId: 'select_date' },
    ]);

    await expect(executor.execute('+2348000000001', 'Ada Lovelace', session as any, business as any)).resolves.toBeUndefined();

    expect(session.session_data.first_name).toBe('Ada');
    expect(steps()).toContain('select_date');
    expect(steps()).not.toContain('ask_referral_code');
    expect(JSON.stringify(sent)).not.toMatch(GENERIC_ERROR);
    expect(deactivated).toBe(0);
  });

  it('an editor-shaped rule that does not match falls through to the default next step', async () => {
    const { executor, business, session } = setup([
      { field: 'first_name', operator: 'eq', value: 'Grace', targetStepId: 'select_date' },
    ]);

    await executor.execute('+2348000000001', 'Ada Lovelace', session as any, business as any);

    expect(steps()).toContain('ask_referral_code');
    expect(steps()).not.toContain('select_date');
    expect(deactivated).toBe(0);
  });

  it('malformed rules fall through to the default next step and do not throw', async () => {
    const { executor, business, session } = setup([
      null,
      { foo: 'bar' },
      { condition: null, next_step: 'select_date' },
      { field: '', operator: 'eq', value: '', targetStepId: 'select_date' },
      { field: 'first_name', operator: 'eq', value: 'Ada', targetStepId: '' },
    ]);

    await expect(executor.execute('+2348000000001', 'Ada Lovelace', session as any, business as any)).resolves.toBeUndefined();

    expect(steps()).toContain('ask_referral_code');
    expect(steps()).not.toContain('select_date');
    expect(JSON.stringify(sent)).not.toMatch(GENERIC_ERROR);
    expect(deactivated).toBe(0);
  });

  it('a target that is not a step of this flow falls through instead of ending the session', async () => {
    const { executor, business, session } = setup([
      { field: 'first_name', operator: 'eq', value: 'Ada', targetStepId: 'no_such_step' },
      // A real step id from a different flow must not pull the customer out of this flow.
      { field: 'first_name', operator: 'eq', value: 'Ada', targetStepId: 'browse_catalog' },
    ]);

    await executor.execute('+2348000000001', 'Ada Lovelace', session as any, business as any);

    expect(steps()).toContain('ask_referral_code');
    expect(steps()).not.toContain('no_such_step');
    expect(steps()).not.toContain('browse_catalog');
    expect(JSON.stringify(sent)).not.toMatch(GENERIC_ERROR);
    expect(deactivated).toBe(0);
  });

  it('the older nested shape still routes to its target', async () => {
    const { executor, business, session } = setup([
      { condition: { field: 'first_name', op: 'eq', value: 'Ada' }, next_step: 'select_date' },
    ]);

    await executor.execute('+2348000000001', 'Ada Lovelace', session as any, business as any);

    expect(steps()).toContain('select_date');
    expect(steps()).not.toContain('ask_referral_code');
  });
});


describe('active text-prompt navigation (real executor)', () => {
  const phone = '+2348000000001';
  const footer = getFlowCopy('en', 'nav.footer');

  it('adds the existing localized navigation guidance to a booking name prompt and its log, once', async () => {
    const { executor, business, session } = setup([]);
    await executor.execute(phone, '', session as any, business as any);
    const text = `${getFlowCopy('en', 'booking.collect_name')}\n\n${footer}`;
    expect(sent).toEqual([{ kind: 'text', payload: expect.objectContaining({ text }) }]);
    expect(session.conversation_log).toContainEqual(expect.objectContaining({ role: 'bot', content: text }));
  });

  it('keeps certified non-English prompt and command copy', async () => {
    const { executor, business, session } = setup([]);
    business.subscription_tier = 'business';
    session.session_data._detected_language = 'pcm';
    await executor.execute(phone, '', session as any, business as any);
    expect(sent).toEqual([{ kind: 'text', payload: expect.objectContaining({ text: `${getFlowCopy('pcm', 'booking.collect_name')}\n\n${getFlowCopy('pcm', 'nav.footer')}` }) }]);
  });

  it('preserves a customized prompt and the full-length body without another send', async () => {
    const short = setup([], 'Merchant question?');
    await short.executor.execute(phone, '', short.session as any, short.business as any);
    expect(sent).toEqual([{ kind: 'text', payload: expect.objectContaining({ text: `Merchant question?\n\n${footer}` }) }]);
    sent = [];
    const body = 'a'.repeat(4096);
    const long = setup([], body);
    await long.executor.execute(phone, '', long.session as any, long.business as any);
    expect(sent).toEqual([{ kind: 'text', payload: expect.objectContaining({ text: body }) }]);
  });

  it('leaves the overlapping payment collect_name step and payment-in-progress navigation unchanged', async () => {
    const payment = setup([]);
    payment.business.flow_type = 'payment';
    payment.session.session_data.active_capability = 'payment';
    payment.session.session_data.capabilities = ['payment'];
    await payment.executor.execute(phone, '', payment.session as any, payment.business as any);
    expect(sent).toEqual([{ kind: 'text', payload: expect.objectContaining({ text: getFlowCopy('en', 'payment.enter_name') }) }]);
    sent = [];
    const pending = setup([]);
    pending.session.session_data.payment_reference = 'fixture-payment';
    await pending.executor.execute(phone, '', pending.session as any, pending.business as any);
    expect(sent).toEqual([{ kind: 'text', payload: expect.objectContaining({ text: getFlowCopy('en', 'booking.collect_name') }) }]);
  });

  it('adds the same guidance when advancing to an actual text question', async () => {
    const actual = setup([{ field: 'first_name', operator: 'eq', value: 'Ada', targetStepId: 'collect_other_name' }]);
    await actual.executor.execute(phone, 'Ada Lovelace', actual.session as any, actual.business as any);
    const text = `👤 What's the guest's name?\n\n${footer}`;
    expect(actual.session.current_step).toBe('collect_other_name');
    expect(sent).toEqual([{ kind: 'text', payload: expect.objectContaining({ text }) }]);
    expect(actual.session.conversation_log).toContainEqual(expect.objectContaining({ role: 'bot', content: text }));
  });

  it.each([
    ['queue', 'queue_collect_name', '👤 What name should we use for your queue entry?'],
    ['reservation', 'airport_pickup_time', '✈️ *Airport Pickup*\n\nWhat time does your flight arrive?\n\ne.g. *2:30 PM* or *14:30*'],
    ['ordering', 'collect_name', getFlowCopy('en', 'ordering.collect_name')],
    ['ticketing', 'collect_name', getFlowCopy('en', 'payment.enter_name')],
  ])('shows the same navigation on %s %s', async (flow, step, prompt) => {
    const { executor, business, session } = setup([]);
    business.flow_type = flow;
    session.current_step = step;
    session.session_data.active_capability = flow;
    session.session_data.capabilities = [flow];
    session.session_data._step_history = ['select_capability', step];
    await executor.execute(phone, '', session as any, business as any);
    expect(sent).toEqual([{ kind: 'text', payload: expect.objectContaining({ text: `${prompt}\n\n${footer}` }) }]);
  });

  it('retains the interactive navigation footer and choice IDs without adding another reply', async () => {
    const { executor, business, session } = setup([]);
    session.current_step = 'special_requests';
    session.session_data._is_table_reservation = true;
    business.metadata = { require_special_requests: true };
    await executor.execute(phone, '', session as any, business as any);
    expect(sent).toEqual([{ kind: 'buttons', payload: expect.objectContaining({
      body: getFlowCopy('en', 'booking.special_requests_long'),
      buttons: [{ id: 'req_none', title: getFlowCopy('en', 'booking.no_requests') }], footer,
    }) }]);
  });
});
