/**
 * #1180 F12: the owner's new-booking alert shows only answers actually given,
 * so it has no line for a question that does not apply to the booking's type.
 *
 * Phase 1 runs the real FlowExecutor + real scheduling flow through the
 * questions (appointment booking). Phase 2 runs the real create_booking step
 * on that session (harness from intake-create-booking-963) and checks what
 * notifyOwnerNewBooking receives.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlowContext } from '@/lib/bot/flows/types';
import { getStep } from '@/lib/bot/flows/__tests__/helpers';

vi.mock('@sentry/nextjs', () => ({ captureMessage: vi.fn(), captureException: vi.fn() }));
vi.mock('@/lib/bot/transaction-followups', () => ({
  startTransactionFollowup: vi.fn().mockResolvedValue(undefined),
  releaseTransactionFollowupAfterConfirmation: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/payments/transaction-followup', () => ({ resumePaidTransactionFollowup: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/lib/intake/send', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/intake/send')>()),
  linkIntakeToBooking: vi.fn(async () => undefined),
  deliverAfterBookingIntake: vi.fn(async () => ({ status: 'skipped', reason: 'no_after_intake' })),
  syncIntakeExpiry: vi.fn(async () => undefined),
}));

const QUESTIONS = [
  { id: 'q_all', question: 'Anything we should know?', required: true },
  { id: 'q_tbl', question: 'Which table area?', required: true, applies_to: ['table_reservation'] },
  { id: 'q_appt', question: 'Bring past records?', required: false, applies_to: ['appointment'] },
];
const DAY = '2026-11-07';
const COMMITTED = {
  id: 'bk-new', status: 'confirmed', service_id: null, appointment_id: 'ap-1', party_size: 2, date: DAY, time: '10:00:00',
  class_session_id: null, staff_id: null, total_amount: 0, deposit_amount: 0,
};

function mockDb() {
  const from = vi.fn((table: string) => {
    const chain: Record<string, unknown> = {};
    for (const m of ['select', 'insert', 'update', 'delete', 'eq', 'neq', 'or', 'in', 'is', 'not', 'gt', 'gte', 'lt', 'lte', 'order', 'limit', 'range', 'upsert', 'ilike', 'like']) {
      chain[m] = vi.fn(() => chain);
    }
    chain.single = vi.fn(async () => ({ data: table === 'bookings' ? COMMITTED : null, error: null }));
    chain.maybeSingle = vi.fn(async () => ({ data: null, error: null }));
    chain.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null, count: 0 }).then(resolve);
    return chain;
  });
  let version = 1;
  const rpc = vi.fn((name: string) => {
    if (name === 'update_session_cas') return Promise.resolve({ data: { success: true, version: ++version }, error: null });
    if (name === 'book_slot_authoritative_604') {
      return { single: async () => ({ data: { booking_id: 'bk-new', reference_code: 'REF1180', slot_available: true }, error: null }) };
    }
    return Promise.resolve({ data: null, error: null });
  });
  return { from, rpc };
}

const business = {
  id: 'biz-1180', name: 'Healing Labs', slug: 'healing', category: 'salon' as never,
  flow_type: 'scheduling' as never, subscription_tier: 'growth', trial_ends_at: '',
  country_code: 'NG', operating_hours: {}, metadata: { require_terms_before_payment: false, pre_booking_questions: QUESTIONS },
};

beforeAll(async () => { await import('@/lib/bot/flows/registry'); }, 60_000);
beforeEach(async () => {
  vi.clearAllMocks();
  vi.spyOn(await import('@/lib/capabilities/service'), 'getEnabledCapabilities').mockResolvedValue(['scheduling', 'appointment', 'table_reservation'] as never);
  vi.spyOn(await import('@/lib/tier-limits'), 'checkTierLimit').mockResolvedValue({ allowed: true } as never);
  vi.spyOn(await import('@/lib/bot/flows/shared/capability-guard'), 'requireCurrentCapability').mockResolvedValue({ allowed: true } as never);
  vi.spyOn(await import('@/lib/integrations/google-calendar'), 'syncBookingToCalendar').mockResolvedValue(undefined as never);
  vi.spyOn(await import('@/lib/bot/automation/rules-engine'), 'evaluateRules').mockResolvedValue(undefined as never);
  vi.spyOn(await import('@/lib/bot/automation/sequence-service'), 'triggerSequences').mockResolvedValue(undefined as never);
  vi.spyOn(await import('@/lib/bot/flows/shared/notifications'), 'createNotification').mockResolvedValue(undefined as never);
  vi.spyOn(await import('@/lib/bot/flows/shared/notify-owner'), 'notifyOwnerNewBooking').mockResolvedValue(undefined as never);
  vi.spyOn(await import('@/lib/bot/flows/shared/post-completion'), 'handlePostCompletion').mockResolvedValue(undefined as never);
  const { savedPaymentAdapter } = await import('@/lib/payments/saved-payment-adapter');
  vi.spyOn(savedPaymentAdapter, 'getSavedMethods').mockResolvedValue([]);
});
afterEach(() => { vi.restoreAllMocks(); });

describe('#1180 F12: owner alert lists only the answers that apply', () => {
  it('appointment booking: no line for the tables-only question', async () => {
    const { FlowExecutor } = await import('@/lib/bot/flows/executor');
    const sender = { sendText: vi.fn(async () => ({})), sendButtons: vi.fn(async () => ({})), sendList: vi.fn(async () => ({})), sendDocument: vi.fn(), sendImage: vi.fn(), markAsRead: vi.fn() };
    const session = {
      id: 'sess-1180', user_id: 'user-1', business_id: business.id, current_step: 'collect_guest_names', version: 1, conversation_log: [],
      session_data: {
        _inbound_channel_id: 'channel-1180', first_name: 'Ada', last_name: 'Obi', active_capability: 'appointment', capabilities: ['scheduling', 'appointment', 'table_reservation'], _is_appointment: true,
        service_id: 'ap-1', service_name: 'Consultation', service_price: 0, service_deposit: 0,
        service_duration: 30, _service_max_capacity: 2, _service_buffer_minutes: 0, _service_available_days: [], _service_requires_staff: false,
        date: DAY, time: '10:00', party_size: 2, _step_history: ['select_quantity', 'collect_guest_names'],
      } as Record<string, unknown>,
    };

    // Phase 1: real executor through guest names and the questions that apply.
    const executor = new FlowExecutor(mockDb() as never, sender as never, {} as never, {} as never);
    await executor.execute('+2348000000005', 'Ada, Bola', session as never, business as never);
    expect(session.current_step).toBe('pre_booking_questions');
    await executor.execute('+2348000000005', 'Allergic to latex', session as never, business as never);
    await executor.execute('+2348000000005', 'Yes, two files', session as never, business as never);
    expect(session.current_step).not.toBe('pre_booking_questions');
    expect(session.session_data._pbq_answers).toEqual({ q_all: 'Allergic to latex', q_appt: 'Yes, two files' });

    // Phase 2: real create_booking on the same session.
    const { schedulingFlow } = await import('@/lib/bot/flows/scheduling.flow');
    const create = getStep(schedulingFlow, 'create_booking');
    const ctx: FlowContext = {
      supabase: mockDb() as never, sender: sender as never,
      standalone: { getBotTemplates: vi.fn(async () => ({})), checkTierLimits: vi.fn(async () => ({ allowed: true })), fillTemplate: vi.fn((t: string) => t) } as never,
      intelligence: { resetAbuse: vi.fn() } as never,
      t: async (s: string) => s, copyLang: 'en', from: '+2348000000005',
      session: { ...session, current_step: 'create_booking', session_data: { ...session.session_data, _action: 'confirm' } } as never,
      business: business as never,
    };
    await create.prompt(ctx);

    const notify = await import('@/lib/bot/flows/shared/notify-owner');
    expect(notify.notifyOwnerNewBooking).toHaveBeenCalledTimes(1);
    const arg = vi.mocked(notify.notifyOwnerNewBooking).mock.calls[0][0] as { preBookingAnswers: Array<{ label: string; answer: string }> };
    expect(arg.preBookingAnswers).toEqual([
      { label: 'Anything we should know?', answer: 'Allergic to latex' },
      { label: 'Bring past records?', answer: 'Yes, two files' },
    ]);
    expect(arg.preBookingAnswers.map(l => l.label)).not.toContain('Which table area?');
  });
});
