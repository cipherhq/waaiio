/**
 * Multi-location businesses are asked which location (#1731).
 *
 * Before: every route started Scheduling at select_service, so select_location (the
 * first scheduling step, whose next() is select_service) never ran and bookings were
 * saved with no location. Now Scheduling starts at select_location. Its skipIf passes
 * over it (and fills in the one location) unless the business has 2+ active locations,
 * and the executor runs skipIf on every entry (execute() and advanceToStep).
 *
 * Real routing functions, real select_location / confirmation / create_booking steps,
 * and the real FlowExecutor for the entry; the database is a mock.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlowContext, PromptList, PromptMessage } from '@/lib/bot/flows/types';
import { getStep } from '@/lib/bot/flows/__tests__/helpers';

vi.mock('@sentry/nextjs', () => ({ captureMessage: vi.fn(), captureException: vi.fn() }));

const ISLAND = { id: 'loc-island', name: 'Lagos Island Location', address: '1 Marina' };
const MAINLAND = { id: 'loc-mainland', name: 'Lagos Mainland', address: '2 Ikeja Rd' };
const SAT = '2026-11-07';
const SLOT_RPC = 'book_slot_authoritative_604';

type Loc = typeof ISLAND;

/** Chainable mock: business_locations answers from `locations` (filtered by id), the booking function accepts. */
function mockDb(locations: Loc[], opts: { locationsReadFails?: boolean } = {}) {
  const failing = (table: string) => opts.locationsReadFails === true && table === 'business_locations';
  const from = vi.fn((table: string) => {
    const ops: Array<[string, ...unknown[]]> = [];
    const chain: Record<string, unknown> = {};
    for (const m of ['select', 'insert', 'update', 'delete', 'eq', 'neq', 'or', 'in', 'is', 'not', 'gt', 'gte', 'lt', 'lte', 'order', 'limit', 'range']) {
      chain[m] = vi.fn((...args: unknown[]) => { ops.push([m, ...args]); return chain; });
    }
    const rows = (): unknown[] => {
      if (table !== 'business_locations') return [];
      const idEq = ops.find(([op, col]) => op === 'eq' && col === 'id');
      return idEq ? locations.filter(l => l.id === idEq[2]) : locations;
    };
    chain.single = vi.fn(async () => {
      if (table === 'business_locations') return { data: rows()[0] ?? null, error: null };
      if (table === 'bookings') {
        return { data: { id: 'bk-new', service_id: 'svc-1', appointment_id: null, party_size: 1, date: SAT, time: '10:00:00', class_session_id: null, staff_id: null, total_amount: 0, deposit_amount: 0 }, error: null };
      }
      return { data: null, error: null };
    });
    // #1792: the deposit step reads the booked service's own row
    chain.maybeSingle = vi.fn(async () => ({ data: table === 'business_locations' ? (rows()[0] ?? null) : table === 'services' ? { is_class: false, price_is_variable: false } : null, error: null }));
    chain.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
      if (failing(table)) return Promise.resolve({ data: null, error: { message: 'read failed' }, count: null }).then(resolve, reject);
      const data = rows();
      return Promise.resolve({ data, error: null, count: data.length }).then(resolve, reject);
    };
    return chain;
  });
  const rpc = vi.fn((name: string) => {
    if (name === 'update_session_cas') return Promise.resolve({ data: { success: true, version: 2 }, error: null });
    if (name === SLOT_RPC) {
      return { single: async () => ({ data: { booking_id: 'bk-new', reference_code: 'REF1', slot_available: true }, error: null }) };
    }
    return Promise.resolve({ data: null, error: null });
  });
  return { client: { from, rpc } };
}

function ctxFor(db: ReturnType<typeof mockDb>, sessionData: Record<string, unknown> = {}): FlowContext {
  return {
    supabase: db.client as never,
    sender: { sendText: vi.fn() } as never,
    standalone: {
      getBotTemplates: vi.fn(async () => ({})),
      checkTierLimits: vi.fn(async () => ({ allowed: true })),
      fillTemplate: vi.fn((t?: string) => t ?? 'Booked!\nRef: REF1'),
    } as never,
    intelligence: { resetAbuse: vi.fn() } as never,
    t: async (s: string) => s,
    copyLang: 'en',
    from: '+2348000000000',
    session: {
      id: 'sess-loc', user_id: 'user-1', business_id: 'biz-test', current_step: 'select_location', version: 1,
      session_data: { active_capability: 'scheduling', ...sessionData },
    },
    business: {
      id: 'biz-test', name: 'TestBiz', slug: 'testbiz', category: 'spa' as never,
      flow_type: 'scheduling' as never, subscription_tier: 'growth', trial_ends_at: '',
      country_code: 'NG', operating_hours: { saturday: { open: '09:00', close: '17:00' } },
      metadata: { require_terms_before_payment: false },
    },
  } as unknown as FlowContext;
}

async function steps() {
  const { schedulingFlow } = await import('@/lib/bot/flows/scheduling.flow');
  return {
    location: getStep(schedulingFlow, 'select_location'),
    confirmation: getStep(schedulingFlow, 'confirmation'),
    create: getStep(schedulingFlow, 'create_booking'),
  };
}

const listOf = (msgs: PromptMessage[]) => msgs.find(m => m.type === 'list') as PromptList | undefined;

beforeAll(async () => { await import('@/lib/bot/flows/registry'); }, 60_000);
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-05T12:00:00Z'));
  vi.spyOn(await import('@/lib/capabilities/service'), 'getEnabledCapabilities').mockResolvedValue(['scheduling'] as never);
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
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('#1731 routing — Scheduling starts at the location step', () => {
  it('scheduling and multi_location start at select_location in every routing helper', async () => {
    const { capabilityToFirstStep, getFirstStep, getFirstStepFromCapabilities } = await import('@/lib/bot/handlers/flow-routing');
    const { getFirstStepForCapability } = await import('@/lib/bot/flows/capability-selection.flow');
    expect(capabilityToFirstStep('scheduling')).toBe('select_location');
    expect(capabilityToFirstStep('multi_location')).toBe('select_location');
    expect(getFirstStep('scheduling')).toBe('select_location');
    expect(getFirstStepFromCapabilities(['scheduling'], 'scheduling')).toBe('select_location');
    expect(getFirstStepForCapability('scheduling')).toBe('select_location');
  });

  it('table reservations and class bookings are unchanged', async () => {
    const { capabilityToFirstStep } = await import('@/lib/bot/handlers/flow-routing');
    const { getFirstStepForCapability } = await import('@/lib/bot/flows/capability-selection.flow');
    for (const first of [capabilityToFirstStep, getFirstStepForCapability]) {
      expect(first('table_reservation')).toBe('select_table');
      expect(first('class_booking')).toBe('select_service');
    }
  });

  it('select_location is the first scheduling step and leads to select_service', async () => {
    const { schedulingFlow } = await import('@/lib/bot/flows/scheduling.flow');
    expect(schedulingFlow.steps[0].id).toBe('select_location');
    expect(await schedulingFlow.steps[0].next(ctxFor(mockDb([])))).toBe('select_service');
  });
});

describe('#1731 select_location — asked only with 2+ active locations', () => {
  it('no locations: skipped, no location stored', async () => {
    const { location } = await steps();
    const ctx = ctxFor(mockDb([]));
    expect(await location.skipIf!(ctx)).toBe(true);
    expect(ctx.session.session_data.location_id).toBeUndefined();
  });

  it('one location: skipped, and that location is filled in', async () => {
    const { location } = await steps();
    const ctx = ctxFor(mockDb([ISLAND]));
    expect(await location.skipIf!(ctx)).toBe(true);
    expect(ctx.session.session_data.location_id).toBe(ISLAND.id);
    expect(ctx.session.session_data._location_name).toBe(ISLAND.name);
  });

  it('two locations: asked, with both listed', async () => {
    const { location } = await steps();
    const ctx = ctxFor(mockDb([ISLAND, MAINLAND]));
    expect(await location.skipIf!(ctx)).toBe(false);
    const list = listOf(await location.prompt(ctx))!;
    expect(list.items.map(i => i.postbackText)).toEqual([ISLAND.id, MAINLAND.id]);
  });

  it('the location count fails: not skipped, no location stored (#1787 review)', async () => {
    const { location } = await steps();
    const ctx = ctxFor(mockDb([ISLAND, MAINLAND], { locationsReadFails: true }));
    expect(await location.skipIf!(ctx)).toBe(false);
    expect(ctx.session.session_data.location_id).toBeUndefined();
  });

  it('tapping a location stores it', async () => {
    const { location } = await steps();
    const ctx = ctxFor(mockDb([ISLAND, MAINLAND]));
    expect(await location.validate(MAINLAND.id, ctx))
      .toEqual({ valid: true, data: { location_id: MAINLAND.id, _location_name: MAINLAND.name } });
  });
});

describe('#1731 entry through the FlowExecutor', () => {
  async function enter(locations: Loc[], opts: { locationsReadFails?: boolean } = {}) {
    const { FlowExecutor } = await import('@/lib/bot/flows/executor');
    const db = mockDb(locations, opts);
    const sent: PromptMessage[][] = [];
    const sender = {
      sendText: vi.fn(async () => ({ success: true })),
      sendButtons: vi.fn(async () => ({ success: true })),
      sendList: vi.fn(async (m: unknown) => { sent.push([m as PromptMessage]); return { success: true }; }),
      sendDocument: vi.fn(), sendImage: vi.fn(), markAsRead: vi.fn(),
    };
    const executor = new FlowExecutor(db.client as never, sender as never, {} as never, { resetAbuse: vi.fn() } as never);
    const s = {
      id: 'sess-loc', user_id: 'user-1', business_id: 'biz-test', current_step: 'select_location', version: 1,
      session_data: { active_capability: 'scheduling', capabilities: ['scheduling'], _step_history: ['select_capability'] },
      conversation_log: [],
    };
    const business = ctxFor(db).business;
    await executor.execute('+2348000000000', '', s as never, business as never);
    return { s, db, sender };
  }

  /** Every list the customer was sent that offers a location. */
  const locationLists = (sender: { sendList: ReturnType<typeof vi.fn> }) => sender.sendList.mock.calls
    .map(([m]) => m as { items?: Array<{ postbackText: string }> })
    .filter(m => (m.items || []).some(i => i.postbackText === ISLAND.id || i.postbackText === MAINLAND.id));

  it('one location: no location question; the flow moves on with the location filled in', async () => {
    const { s, sender } = await enter([ISLAND]);
    expect(s.current_step).not.toBe('select_location');
    expect(s.session_data).toMatchObject({ location_id: ISLAND.id, _location_name: ISLAND.name });
    expect(locationLists(sender)).toHaveLength(0);
  });

  it('no locations: no location question and no location stored', async () => {
    const { s, sender } = await enter([]);
    expect(s.current_step).not.toBe('select_location');
    expect(s.session_data).not.toHaveProperty('location_id');
    expect(locationLists(sender)).toHaveLength(0);
  });

  it('the location lookup fails: the flow stays on the location step with no location, and says something went wrong (#1787 review)', async () => {
    const { s, sender } = await enter([ISLAND, MAINLAND], { locationsReadFails: true });
    expect(s.current_step).toBe('select_location');
    expect(s.session_data).not.toHaveProperty('location_id');
    const texts = (sender.sendText.mock.calls as unknown as Array<[{ text: string }]>).map(([m]) => m.text);
    expect(texts.some(t => /went wrong/i.test(t))).toBe(true);
    expect(texts.some(t => /no locations/i.test(t))).toBe(false);
  });

  it('two locations: the customer is asked which location, first', async () => {
    const { s, sender } = await enter([ISLAND, MAINLAND]);
    expect(s.current_step).toBe('select_location');
    expect(s.session_data).not.toHaveProperty('location_id');
    const lists = locationLists(sender);
    expect(lists).toHaveLength(1);
    expect(lists[0].items!.map(i => i.postbackText)).toEqual([ISLAND.id, MAINLAND.id]);
  });
});

describe('#1731 review fixes — back-navigation and more than ten locations', () => {
  it('"back" from the service picker, then the other location: the new choice is kept', async () => {
    const { FlowExecutor } = await import('@/lib/bot/flows/executor');
    const db = mockDb([ISLAND, MAINLAND]);
    const sender = {
      sendText: vi.fn(async () => ({ success: true })),
      sendButtons: vi.fn(async () => ({ success: true })),
      sendList: vi.fn(async (_list: unknown) => ({ success: true })),
      sendDocument: vi.fn(), sendImage: vi.fn(), markAsRead: vi.fn(),
    };
    const executor = new FlowExecutor(db.client as never, sender as never, {} as never, { resetAbuse: vi.fn() } as never);
    const s = {
      id: 'sess-loc', user_id: 'user-1', business_id: 'biz-test', current_step: 'select_service', version: 1,
      session_data: {
        active_capability: 'scheduling', capabilities: ['scheduling'],
        location_id: ISLAND.id, _location_name: ISLAND.name,
        _step_history: ['select_capability', 'select_location', 'select_service'],
      },
      conversation_log: [],
    };
    const business = ctxFor(db).business;

    await executor.execute('+2348000000000', 'back', s as never, business as never);
    expect(s.current_step).toBe('select_location');
    const relisted = sender.sendList.mock.calls.map(([m]) => m as { items?: Array<{ postbackText: string }> })
      .filter(m => (m.items || []).some(i => i.postbackText === MAINLAND.id));
    expect(relisted).toHaveLength(1);

    await executor.execute('+2348000000000', MAINLAND.id, s as never, business as never);
    expect(s.session_data).toMatchObject({ location_id: MAINLAND.id, _location_name: MAINLAND.name });
    expect(s.current_step).not.toBe('select_location');
  });

  it('twelve locations: ten rows a page with More and Previous, and every location can be chosen', async () => {
    const { location } = await steps();
    const { LIST_PAGE_MORE, LIST_PAGE_PREV } = await import('@/lib/bot/flows/shared/list-pages');
    const many = Array.from({ length: 12 }, (_, i) => ({ id: `loc-${i + 1}`, name: `Branch ${i + 1}`, address: `${i + 1} Street` }));
    const db = mockDb(many);
    const ctx = ctxFor(db);
    expect(await location.skipIf!(ctx)).toBe(false);

    const first = listOf(await location.prompt(ctx))!;
    // A fixed order (primary first, then name, then id), so pages never repeat or skip a location
    const orders = db.client.from.mock.results
      .map(r => (r.value as { order: ReturnType<typeof vi.fn> }).order.mock.calls.map(c => c[0]))
      .filter(cols => cols.length > 0);
    expect(orders.at(-1)).toEqual(['is_primary', 'name', 'id']);
    expect(first.items.length).toBeLessThanOrEqual(10);
    expect(first.items.map(i => i.postbackText)).toContain(LIST_PAGE_MORE);

    const more = await location.validate(LIST_PAGE_MORE, ctx);
    expect(more.valid).toBe(false);
    const second = more.choicePrompt as PromptList;
    expect(second.items.length).toBeLessThanOrEqual(10);
    expect(second.items.map(i => i.postbackText)).toContain(LIST_PAGE_PREV);

    const shown = new Set([...first.items, ...second.items].map(i => i.postbackText));
    for (const l of many) expect(shown.has(l.id)).toBe(true);

    const last = many[11];
    expect(await location.validate(last.id, ctx)).toEqual({ valid: true, data: { location_id: last.id, _location_name: last.name } });
    expect(ctx.session.session_data._location_list_page).toBe(1);
    expect(await location.next(ctx)).toBe('select_service');
    expect(ctx.session.session_data).not.toHaveProperty('_location_list_page');
  });
});

describe('#1731 the chosen location reaches the booking', () => {
  it('create_booking sends the chosen location_id to the booking function', async () => {
    const { confirmation, create } = await steps();
    const db = mockDb([ISLAND, MAINLAND]);
    const ctx = ctxFor(db, {
      first_name: 'Ada', last_name: 'Obi', party_size: 1,
      service_id: 'svc-1', service_name: 'Deep Tissue Massage', service_price: 0, service_deposit: 0,
      service_duration: 60, _service_max_capacity: 1, _service_buffer_minutes: 0, _service_available_days: [],
      _service_requires_staff: false, date: SAT, time: '10:00', _action: 'confirm',
      location_id: MAINLAND.id, _location_name: MAINLAND.name,
    });
    ctx.session.current_step = 'create_booking';
    const r = await confirmation.validate('confirm', ctx);
    expect(r.valid).toBe(true);
    Object.assign(ctx.session.session_data, r.data);
    await create.prompt(ctx);
    const sent = db.client.rpc.mock.calls.filter((c: unknown[]) => c[0] === SLOT_RPC).map((c: unknown[]) => c[1] as Record<string, unknown>);
    expect(sent).toHaveLength(1);
    expect(sent[0].p_location_id).toBe(MAINLAND.id);
    expect((sent[0].p_expected_terms as Record<string, unknown>).location).toBe(MAINLAND.id);
  });
});
