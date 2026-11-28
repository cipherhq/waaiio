/**
 * #1180 reschedule (Owner Q7 "Ask and save new", Q9 "Clear it").
 *
 * 1. Starting a reschedule from "my bookings" clears question progress left in
 *    the session and takes the booking type from the booking row (S6, F10a).
 * 2. The real FlowExecutor then asks the questions for that type; the answers
 *    replace the saved set only after reschedule_booking_atomic succeeds
 *    (F10b, F10c, S15). Nothing asked → old answers kept. Failures write
 *    nothing (F10d), and a failed answer save keeps the new time (F10g).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { FlowExecutor } from '@/lib/bot/flows/executor';
import { handleModifyBooking } from '@/lib/bot/handlers/my-bookings';

vi.mock('@sentry/nextjs', () => ({ captureMessage: vi.fn(), captureException: vi.fn() }));

const QUESTIONS = [
  { id: 'q_all', question: 'Asked for every booking?', required: false },
  { id: 'q_appt', question: 'Appointments only?', required: false, applies_to: ['appointment'] },
  { id: 'q_cls', question: 'Classes only?', required: true, applies_to: ['class_booking'] },
  { id: 'q_tbl', question: 'Tables only?', required: true, applies_to: ['table_reservation'] },
];
const OLD_META = { duration_minutes: 60, scheduling_authority_604: { v: 1 }, custom_answers: { q_all: 'old all', q_gone: 'old deleted' } };

type Write = { table: string; payload: Record<string, unknown> };
let writes: Write[] = [];
let rpcCalls: Array<{ name: string; params: Record<string, unknown> }> = [];
let sent: string[] = [];

interface DbOptions {
  bookingRow?: Record<string, unknown> | null;
  reschedule?: { data: unknown; error: unknown };
  metadataUpdateError?: { message: string } | null;
  overrideRows?: Array<Record<string, unknown>>;
}

function buildDb(opts: DbOptions = {}) {
  const chain = (table: string): Record<string, any> => {
    const c: Record<string, any> = {};
    let cols = '';
    let isUpdate = false;
    for (const m of ['delete', 'eq', 'neq', 'or', 'is', 'not', 'in', 'ilike', 'like', 'gt', 'gte', 'lt', 'lte', 'order', 'limit', 'range', 'insert', 'upsert']) {
      c[m] = vi.fn().mockReturnValue(c);
    }
    c.select = vi.fn((s?: string) => { cols = s || cols; return c; });
    c.update = vi.fn((payload: Record<string, unknown>) => { isUpdate = true; writes.push({ table, payload }); return c; });
    const one = () => {
      if (table === 'bookings' && cols.includes('updated_at')) return { data: { metadata: OLD_META, updated_at: 't1' }, error: null };
      if (table === 'bookings' && cols.includes('appointment_id')) return { data: opts.bookingRow ?? null, error: null };
      if (table === 'businesses' && cols.includes('operating_hours')) return { data: { id: 'biz-r', name: 'Resched Biz', metadata: { pre_booking_questions: QUESTIONS } }, error: null };
      return { data: null, error: null };
    };
    c.single = vi.fn(async () => one());
    c.maybeSingle = vi.fn(async () => one());
    c.then = (resolve: (v: unknown) => unknown) => {
      if (table === 'bookings' && isUpdate) {
        const err = opts.metadataUpdateError ?? null;
        return resolve({ data: err ? null : [{ id: 'bk-1' }], error: err });
      }
      const rows = table === 'bot_step_overrides' ? (opts.overrideRows || []) : [];
      return resolve({ data: rows, error: null, count: 0 });
    };
    return c;
  };
  return {
    from: vi.fn((table: string) => chain(table)),
    rpc: vi.fn(async (name: string, params: Record<string, unknown>) => {
      rpcCalls.push({ name, params });
      if (name === 'update_session_cas') return { data: { success: true, version: rpcCalls.length + 1 }, error: null };
      if (name === 'reschedule_booking_atomic') return opts.reschedule ?? { data: { rescheduled: true }, error: null };
      return { data: null, error: null };
    }),
  };
}

function buildSender() {
  const rec = vi.fn(async (p: Record<string, unknown>) => { sent.push(JSON.stringify(p)); return {}; });
  return { sendText: rec, sendButtons: rec, sendList: rec, sendDocument: vi.fn(), sendImage: vi.fn(), markAsRead: vi.fn() };
}

let bizSeq = 0;
function business() {
  bizSeq += 1;
  return {
    id: `biz-r-${bizSeq}`, name: 'Resched Biz', slug: 'r-biz', category: 'salon', flow_type: 'scheduling',
    subscription_tier: 'growth', trial_ends_at: null, country_code: 'NG',
    metadata: { pre_booking_questions: QUESTIONS },
  };
}

beforeEach(() => { writes = []; rpcCalls = []; sent = []; });

// ── 1. Reschedule start (my-bookings handler) ──

async function startReschedule(bookingRow: Record<string, unknown>, sessionData: Record<string, unknown> = {}) {
  const db = buildDb({ bookingRow });
  const session = {
    id: 'sess-r', user_id: 'user-1', business_id: 'biz-r', current_step: 'modify_booking', version: 1,
    session_data: { selected_booking_id: 'bk-1', ...sessionData },
  };
  const executor = { execute: vi.fn().mockResolvedValue(undefined) };
  const texts: string[] = [];
  await handleModifyBooking(db as any, buildSender() as any, async (_to, t) => { texts.push(t); }, executor as any, session as any, '+2348000000004', 'reschedule_booking');
  const cas = rpcCalls.find(c => c.name === 'update_session_cas');
  return { session, cas, texts, executor };
}

const ROW = { id: 'bk-1', business_id: 'biz-r', service_id: 'svc-1', party_size: 2, status: 'confirmed', flow_type: 'scheduling' };

describe('#1180 F10a/S6: reschedule start', () => {
  it('clears question progress from the session before restarting', async () => {
    const { cas } = await startReschedule(
      { ...ROW, appointment_id: null, class_session_id: null, services: { id: 'svc-1', name: 'Cut', price: 0, deposit_amount: 0, is_class: false } },
      { _pbq_index: 3, _pbq_answers: { q_all: 'from an earlier booking' }, _pbq_asked: true },
    );
    const data = cas!.params.p_session_data as Record<string, unknown>;
    expect(data._pbq_index).toBeUndefined();
    expect(data._pbq_answers).toBeUndefined();
    expect(data._pbq_asked).toBeUndefined();
    expect(data._reschedule_booking_id).toBe('bk-1');
    expect(cas!.params.p_current_step).toBe('select_date');
  });

  it.each([
    ['service', { appointment_id: null, class_session_id: null, services: { id: 'svc-1', name: 'Cut', price: 0, deposit_amount: 0, is_class: false } }, 'scheduling'],
    ['class session', { appointment_id: null, class_session_id: 'cs-1', services: { id: 'svc-1', name: 'Yoga', price: 0, deposit_amount: 0, is_class: true } }, 'class_booking'],
    ['class service without a session', { appointment_id: null, class_session_id: null, services: { id: 'svc-1', name: 'Yoga', price: 0, deposit_amount: 0, is_class: true } }, 'class_booking'],
    ['appointment', { service_id: null, appointment_id: 'ap-1', class_session_id: null, services: null }, 'appointment'],
    ['appointment that was deleted', { service_id: null, appointment_id: null, class_session_id: null, services: null }, 'scheduling'],
  ])('booking type from the row: %s', async (_label, extra, expected) => {
    const { cas } = await startReschedule({ ...ROW, ...extra });
    expect((cas!.params.p_session_data as Record<string, unknown>)._pbq_booking_type).toBe(expected);
  });

  it('loads the fields it needs from the booking (appointment_id, class_session_id, services.is_class)', async () => {
    const db = buildDb({ bookingRow: { ...ROW, appointment_id: null, class_session_id: null, services: null } });
    const session = { id: 's', user_id: 'u', current_step: 'x', version: 1, session_data: { selected_booking_id: 'bk-1' } };
    await handleModifyBooking(db as any, buildSender() as any, async () => {}, { execute: vi.fn() } as any, session as any, '+234', 'reschedule_booking');
    const selects = db.from.mock.results.map(r => (r.value.select as any).mock.calls.map((c: unknown[]) => c[0])).flat();
    const bookingSelect = selects.find((s: string) => s?.includes('appointment_id'));
    expect(bookingSelect).toContain('class_session_id');
    expect(bookingSelect).toContain('is_class');
  });

  it('F10e: table reservations are still refused', async () => {
    const { cas, texts } = await startReschedule({ ...ROW, flow_type: 'table_reservation', appointment_id: null, class_session_id: null, services: null });
    expect(cas).toBeUndefined();
    expect(texts.join(' ')).toContain('Table reservations cannot be rescheduled');
  });
});

// ── 2. Questions and the save (real executor) ──

function rescheduleSession(bizId: string, type: string, extra: Record<string, unknown> = {}) {
  return {
    id: 'sess-r2', user_id: 'user-1', business_id: bizId, current_step: 'collect_guest_names', version: 1,
    conversation_log: [],
    session_data: {
      active_capability: 'scheduling', capabilities: ['scheduling'],
      _reschedule_booking_id: 'bk-1', _pbq_booking_type: type,
      service_id: 'svc-1', service_name: 'Cut', date: '2026-12-09', time: '11:00', party_size: 2,
      _step_history: ['select_quantity', 'collect_guest_names'],
      ...extra,
    } as Record<string, unknown>,
  };
}

async function run(db: ReturnType<typeof buildDb>, biz: ReturnType<typeof business>, session: ReturnType<typeof rescheduleSession>, input: string) {
  const executor = new FlowExecutor(db as any, buildSender() as any, {} as any, {} as any);
  await executor.execute('+2348000000004', input, session as any, biz as any);
}

/** Answers the guest-names step, then each question with the given replies. */
async function answerQuestions(db: ReturnType<typeof buildDb>, biz: ReturnType<typeof business>, session: ReturnType<typeof rescheduleSession>, replies: string[]) {
  await run(db, biz, session, 'Ada, Bola');
  const asked: string[] = [];
  for (const reply of replies) {
    if (session.current_step !== 'pre_booking_questions') break;
    const last = sent.at(-1) || '';
    asked.push((last.match(/📋 ([^"\\(]+)/)?.[1] || '').trim());
    await run(db, biz, session, reply);
  }
  return asked;
}

/** create_booking with the reschedule set: the executor shows its prompt, which saves. */
async function confirmReschedule(db: ReturnType<typeof buildDb>, biz: ReturnType<typeof business>, session: ReturnType<typeof rescheduleSession>) {
  session.current_step = 'create_booking';
  sent = [];
  await run(db, biz, session, '');
}

const answerWrites = () => writes.filter(w => w.table === 'bookings' && 'metadata' in w.payload);

describe('#1180 F10b/F10c/S15: questions asked and the answers replaced', () => {
  it('appointment: only its questions are asked, and the new set replaces the old one', async () => {
    const db = buildDb();
    const biz = business();
    const session = rescheduleSession(biz.id, 'appointment');
    const asked = await answerQuestions(db, biz, session, ['new all', 'new appt']);
    expect(asked).toEqual(['Asked for every booking?', 'Appointments only?']);
    expect(answerWrites()).toEqual([]); // nothing saved while answering
    await confirmReschedule(db, biz, session);
    expect(rpcCalls.some(c => c.name === 'reschedule_booking_atomic')).toBe(true);
    const [w] = answerWrites();
    // Merged into metadata: other keys kept; custom_answers replaced as a whole (q_gone dropped).
    expect(w.payload.metadata).toEqual({ ...OLD_META, custom_answers: { q_all: 'new all', q_appt: 'new appt' } });
    expect(sent.join(' ')).toContain('Booking Rescheduled');
  });

  it('class: class questions are asked (type from the row, not session flags)', async () => {
    const db = buildDb();
    const biz = business();
    const session = rescheduleSession(biz.id, 'class_booking');
    const asked = await answerQuestions(db, biz, session, ['pbq_skip', 'mat please']);
    expect(asked).toEqual(['Asked for every booking?', 'Classes only?']);
    await confirmReschedule(db, biz, session);
    expect(answerWrites()[0].payload.metadata).toEqual({ ...OLD_META, custom_answers: { q_cls: 'mat please' } });
  });

  it('Q9: asked and every question skipped → the old answers are cleared', async () => {
    const db = buildDb();
    const biz = business();
    const session = rescheduleSession(biz.id, 'appointment');
    await answerQuestions(db, biz, session, ['pbq_skip', 'skip']);
    expect(session.session_data._pbq_asked).toBe(true);
    await confirmReschedule(db, biz, session);
    expect(answerWrites()[0].payload.metadata).toEqual({ ...OLD_META, custom_answers: {} });
  });

  it('nothing applies → nothing asked → the old answers stay (no metadata write)', async () => {
    const db = buildDb();
    const biz = { ...business(), metadata: { pre_booking_questions: [QUESTIONS[3]] } }; // tables only
    const session = rescheduleSession(biz.id, 'scheduling');
    const asked = await answerQuestions(db, biz, session, ['x']);
    expect(asked).toEqual([]);
    expect(session.session_data._pbq_asked).toBeUndefined();
    await confirmReschedule(db, biz, session);
    expect(rpcCalls.some(c => c.name === 'reschedule_booking_atomic')).toBe(true);
    expect(answerWrites()).toEqual([]);
  });

  it('S9: a "Require" row on the step with nothing applicable does not stall the reschedule', async () => {
    const db = buildDb({ overrideRows: [{ step_id: 'pre_booking_questions', action: 'require', custom_prompt: null, custom_options: null, branch_conditions: null }] });
    const biz = { ...business(), metadata: { pre_booking_questions: [QUESTIONS[3]] } };
    const session = rescheduleSession(biz.id, 'scheduling');
    await run(db, biz, session, 'Ada, Bola');
    expect(session.current_step).not.toBe('pre_booking_questions');
  });
});

describe('#1180 F10d/F10g/S15: failures', () => {
  it.each([
    ['slot taken', { data: { rescheduled: false, reason: 'slot_full' }, error: null }],
    ['function error', { data: null, error: { message: 'boom' } }],
  ])('%s → nothing written, old answers kept', async (_label, reschedule) => {
    const db = buildDb({ reschedule });
    const biz = business();
    const session = rescheduleSession(biz.id, 'appointment');
    await answerQuestions(db, biz, session, ['new all', 'new appt']);
    await confirmReschedule(db, biz, session);
    expect(answerWrites()).toEqual([]);
    expect(sent.join(' ')).not.toContain('Booking Rescheduled');
  });

  it.each(['cancel', 'exit', 'start over'])('customer types %j mid-questions → session ends, nothing rescheduled or written', async word => {
    const db = buildDb();
    const biz = business();
    const session = rescheduleSession(biz.id, 'appointment');
    await answerQuestions(db, biz, session, ['new all']); // first question answered, second still open
    expect(session.current_step).toBe('pre_booking_questions');
    await run(db, biz, session, word);
    // The real executor's escape hatch ends the flow before create_booking.
    expect(session.current_step).not.toBe('create_booking');
    expect(rpcCalls.some(c => c.name === 'reschedule_booking_atomic')).toBe(false);
    expect(answerWrites()).toEqual([]);
  });

  it('answers stay in the session until the reschedule is saved (so a timed-out session writes nothing)', async () => {
    // Timeout is not simulated: a timed-out session never reaches create_booking,
    // the only place the answers are written (code trace, scheduling.flow.ts reschedule branch).
    const db = buildDb();
    const biz = business();
    const session = rescheduleSession(biz.id, 'appointment');
    await answerQuestions(db, biz, session, ['new all', 'new appt']);
    expect(answerWrites()).toEqual([]);
    expect(rpcCalls.some(c => c.name === 'reschedule_booking_atomic')).toBe(false);
  });

  it('F10g: the answer save fails after the new time is saved → the new time stands, no throw', async () => {
    const db = buildDb({ metadataUpdateError: { message: 'write failed' } });
    const biz = business();
    const session = rescheduleSession(biz.id, 'appointment');
    await answerQuestions(db, biz, session, ['new all', 'new appt']);
    await confirmReschedule(db, biz, session);
    expect(rpcCalls.some(c => c.name === 'reschedule_booking_atomic')).toBe(true);
    expect(sent.join(' ')).toContain('Booking Rescheduled');
  });
});
