/**
 * #1791 (Reviewer B, B1): after a Cancel, the next booking in the same chat is a NEW booking.
 *
 * Cancel at create_booking (or at the saved-card prompt) returns to the menu. The session used to keep
 * the cancelled booking's booking_id and reference_code, so a later create_booking took the
 * "reuse existing booking" path (isNewBooking = false) and set up payment against the cancelled id.
 * The cancel now resets the session as the menu button does (repeatSessionData).
 *
 * Real create_booking / saved_card_prompt steps with a mock database (harness from intake-create-booking-963).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const completionFollowup = vi.hoisted(() => ({
  start: vi.fn().mockResolvedValue(undefined),
  release: vi.fn().mockResolvedValue(undefined),
  resume: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/bot/transaction-followups', () => ({
  startTransactionFollowup: completionFollowup.start,
  releaseTransactionFollowupAfterConfirmation: completionFollowup.release,
}));
vi.mock('@/lib/payments/transaction-followup', () => ({ resumePaidTransactionFollowup: completionFollowup.resume }));
const payment = vi.hoisted(() => ({ init: vi.fn(async () => null) }));
vi.mock('@/lib/bot/flows/shared/payment', () => ({ initializePayment: payment.init }));
vi.mock('@sentry/nextjs', () => ({ captureMessage: vi.fn(), captureException: vi.fn() }));

import type { FlowContext } from '@/lib/bot/flows/types';
import { getStep } from '@/lib/bot/flows/__tests__/helpers';

const DATE = '2026-11-07';
const OLD = { booking_id: 'bk-old', reference_code: 'OLD1' };
const CANCELLED_TRANSACTION = {
  ...OLD,
  payment_reference: 'pay-old', bank_transfer_reference: 'tr-old', bank_transfer_offered: true, bank_transfer_amount: 500,
  _saved_method_id: 'pm-old', _terms_accepted: true,
};
/** The new booking as the database committed it (read back before payment: the service rebook's terms). */
const COMMITTED = {
  id: 'bk-new', status: 'pending', service_id: 'svc-cut', appointment_id: null, party_size: 1, date: DATE, time: '10:00:00',
  class_session_id: null, staff_id: null, total_amount: 1000, deposit_amount: 500,
};
const IDENTITY = { _inbound_channel_id: 'channel-1791', first_name: 'Ada', last_name: 'Obi', capabilities: ['scheduling', 'class_booking', 'table_reservation'] };

type Db = ReturnType<typeof mockDb>;
/** `cancel`: 'confirmed' = payment already confirmed the booking, so the guarded cancel updates nothing;
 *  'failed' = the cancel update errors and the booking is still pending;
 *  'in_progress' = the update matches nothing (not pending) and the booking is in another, non-cancelled status;
 *  'deleted' = the update matches nothing and the booking row no longer exists (single() would give PGRST116). */
type CancelMode = 'ok' | 'confirmed' | 'failed' | 'in_progress' | 'deleted';
function mockDb(cancel: CancelMode = 'ok') {
  const touched: string[] = [];
  const from = vi.fn((table: string) => {
    const chain: Record<string, unknown> = {};
    for (const m of ['select', 'insert', 'update', 'delete', 'neq', 'or', 'in', 'is', 'not', 'gt', 'gte', 'lt', 'lte', 'order', 'limit', 'range']) {
      chain[m] = vi.fn(() => chain);
    }
    chain.eq = vi.fn((_col: string, value: unknown) => { touched.push(String(value)); return chain; });
    chain.single = vi.fn(async () => ({ data: table === 'bookings' ? (cancel === 'confirmed' ? { ...COMMITTED, status: 'confirmed', deposit_status: 'paid' } : cancel === 'failed' ? { ...COMMITTED, status: 'pending', deposit_status: 'unpaid' } : cancel === 'in_progress' ? { ...COMMITTED, status: 'in_progress', deposit_status: 'unpaid' } : COMMITTED) : null, error: null }));
    // The cancel's re-read (maybeSingle). Only the cancel modes need a row; elsewhere keep the old null.
    const reread = cancel === 'confirmed' ? { ...COMMITTED, status: 'confirmed', deposit_status: 'paid' }
      : cancel === 'failed' ? { ...COMMITTED, status: 'pending', deposit_status: 'unpaid' }
      : cancel === 'in_progress' ? { ...COMMITTED, status: 'in_progress', deposit_status: 'unpaid' } : null;
    // #1792: the deposit step reads the booked service's own row
    chain.maybeSingle = vi.fn(async () => ({ data: table === 'bookings' ? reread : table === 'services' ? { is_class: false, price_is_variable: false } : null, error: null }));
    if (cancel === 'deleted' && table === 'bookings') chain.single = vi.fn(async () => ({ data: null, error: { code: 'PGRST116', message: 'no rows' } }));
    chain.then = (resolve: (v: unknown) => unknown) => Promise.resolve(cancel === 'failed' ? { data: null, error: { message: 'db down' }, count: 0 } : { data: cancel === 'confirmed' || cancel === 'in_progress' || cancel === 'deleted' ? [] : [{ id: 'bk-old' }], error: null, count: 0 }).then(resolve);
    return chain;
  });
  const created = { id: 'bk-new', reference_code: 'NEW1', slot_available: true, booking_id: 'bk-new' };
  const rpc = vi.fn((name: string, args?: Record<string, unknown>) => {
    touched.push(JSON.stringify(args ?? {}));
    if (name === 'book_slot_authoritative_604' || name === 'book_table_atomic') {
      return { single: async () => ({ data: created, error: null }) };
    }
    return Promise.resolve({ data: null, error: null });
  });
  return { from, rpc, touched };
}

function ctxFor(sessionData: Record<string, unknown>, step = 'create_booking', cancel: CancelMode = 'ok'): FlowContext & { supabase: Db } {
  return {
    supabase: mockDb(cancel) as never,
    sender: { sendText: vi.fn() } as never,
    standalone: { getBotTemplates: vi.fn(async () => ({})), checkTierLimits: vi.fn(async () => ({ allowed: true })), fillTemplate: vi.fn((t: string) => t) } as never,
    intelligence: { resetAbuse: vi.fn() } as never,
    t: async (s: string) => s,
    copyLang: 'en',
    from: '+2348000000000',
    session: { id: 'sess-1791', user_id: 'user-1', business_id: 'biz-1791', current_step: step, version: 1, session_data: sessionData },
    business: {
      id: 'biz-1791', name: 'TestBiz', slug: 'testbiz', category: 'gym' as never, flow_type: 'scheduling' as never,
      subscription_tier: 'growth', trial_ends_at: '', country_code: 'NG', operating_hours: {}, metadata: { require_terms_before_payment: false },
    },
  } as unknown as FlowContext & { supabase: Db };
}

async function flow() {
  const { schedulingFlow } = await import('@/lib/bot/flows/scheduling.flow');
  return schedulingFlow;
}

/** The booking in progress when the customer taps Cancel at the payment step. */
const inProgress = () => ({
  ...IDENTITY, ...CANCELLED_TRANSACTION, active_capability: 'scheduling',
  service_id: 'svc-old', service_name: 'Old', service_price: 1000, service_deposit: 500, date: DATE, time: '09:00', party_size: 1,
});

/** What the customer picks for the next booking, after the menu. */
const common = { party_size: 1, date: DATE, time: '10:00', _action: 'confirm', _service_buffer_minutes: 0, _service_available_days: [], _service_requires_staff: false };
const REBOOKS: Array<[string, Record<string, unknown>, string]> = [
  ['a class', { ...common, active_capability: 'class_booking', service_id: 'svc-yoga', service_name: 'Yoga', service_price: 0, service_deposit: 0, service_duration: 60, _service_is_class: true, _class_session_id: 'cs-9', _service_max_capacity: 10 }, 'book_slot_authoritative_604'],
  ['a service', { ...common, active_capability: 'scheduling', service_id: 'svc-cut', service_name: 'Haircut', service_price: 1000, service_deposit: 500, service_duration: 60, _service_max_capacity: 1 }, 'book_slot_authoritative_604'],
  ['a table with no offer', { ...common, active_capability: 'table_reservation', party_size: 2, _is_table_reservation: true, _table_id: 'tbl-1', _seating_duration: 90 }, 'book_table_atomic'],
];

async function cancelAt(stepId: 'create_booking' | 'saved_card_prompt' | 'confirmation', ctx: FlowContext) {
  const step = getStep(await flow(), stepId);
  const v = await step.validate(stepId === 'create_booking' ? 'cancel_booking' : 'go_back', ctx);
  expect(v.valid).toBe(true);
  if (v.data) Object.assign(ctx.session.session_data, v.data);
  return step.next(ctx);
}

beforeAll(async () => { await import('@/lib/bot/flows/registry'); await flow(); }, 120_000);
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-05T12:00:00Z'));
  vi.clearAllMocks();
  payment.init.mockResolvedValue(null);
  vi.spyOn(await import('@/lib/capabilities/service'), 'getEnabledCapabilities').mockResolvedValue([]);
  vi.spyOn(await import('@/lib/tier-limits'), 'checkTierLimit').mockResolvedValue({ allowed: true } as never);
  vi.spyOn(await import('@/lib/bot/flows/shared/capability-guard'), 'requireCurrentCapability').mockResolvedValue({ allowed: true } as never);
  vi.spyOn(await import('@/lib/integrations/google-calendar'), 'syncBookingToCalendar').mockResolvedValue(undefined as never);
  vi.spyOn(await import('@/lib/bot/automation/rules-engine'), 'evaluateRules').mockResolvedValue(undefined as never);
  vi.spyOn(await import('@/lib/bot/automation/sequence-service'), 'triggerSequences').mockResolvedValue(undefined as never);
  vi.spyOn(await import('@/lib/bot/flows/shared/notifications'), 'createNotification').mockResolvedValue(undefined as never);
  vi.spyOn(await import('@/lib/bot/flows/shared/notify-owner'), 'notifyOwnerNewBooking').mockResolvedValue(undefined as never);
  vi.spyOn(await import('@/lib/bot/flows/shared/post-completion'), 'handlePostCompletion').mockResolvedValue(undefined as never);
  vi.spyOn(await import('@/lib/bot/flows/shared/bank-transfer'), 'checkBankTransferEligibility').mockResolvedValue({ qualifies: false } as never);
  vi.spyOn(await import('@/lib/bot/automation/booking-cancel-automation'), 'fireCustomerBookingCancelled').mockResolvedValue(undefined as never);
  const { savedPaymentAdapter } = await import('@/lib/payments/saved-payment-adapter');
  vi.spyOn(savedPaymentAdapter, 'getSavedMethods').mockResolvedValue([]);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('#1791 B1: Cancel leaves no booking or payment to reuse', () => {
  it.each(['create_booking', 'saved_card_prompt', 'confirmation'] as const)('Cancel at %s: back to the menu with the cancelled booking and payment references gone', async stepId => {
    const ctx = ctxFor(inProgress(), stepId);
    expect(await cancelAt(stepId, ctx)).toBe('select_capability');
    const d = ctx.session.session_data;
    for (const key of [...Object.keys(CANCELLED_TRANSACTION), '_action', 'service_id', 'active_capability']) expect(d).not.toHaveProperty(key);
    // Identity and channel are kept, as the menu button keeps them
    expect(d).toMatchObject({ _inbound_channel_id: 'channel-1791', first_name: 'Ada', last_name: 'Obi' });
  });

  // confirmation: Back from payment shows the summary again with the booking already created (Codex 5119792383)
  it.each(['create_booking', 'saved_card_prompt', 'confirmation'] as const)('Cancel at %s cancels the pending booking itself before its reference is cleared', async stepId => {
    const ctx = ctxFor(inProgress(), stepId);
    await cancelAt(stepId, ctx);
    const bookingsCalls = ctx.supabase.from.mock.results
      .map((res, i) => ({ table: ctx.supabase.from.mock.calls[i][0], chain: res.value as Record<string, ReturnType<typeof vi.fn>> }))
      .filter(c => c.table === 'bookings');
    expect(bookingsCalls.some(c => c.chain.update.mock.calls.some(([v]) => (v as { status?: string }).status === 'cancelled'))).toBe(true);
    expect(ctx.supabase.touched).toContain('bk-old');
    expect(ctx.sender.sendText).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('Booking cancelled') }));
  });

  it('Cancel at the summary before any booking exists: no booking touched, no cancel message, back to the menu (unchanged)', async () => {
    const d: Record<string, unknown> = inProgress();
    for (const k of Object.keys(CANCELLED_TRANSACTION)) delete d[k];
    const ctx = ctxFor(d, 'confirmation');
    expect(await cancelAt('confirmation', ctx)).toBe('select_capability');
    expect(ctx.supabase.from).not.toHaveBeenCalledWith('bookings');
    expect(ctx.sender.sendText).not.toHaveBeenCalled();
  });

  it.each([
    ...(['create_booking', 'saved_card_prompt', 'confirmation'] as const).map(s => [s, 'failed'] as const),
    ...(['create_booking', 'saved_card_prompt', 'confirmation'] as const).map(s => [s, 'in_progress'] as const),
  ])('Cancel at %s when the booking was not cancelled (%s): not reported as cancelled, booking reference kept, stays on the step to retry (Graphify 5119911607, 5120165307)', async (stepId, mode) => {
    const ctx = ctxFor(inProgress(), stepId, mode);
    const step = getStep(await flow(), stepId);
    const v = await step.validate(stepId === 'create_booking' ? 'cancel_booking' : 'go_back', ctx);
    expect(v.valid).toBe(false);
    expect(v.errorMessage).toContain('Something went wrong while cancelling');
    expect(ctx.sender.sendText).not.toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('Booking cancelled') }));
    expect(ctx.session.session_data).toMatchObject({ booking_id: 'bk-old', reference_code: 'OLD1' });
  });

  it.each(['create_booking', 'saved_card_prompt', 'confirmation'] as const)('Cancel at %s when the booking no longer exists: reported as cancelled and back to the menu, not stuck on "try again" (Graphify 5120375022, Graphite 5120197298)', async stepId => {
    const ctx = ctxFor(inProgress(), stepId, 'deleted');
    expect(await cancelAt(stepId, ctx)).toBe('select_capability');
    expect(ctx.sender.sendText).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('Booking cancelled') }));
    expect(ctx.session.session_data.booking_id).toBeUndefined();
  });

  it.each(['saved_card_prompt', 'confirmation'] as const)('Cancel at %s after payment already confirmed the booking: flow ends, booking kept (payment confirmation replies, as at create_booking)', async stepId => {
    const ctx = ctxFor(inProgress(), stepId, 'confirmed');
    expect(await cancelAt(stepId, ctx)).toBeNull();
    expect(ctx.session.session_data).toMatchObject({ booking_id: 'bk-old', reference_code: 'OLD1' });
    expect(ctx.sender.sendText).not.toHaveBeenCalled();
  });

  describe.each(['create_booking', 'saved_card_prompt'] as const)('Cancel at %s, then rebook', cancelStep => {
    it.each(REBOOKS)('%s: a new booking row is created, and nothing runs against the cancelled booking', async (_n, picks, createRpc) => {
      const ctx = ctxFor(inProgress(), cancelStep);
      await cancelAt(cancelStep, ctx);
      Object.assign(ctx.session.session_data, picks);
      ctx.supabase.touched.length = 0;

      await getStep(await flow(), 'create_booking').prompt(ctx);

      expect(ctx.supabase.rpc).toHaveBeenCalledWith(createRpc, expect.anything());
      expect(ctx.supabase.touched.join('\n')).not.toMatch(/bk-old|OLD1|pay-old|tr-old/);
      for (const call of payment.init.mock.calls as unknown as Array<[unknown, Record<string, unknown>]>) {
        expect(call[1].bookingId).not.toBe('bk-old');
        expect(call[1].referenceCode).not.toBe('OLD1');
      }
      expect(ctx.session.session_data.booking_id).not.toBe('bk-old');
    });
  });

  it('the service rebook with a deposit sets up payment for the NEW booking', async () => {
    const ctx = ctxFor(inProgress());
    await cancelAt('create_booking', ctx);
    Object.assign(ctx.session.session_data, REBOOKS[1][1]);
    await getStep(await flow(), 'create_booking').prompt(ctx);
    expect(payment.init).toHaveBeenCalledTimes(1);
    expect((payment.init.mock.calls[0] as unknown as [unknown, Record<string, unknown>])[1]).toMatchObject({ bookingId: 'bk-new', referenceCode: 'NEW1' });
  });
});
