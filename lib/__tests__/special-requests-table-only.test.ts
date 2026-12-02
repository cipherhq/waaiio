/**
 * The booking "special requests" question is asked only for table and section
 * reservations, and only when the merchant has switched it on
 * (Owner 2026-11-28).
 *
 * Table and section bookings both come from the table-reservation flow, which
 * sets `_is_table_reservation: true` and hands over to the scheduling flow.
 * Every other scheduling booking (appointments, classes, services) must never
 * see the question, even with the switch on or a flow-editor "Require"
 * override on the step.
 *
 * Runs the real FlowExecutor with the real scheduling flow: the customer
 * answers the guest-names step and the executor decides the next step.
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

function buildExecutorSupabase(overrideRows: Array<Record<string, unknown>> = []) {
  const chain = (table: string): Record<string, any> => {
    const c: Record<string, any> = {};
    for (const m of ['select', 'delete', 'eq', 'neq', 'or', 'is', 'not', 'in', 'ilike', 'like', 'gt', 'gte', 'lt', 'lte', 'order', 'limit', 'range', 'insert', 'update', 'upsert']) {
      c[m] = vi.fn().mockReturnValue(c);
    }
    c.single = vi.fn().mockResolvedValue({ data: null, error: null });
    c.maybeSingle = vi.fn().mockResolvedValue({ data: null, error: null });
    const rows = table === 'bot_step_overrides' ? overrideRows : [];
    c.then = (resolve: (v: unknown) => unknown) => resolve({ data: rows, error: null, count: 0 });
    return c;
  };
  return {
    from: vi.fn((table: string) => chain(table)),
    rpc: vi.fn(async (name: string, params: Record<string, unknown>) => {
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

let bizSeq = 0;
function business(metadata: Record<string, unknown>, category = 'restaurant') {
  bizSeq += 1;
  return {
    // Unique id per test: step overrides are cached per business.
    id: `biz-sr-${bizSeq}`, name: 'Special Requests Biz', slug: 'sr-biz',
    category, flow_type: 'scheduling',
    subscription_tier: 'growth', trial_ends_at: null,
    metadata, country_code: 'NG',
  };
}

type Kind = 'table' | 'section' | 'appointment';

function sessionAtGuestNames(businessId: string, kind: Kind) {
  const seating = kind === 'appointment' ? {} : {
    _is_table_reservation: true,
    seating_resource_id: `res-${kind}`,
    seating_resource_name: kind === 'table' ? 'Table 4' : 'Rooftop section',
    _seating_capacity: 10,
  };
  return {
    id: `sess-sr-${kind}`,
    user_id: 'user-1',
    business_id: businessId,
    current_step: 'collect_guest_names',
    session_data: {
      active_capability: kind === 'appointment' ? 'scheduling' : 'table_reservation',
      capabilities: kind === 'appointment' ? ['scheduling'] : ['scheduling', 'table_reservation'],
      service_id: 'svc-1',
      service_name: kind === 'appointment' ? 'Consultation' : 'Dinner',
      date: '2026-12-05',
      time: '19:00',
      party_size: 3,
      ...seating,
      _step_history: ['select_quantity', 'collect_guest_names'],
    } as Record<string, unknown>,
    conversation_log: [],
    version: 1,
  };
}

const SR_LONG = getFlowCopy('en', 'booking.special_requests_long');
const SR_SHORT = getFlowCopy('en', 'booking.special_requests');

async function answerGuestNames(biz: ReturnType<typeof business>, kind: Kind, overrideRows: Array<Record<string, unknown>> = []) {
  const executor = new FlowExecutor(buildExecutorSupabase(overrideRows) as any, buildSender() as any, {} as any, {} as any);
  const session = sessionAtGuestNames(biz.id, kind);
  await executor.execute('+2348000000002', 'Ada, Bola, Chidi', session as any, biz as any);
  const steps = casCalls.map(call => call.p_current_step);
  const out = JSON.stringify(sent);
  return { session, steps, out, asked: session.current_step === 'special_requests' || out.includes(SR_LONG) || out.includes(SR_SHORT) };
}

beforeEach(() => {
  sent = [];
  casCalls = [];
});

describe('special requests: asked for table and section reservations when on', () => {
  for (const kind of ['table', 'section'] as const) {
    it(`${kind}: switch on → the question is asked with the merchant's options`, async () => {
      const biz = business({
        special_requests_enabled: true,
        special_request_options: [{ id: 'bday', title: 'Birthday' }],
      });
      const { session, steps, out } = await answerGuestNames(biz, kind);
      expect(steps.at(-1)).toBe('special_requests');
      expect(session.current_step).toBe('special_requests');
      expect(out).toContain(SR_SHORT);
      expect(out).toContain('req_bday');
      expect(out).toContain('req_none');
    });

    it(`${kind}: switch on, no options → the free-text question is asked`, async () => {
      const { steps, out } = await answerGuestNames(business({ special_requests_enabled: true }), kind);
      expect(steps.at(-1)).toBe('special_requests');
      expect(out).toContain(SR_LONG);
    });

    it(`${kind}: switch off → not asked`, async () => {
      const { session, asked } = await answerGuestNames(business({ special_requests_enabled: false }), kind);
      expect(asked).toBe(false);
      expect(session.session_data.special_requests).toBe('');
      expect(session.current_step).toBe('confirmation');
    });

    it(`${kind}: switch never saved → not asked`, async () => {
      const { asked } = await answerGuestNames(business({}), kind);
      expect(asked).toBe(false);
    });
  }

  it('table: the customer answer is saved for the booking', async () => {
    const biz = business({ special_requests_enabled: true, special_request_options: [{ id: 'bday', title: 'Birthday' }] });
    const { session } = await answerGuestNames(biz, 'table');
    sent = [];
    casCalls = [];
    const executor = new FlowExecutor(buildExecutorSupabase() as any, buildSender() as any, {} as any, {} as any);
    await executor.execute('+2348000000002', 'req_bday', session as any, biz as any);
    expect(session.session_data.special_requests).toBe('Birthday');
    expect(session.current_step).not.toBe('special_requests');
  });
});

describe('special requests: never asked for other bookings', () => {
  it.each([
    ['switch on', { special_requests_enabled: true, special_request_options: [{ id: 'x', title: 'Window seat' }] }],
    ['legacy require flag', { require_special_requests: true }],
  ])('appointment, %s → not asked', async (_label, metadata) => {
    const { session, asked, steps } = await answerGuestNames(business(metadata, 'salon'), 'appointment');
    expect(asked).toBe(false);
    expect(steps).not.toContain('special_requests');
    expect(session.session_data.special_requests).toBe('');
  });

  it('appointment with a flow-editor "Require" override on the step → not asked', async () => {
    const rows = [{ step_id: 'special_requests', action: 'require', custom_prompt: null, custom_options: null, branch_conditions: null }];
    const { asked, steps } = await answerGuestNames(business({ special_requests_enabled: true }, 'salon'), 'appointment', rows);
    expect(asked).toBe(false);
    expect(steps).not.toContain('special_requests');
  });

  it('appointment: an answer left in the session from an earlier booking is cleared', async () => {
    const biz = business({ special_requests_enabled: true }, 'salon');
    const executor = new FlowExecutor(buildExecutorSupabase() as any, buildSender() as any, {} as any, {} as any);
    const session = sessionAtGuestNames(biz.id, 'appointment');
    session.session_data.special_requests = 'Birthday';
    await executor.execute('+2348000000002', 'Ada, Bola, Chidi', session as any, biz as any);
    expect(session.session_data.special_requests).toBe('');
  });

  it('table with a "Require" override still asks (merchant forced it on)', async () => {
    const rows = [{ step_id: 'special_requests', action: 'require', custom_prompt: null, custom_options: null, branch_conditions: null }];
    const { steps } = await answerGuestNames(business({}), 'table', rows);
    expect(steps.at(-1)).toBe('special_requests');
  });
});
