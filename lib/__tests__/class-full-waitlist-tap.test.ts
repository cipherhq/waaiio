/**
 * "Class full" offer: the "Join Waitlist" tap reaches the waitlist.
 *
 * When a class session is full and the business has the waitlist capability,
 * create_booking offers "Join Waitlist" (wl_join) / "No thanks" (go_back) while
 * the session stays on create_booking. Only select_date handled wl_join, so on
 * create_booking the tap validated as nothing and next() ended the flow: the
 * customer never reached the waitlist.
 *
 * Real confirmation / create_booking steps; the booking function is a mock that
 * answers "full" (slot_available false).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlowContext, PromptButtons, PromptMessage } from '@/lib/bot/flows/types';
import { getStep } from '@/lib/bot/flows/__tests__/helpers';

vi.mock('@sentry/nextjs', () => ({ captureMessage: vi.fn(), captureException: vi.fn() }));

const SAT = '2026-11-07';
const SLOT_RPC = 'book_slot_authoritative_604';

function mockDb() {
  const from = vi.fn((table: string) => {
    const chain: Record<string, unknown> = {};
    for (const m of ['select', 'insert', 'update', 'delete', 'eq', 'neq', 'or', 'in', 'is', 'not', 'gt', 'gte', 'lt', 'lte', 'order', 'limit', 'range']) {
      chain[m] = vi.fn(() => chain);
    }
    chain.single = vi.fn(async () => ({ data: null, error: null }));
    // #1792: the deposit step reads the booked service's own row (a class)
    chain.maybeSingle = vi.fn(async () => ({ data: table === 'services' ? { is_class: true, price_is_variable: false } : null, error: null }));
    chain.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve({ data: [], error: null, count: 0 }).then(resolve, reject);
    return chain;
  });
  const rpc = vi.fn((name: string) => {
    if (name === 'update_session_cas') return Promise.resolve({ data: { success: true, version: 2 }, error: null });
    // The class session is full
    if (name === SLOT_RPC) return { single: async () => ({ data: { booking_id: null, reference_code: null, slot_available: false }, error: null }) };
    return Promise.resolve({ data: null, error: null });
  });
  return { client: { from, rpc } };
}

function ctxFor(db: ReturnType<typeof mockDb>): FlowContext {
  return {
    supabase: db.client as never,
    sender: { sendText: vi.fn() } as never,
    standalone: {
      getBotTemplates: vi.fn(async () => ({})),
      checkTierLimits: vi.fn(async () => ({ allowed: true })),
      fillTemplate: vi.fn((t?: string) => t ?? 'Booked!'),
    } as never,
    intelligence: { resetAbuse: vi.fn() } as never,
    t: async (s: string) => s,
    copyLang: 'en',
    from: '+2348000000000',
    session: {
      id: 'sess-class', user_id: 'user-1', business_id: 'biz-test', current_step: 'create_booking', version: 1,
      session_data: {
        active_capability: 'class_booking', capabilities: ['class_booking', 'waitlist'],
        first_name: 'Ada', last_name: 'Obi', party_size: 1,
        service_id: 'svc-yoga', service_name: 'Morning Yoga', service_price: 0, service_deposit: 0,
        service_duration: 60, _service_max_capacity: 10, _service_buffer_minutes: 0, _service_available_days: [],
        _service_is_class: true, _class_session_id: 'cls-1', _service_requires_staff: false,
        date: SAT, time: '09:00', _action: 'confirm',
      },
    },
    business: {
      id: 'biz-test', name: 'TestBiz', slug: 'testbiz', category: 'gym' as never,
      flow_type: 'scheduling' as never, subscription_tier: 'growth', trial_ends_at: '',
      country_code: 'NG', operating_hours: { saturday: { open: '06:00', close: '20:00' } },
      metadata: { require_terms_before_payment: false },
    },
  } as unknown as FlowContext;
}

async function steps() {
  const { schedulingFlow } = await import('@/lib/bot/flows/scheduling.flow');
  return { confirmation: getStep(schedulingFlow, 'confirmation'), create: getStep(schedulingFlow, 'create_booking') };
}

const buttonsOf = (msgs: PromptMessage[]) => msgs.find(m => m.type === 'buttons') as PromptButtons | undefined;

/** Confirm the summary, then run create_booking against a full class: returns the offer. */
async function classFullOffer(ctx: FlowContext) {
  const { confirmation, create } = await steps();
  const r = await confirmation.validate('confirm', ctx);
  expect(r.valid).toBe(true);
  Object.assign(ctx.session.session_data, r.data);
  return await create.prompt(ctx);
}

beforeAll(async () => { await import('@/lib/bot/flows/registry'); }, 60_000);
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-05T12:00:00Z'));
  vi.spyOn(await import('@/lib/capabilities/service'), 'getEnabledCapabilities').mockResolvedValue(['class_booking', 'waitlist'] as never);
  vi.spyOn(await import('@/lib/tier-limits'), 'checkTierLimit').mockResolvedValue({ allowed: true } as never);
  vi.spyOn(await import('@/lib/bot/flows/shared/capability-guard'), 'requireCurrentCapability').mockResolvedValue({ allowed: true } as never);
  const { savedPaymentAdapter } = await import('@/lib/payments/saved-payment-adapter');
  vi.spyOn(savedPaymentAdapter, 'getSavedMethods').mockResolvedValue([]);
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('create_booking "class full" offer', () => {
  it('offers Join Waitlist (wl_join) and No thanks (go_back) when the class is full', async () => {
    const ctx = ctxFor(mockDb());
    const offer = buttonsOf(await classFullOffer(ctx));
    expect(offer?.buttons.map(b => b.id)).toEqual(['wl_join', 'go_back']);
  });

  it('tapping Join Waitlist goes to the waitlist', async () => {
    const { create } = await steps();
    const ctx = ctxFor(mockDb());
    await classFullOffer(ctx);
    const r = await create.validate('wl_join', ctx);
    expect(r.valid).toBe(true);
    Object.assign(ctx.session.session_data, r.data);
    expect(await create.next(ctx)).toBe('waitlist_join');
  });

  it('sets the same key select_date uses (_join_waitlist), so the waitlist flow treats both offers alike', async () => {
    const { create } = await steps();
    const ctx = ctxFor(mockDb());
    expect(await create.validate('wl_join', ctx)).toEqual({ valid: true, data: { _join_waitlist: true } });
  });

  it('any other reply on create_booking does not go to the waitlist', async () => {
    const { create } = await steps();
    const ctx = ctxFor(mockDb());
    const r = await create.validate('hello', ctx);
    Object.assign(ctx.session.session_data, r.data || {});
    expect(ctx.session.session_data._join_waitlist).toBeUndefined();
    expect(await create.next(ctx)).not.toBe('waitlist_join');
  });
});

describe('#1779 "No thanks" on the class-full offer (Owner 2027-01-01)', () => {
  it('goes straight to the business menu with no "Booking cancelled" line, because nothing was booked', async () => {
    const { create } = await steps();
    const ctx = ctxFor(mockDb());
    await classFullOffer(ctx);
    expect(ctx.session.session_data.booking_id).toBeUndefined();
    const r = await create.validate('go_back', ctx);
    expect(r).toEqual({ valid: true, data: { _action: 'cancel' } });
    expect(ctx.sender.sendText).not.toHaveBeenCalled();
    expect(ctx.supabase.from).not.toHaveBeenCalledWith('bookings');
    Object.assign(ctx.session.session_data, r.data);
    expect(await create.next(ctx)).toBe('select_capability');
    // the class pick is cleared, as the menu button does
    expect(ctx.session.session_data._class_session_id).toBeUndefined();
    expect(ctx.session.session_data._action).toBeUndefined();
  });

  it('a real pending booking still gets "Booking cancelled"', async () => {
    const { create } = await steps();
    const ctx = ctxFor(mockDb());
    ctx.session.session_data.booking_id = 'bk-1';
    const r = await create.validate('go_back', ctx);
    expect(r).toEqual({ valid: true, data: { _action: 'cancel' } });
    expect(ctx.sender.sendText).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('Booking cancelled') }));
  });
});
