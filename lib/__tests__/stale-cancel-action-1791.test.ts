/**
 * #1791: a Cancel earlier in the chat must not end a later booking.
 *
 * Cancelling at the booking summary (and at two other steps) returned the customer to the
 * business menu but left `_action = 'cancel'` in the session. A later class booking then ended
 * at the session pick (select_class_session.next returned null and the executor sent only the
 * footer), and a later service booking ended at the date pick ("No problem!").
 *
 * Real scheduling steps; the executor's merge (Object.assign of validate data) is reproduced.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { FlowContext } from '@/lib/bot/flows/types';
import { getStep } from '@/lib/bot/flows/__tests__/helpers';

vi.mock('@sentry/nextjs', () => ({ captureMessage: vi.fn(), captureException: vi.fn() }));

const SESSION = { id: 'cs-1', date: '2027-01-05', start_time: '14:00:00', end_time: '15:00:00', capacity: 1, status: 'scheduled', staff_id: null, location_id: null };

function mockDb() {
  const from = vi.fn((table: string) => {
    const chain: Record<string, unknown> = {};
    for (const m of ['select', 'insert', 'update', 'delete', 'eq', 'neq', 'or', 'in', 'is', 'not', 'gt', 'gte', 'lt', 'lte', 'order', 'limit', 'range']) {
      chain[m] = vi.fn(() => chain);
    }
    chain.single = vi.fn(async () => ({ data: null, error: null }));
    chain.maybeSingle = vi.fn(async () => ({ data: table === 'class_sessions' ? SESSION : null, error: null }));
    chain.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve({ data: [], error: null, count: 0 }).then(resolve, reject);
    return chain;
  });
  return { from, rpc: vi.fn(async () => ({ data: null, error: null })) };
}

function ctxFor(sessionData: Record<string, unknown>): FlowContext {
  return {
    supabase: mockDb() as never,
    sender: { sendText: vi.fn(async () => undefined) } as never,
    standalone: { getBotTemplates: vi.fn(async () => ({})), checkTierLimits: vi.fn(async () => ({ allowed: true })) } as never,
    t: async (s: string) => s,
    copyLang: 'en',
    from: '+2348000000000',
    session: { id: 'sess-1', user_id: 'user-1', business_id: 'biz-test', current_step: 'confirmation', version: 1, session_data: sessionData },
    business: {
      id: 'biz-test', name: 'TestBiz', slug: 'testbiz', category: 'gym' as never, flow_type: 'scheduling' as never,
      subscription_tier: 'growth', trial_ends_at: '', country_code: 'NG', operating_hours: {}, metadata: {},
    },
  } as unknown as FlowContext;
}

async function flow() {
  const { schedulingFlow } = await import('@/lib/bot/flows/scheduling.flow');
  return schedulingFlow;
}

/** What the executor does with one reply on one step: validate, merge, next. */
async function reply(step: Awaited<ReturnType<typeof getStep>>, input: string, ctx: FlowContext) {
  const v = await step.validate(input, ctx);
  expect(v.valid).toBe(true);
  if (v.data) Object.assign(ctx.session.session_data, v.data);
  return step.next(ctx);
}

const serviceBooking = () => ({
  active_capability: 'scheduling', capabilities: ['scheduling', 'class_booking'],
  service_id: 'svc-cut', service_name: 'Haircut', service_price: 1000, date: '2027-01-05', time: '10:00', party_size: 1,
});

describe('#1791 a Cancel earlier in the chat does not end a later booking', () => {
  beforeAll(async () => { await flow(); }, 120000);

  it('Cancel at the summary returns to the menu and leaves no cancel flag behind', async () => {
    const ctx = ctxFor(serviceBooking());
    expect(await reply(getStep(await flow(), 'confirmation'), 'cancel', ctx)).toBe('select_capability');
    expect(ctx.session.session_data._action).toBeUndefined();
  });

  it('Cancel at the summary, then Book Class and pick a session: the class booking goes on to the quantity step', async () => {
    const f = await flow();
    const ctx = ctxFor(serviceBooking());
    await reply(getStep(f, 'confirmation'), 'cancel', ctx);
    Object.assign(ctx.session.session_data, {
      active_capability: 'class_booking', service_id: 'svc-yoga', service_name: 'Yoga', _service_is_class: true,
    });
    expect(await reply(getStep(f, 'select_class_session'), 'class_session_cs-1', ctx)).toBe('select_quantity');
  });

  it('a stale cancel flag from anywhere is cleared when a real class session is picked', async () => {
    const ctx = ctxFor({ active_capability: 'class_booking', service_id: 'svc-yoga', _service_is_class: true, _action: 'cancel' });
    expect(await reply(getStep(await flow(), 'select_class_session'), 'class_session_cs-1', ctx)).toBe('select_quantity');
    expect(ctx.session.session_data._action).toBeUndefined();
  });

  it('the "Exit" recovery button on the session pick still ends the flow', async () => {
    const ctx = ctxFor({ active_capability: 'class_booking', service_id: 'svc-yoga', _service_is_class: true });
    expect(await reply(getStep(await flow(), 'select_class_session'), 'recovery_exit', ctx)).toBeNull();
  });

  it('Cancel at the summary, then a new service booking: the date pick goes on to the next step', async () => {
    const f = await flow();
    const ctx = ctxFor(serviceBooking());
    await reply(getStep(f, 'confirmation'), 'cancel', ctx);
    Object.assign(ctx.session.session_data, serviceBooking()); // the customer picks the service again from the menu
    const next = await getStep(f, 'select_date').next(ctx);
    expect(next).toBe('select_staff');
    expect(ctx.sender.sendText).not.toHaveBeenCalled(); // no "No problem!" goodbye
  });

  it.each(['create_booking', 'saved_card_prompt'])('%s: a cancel returns to the menu and clears the flag', async stepId => {
    const ctx = ctxFor({ ...serviceBooking(), _action: 'cancel' });
    expect(await getStep(await flow(), stepId).next(ctx)).toBe('select_capability');
    expect(ctx.session.session_data._action).toBeUndefined();
  });
});
