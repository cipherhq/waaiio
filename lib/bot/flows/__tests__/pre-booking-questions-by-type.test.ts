/**
 * #1180: pre-booking questions are asked only for the booking types they apply
 * to (Services, Classes, Appointments, Tables & Sections).
 *
 * Runs the real FlowExecutor with the real scheduling flow: the customer
 * answers the guest-names step, then each question, and the executor decides
 * every next step (skipIf / prompt / validate / next / step overrides).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { FlowExecutor } from '@/lib/bot/flows/executor';

vi.mock('@sentry/nextjs', () => ({
  captureMessage: vi.fn(),
  captureException: vi.fn(),
}));

type Sent = { kind: string; payload: Record<string, unknown> };
let sent: Sent[] = [];
let casSteps: string[] = [];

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
        casSteps.push(params.p_current_step as string);
        return { data: { success: true, version: casSteps.length + 1 }, error: null };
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

const QUESTIONS = [
  { id: 'q_all', question: 'Asked for every booking?', required: true },
  { id: 'q_svc_cls', question: 'Services and classes only?', required: false, applies_to: ['scheduling', 'class_booking'] },
  { id: 'q_appt', question: 'Appointments only?', required: true, applies_to: ['appointment'] },
  { id: 'q_tbl', question: 'Tables only?', required: false, applies_to: ['table_reservation'] },
  { id: 'q_cls', question: 'Classes only?', required: true, applies_to: ['class_booking'] },
];

let bizSeq = 0;
function business(questions: unknown) {
  bizSeq += 1;
  return {
    // Unique id per test: step overrides are cached per business.
    id: `biz-pbqt-${bizSeq}`, name: 'Questions Biz', slug: 'q-biz',
    category: 'salon', flow_type: 'scheduling',
    subscription_tier: 'growth', trial_ends_at: null,
    metadata: { pre_booking_questions: questions }, country_code: 'NG',
  };
}

/** Any question text from QUESTIONS, as the customer would see it. */
const QUESTION_TEXT = /📋 (Asked for every|Services and classes|Appointments only|Tables only|Classes only)/;

type Kind = 'service' | 'class' | 'appointment' | 'table';

const FLAGS: Record<Kind, Record<string, unknown>> = {
  service: { active_capability: 'scheduling' },
  // Class bookings run as scheduling with the class flag (scheduling.flow.ts select_service).
  class: { active_capability: 'class_booking', _service_is_class: true, _class_session_id: 'cs-1' },
  appointment: { active_capability: 'appointment', _is_appointment: true },
  table: { active_capability: 'table_reservation', _is_table_reservation: true, seating_resource_id: 'res-1', seating_resource_name: 'Table 4', _seating_capacity: 10 },
};

function sessionAtGuestNames(businessId: string, kind: Kind, extra: Record<string, unknown> = {}) {
  return {
    id: `sess-pbqt-${kind}`,
    user_id: 'user-1',
    business_id: businessId,
    current_step: 'collect_guest_names',
    session_data: {
      capabilities: ['scheduling', 'class_booking', 'appointment', 'table_reservation'],
      service_id: 'svc-1',
      service_name: 'Thing',
      date: '2026-12-05',
      time: '10:00',
      party_size: 2,
      ...FLAGS[kind],
      ...extra,
      _step_history: ['select_quantity', 'collect_guest_names'],
    } as Record<string, unknown>,
    conversation_log: [],
    version: 1,
  };
}

type Biz = ReturnType<typeof business>;
type Session = ReturnType<typeof sessionAtGuestNames>;

async function send(biz: Biz, session: Session, input: string, overrideRows: Array<Record<string, unknown>> = []) {
  sent = [];
  casSteps = [];
  const executor = new FlowExecutor(buildExecutorSupabase(overrideRows) as any, buildSender() as any, {} as any, {} as any);
  await executor.execute('+2348000000003', input, session as any, biz as any);
  return JSON.stringify(sent);
}

/** Answers every question shown, recording the bodies the customer saw. */
async function answerAll(biz: Biz, session: Session) {
  const seen: string[] = [];
  let out = await send(biz, session, 'Ada, Bola');
  for (let guard = 0; guard < 6 && session.current_step === 'pre_booking_questions'; guard++) {
    const m = out.match(/📋 ([^"\\]+)/);
    seen.push(m ? m[1] : '');
    out = await send(biz, session, `answer ${guard + 1}`);
  }
  return seen;
}

beforeEach(() => {
  sent = [];
  casSteps = [];
});

describe('#1180 F7: only the questions for this booking type are asked, counted among themselves', () => {
  it.each([
    ['service', ['Asked for every booking? (1/2)', 'Services and classes only? (2/2)'], { q_all: 'answer 1', q_svc_cls: 'answer 2' }],
    ['class', ['Asked for every booking? (1/3)', 'Services and classes only? (2/3)', 'Classes only? (3/3)'], { q_all: 'answer 1', q_svc_cls: 'answer 2', q_cls: 'answer 3' }],
    ['appointment', ['Asked for every booking? (1/2)', 'Appointments only? (2/2)'], { q_all: 'answer 1', q_appt: 'answer 2' }],
    ['table', ['Asked for every booking? (1/2)', 'Tables only? (2/2)'], { q_all: 'answer 1', q_tbl: 'answer 2' }],
  ] as const)('%s', async (kind, expectedPrompts, expectedAnswers) => {
    const biz = business(QUESTIONS);
    const session = sessionAtGuestNames(biz.id, kind);
    const seen = await answerAll(biz, session);
    expect(seen).toEqual(expectedPrompts);
    expect(session.session_data._pbq_answers).toEqual(expectedAnswers);
    expect(session.current_step).not.toBe('pre_booking_questions');
  });

  it('questions saved before #1180 (no applies_to) are asked for every type', async () => {
    const legacy = [{ id: 'q1', question: 'Anything we should know?', required: true }];
    for (const kind of ['service', 'class', 'appointment', 'table'] as const) {
      const biz = business(legacy);
      const session = sessionAtGuestNames(biz.id, kind);
      expect(await answerAll(biz, session)).toEqual(['Anything we should know?']);
    }
  });
});

describe('#1180 F8/S9: no question applies → straight on, no extra message', () => {
  const onlyTables = [{ id: 'q_tbl', question: 'Tables only?', required: true, applies_to: ['table_reservation'] }];

  it('appointment with only a tables question: the step is never opened', async () => {
    const biz = business(onlyTables);
    const session = sessionAtGuestNames(biz.id, 'appointment');
    const out = await send(biz, session, 'Ada, Bola');
    expect(casSteps).not.toContain('pre_booking_questions');
    expect(session.current_step).not.toBe('pre_booking_questions');
    expect(out).not.toMatch(QUESTION_TEXT);
    expect(session.session_data._pbq_answers).toBeUndefined();
  });

  it('a flow-editor "Require" row on the step cannot stall the customer when nothing applies', async () => {
    const rows = [{ step_id: 'pre_booking_questions', action: 'require', custom_prompt: null, custom_options: null, branch_conditions: null }];
    const biz = business(onlyTables);
    const session = sessionAtGuestNames(biz.id, 'service');
    const out = await send(biz, session, 'Ada, Bola', rows);
    expect(casSteps).not.toContain('pre_booking_questions');
    expect(session.current_step).not.toBe('pre_booking_questions');
    expect(out).not.toMatch(QUESTION_TEXT);
  });

  it('table with special requests off and no table question: goes past the questions', async () => {
    const biz = business([{ id: 'q_appt', question: 'Appointments only?', applies_to: ['appointment'] }]);
    const session = sessionAtGuestNames(biz.id, 'table');
    const out = await send(biz, session, 'Ada, Bola');
    expect(casSteps).not.toContain('pre_booking_questions');
    expect(out).not.toMatch(QUESTION_TEXT);
  });

  it('a "Require" row still asks when a question applies (unchanged)', async () => {
    const rows = [{ step_id: 'pre_booking_questions', action: 'require', custom_prompt: null, custom_options: null, branch_conditions: null }];
    const biz = business(QUESTIONS);
    const session = sessionAtGuestNames(biz.id, 'appointment');
    const out = await send(biz, session, 'Ada, Bola', rows);
    expect(session.current_step).toBe('pre_booking_questions');
    expect(out).toContain('Asked for every booking? (1/2)');
  });
});

describe('#1180 F9: required blocks, optional can be skipped, non-applicable never blocks', () => {
  it('a required question that applies blocks a blank or "skip" reply', async () => {
    const biz = business(QUESTIONS);
    const session = sessionAtGuestNames(biz.id, 'appointment');
    await send(biz, session, 'Ada, Bola');
    await send(biz, session, 'answer 1'); // q_all
    expect(session.session_data._pbq_index).toBe(1);
    const out = await send(biz, session, 'skip'); // q_appt is required
    expect(out).toContain('Please answer this question to continue.');
    expect(session.current_step).toBe('pre_booking_questions');
    expect(session.session_data._pbq_index).toBe(1);
  });

  it('an optional question that applies offers Skip, and skipping stores nothing', async () => {
    const biz = business(QUESTIONS);
    const session = sessionAtGuestNames(biz.id, 'service');
    await send(biz, session, 'Ada, Bola');
    const out = await send(biz, session, 'answer 1');
    expect(out).toContain('pbq_skip');
    await send(biz, session, 'pbq_skip');
    expect(session.session_data._pbq_answers).toEqual({ q_all: 'answer 1' });
    expect(session.current_step).not.toBe('pre_booking_questions');
  });

  it('required questions for other types never block (service with required appointment/class questions)', async () => {
    const biz = business(QUESTIONS);
    const session = sessionAtGuestNames(biz.id, 'service');
    await send(biz, session, 'Ada, Bola');
    await send(biz, session, 'answer 1');
    await send(biz, session, 'pbq_skip');
    expect(session.current_step).not.toBe('pre_booking_questions');
    expect(Object.keys(session.session_data._pbq_answers as object)).not.toContain('q_appt');
    expect(Object.keys(session.session_data._pbq_answers as object)).not.toContain('q_cls');
  });

  it('S6: an old Skip tap arriving after the last question does not shift answers', async () => {
    const biz = business(QUESTIONS);
    const session = sessionAtGuestNames(biz.id, 'service');
    await answerAll(biz, session);
    const before = { ...(session.session_data._pbq_answers as object) };
    // The step's validate with the index past the list is a no-op.
    const { schedulingFlow } = await import('@/lib/bot/flows/scheduling.flow');
    const step = schedulingFlow.steps.find(s => s.id === 'pre_booking_questions')!;
    const ctx = { business: biz, session, copyLang: 'en' } as any;
    expect(await step.validate!('pbq_skip', ctx)).toEqual({ valid: true, data: {} });
    expect(await step.skipIf!(ctx)).toBe(true);
    expect(session.session_data._pbq_answers).toEqual(before);
  });
});
