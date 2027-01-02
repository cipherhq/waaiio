/**
 * Waitlist step overrides (flow editor) and the "class full" entry.
 *
 * The flow editor saves a waitlist_join override under flow_type 'waitlist' (step-manifest).
 * When a booking step moved on to waitlist_join, the executor loaded the next step's overrides
 * under the session's primary flow ('scheduling'), so those overrides never applied. Real
 * FlowExecutor with the real scheduling and waitlist steps.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { FlowExecutor, nextStepOverrideFlowType } from '../executor';
import { getFlowCopy } from '../flow-localization';

// Mock Sentry (imported by executor)
vi.mock('@sentry/nextjs', () => ({
  captureMessage: vi.fn(),
  captureException: vi.fn(),
}));

// Mock the promotions entry helper
vi.mock('@/lib/promotions/entry', () => ({
  getActivePromoEntryCampaigns: vi.fn().mockResolvedValue([
    { id: 'camp-1', name: 'TROPHY Promo', keyword: 'TROPHY', code_entry_mode: 'keyword', accept_bare_codes: false },
  ]),
  hasActivePromoCampaigns: vi.fn().mockResolvedValue(true),
  renderPromoEntryMessage: vi.fn().mockReturnValue('🎰 *TROPHY Promo*\n\nSend: *TROPHY <your code>*'),
}));

// Mock supabase service client (used by getCapabilityCustomLabels)
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    from: vi.fn(() => ({
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      not: vi.fn().mockReturnThis(),
      single: vi.fn().mockResolvedValue({ data: null, error: null }),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
    })),
    rpc: vi.fn().mockResolvedValue({ data: null, error: null }),
  }),
}));

// The waitlist capability check itself is covered elsewhere; here it only has to allow the entry.
vi.mock('../shared/capability-guard', () => ({
  requireCurrentCapability: vi.fn().mockResolvedValue({ allowed: true }),
}));

// Track what messages are sent and what steps are visited
let sentMessages: PromptMessage[] = [];
let visitedSteps: string[] = [];
/** Rows written to waitlist_entries: the customer's enrollment. */
let waitlistInserts: Record<string, unknown>[] = [];

type PromptMessage = { type: string; text?: string; body?: string; [key: string]: unknown };

// Build mock supabase for FlowExecutor (needs CAS, overrides, etc.)
type OverrideRow = { business_id: string; flow_type: string; step_id: string; action: string; custom_prompt?: string };
function buildExecutorSupabase(overrideRows: OverrideRow[] = [], profile: { first_name: string; last_name?: string } | null = null) {
  const chain = (): Record<string, any> => {
    const c: Record<string, any> = {};
    c.select = vi.fn().mockReturnValue(c);
    c.insert = vi.fn().mockReturnValue(c);
    c.update = vi.fn().mockReturnValue(c);
    c.delete = vi.fn().mockReturnValue(c);
    c.eq = vi.fn().mockReturnValue(c);
    c.neq = vi.fn().mockReturnValue(c);
    c.or = vi.fn().mockReturnValue(c);
    c.is = vi.fn().mockReturnValue(c);
    c.not = vi.fn().mockReturnValue(c);
    c.in = vi.fn().mockReturnValue(c);
    c.ilike = vi.fn().mockReturnValue(c);
    c.like = vi.fn().mockReturnValue(c);
    c.gt = vi.fn().mockReturnValue(c);
    c.gte = vi.fn().mockReturnValue(c);
    c.lt = vi.fn().mockReturnValue(c);
    c.lte = vi.fn().mockReturnValue(c);
    c.order = vi.fn().mockReturnValue(c);
    c.limit = vi.fn().mockReturnValue(c);
    c.range = vi.fn().mockReturnValue(c);
    c.single = vi.fn().mockResolvedValue({ data: null, error: null });
    c.maybeSingle = vi.fn().mockResolvedValue({ data: null, error: null });
    return c;
  };

  return {
    from: vi.fn((table: string) => {
      const c = chain();
      if (table === 'bot_step_overrides') {
        // Rows the flow editor saved; the mock applies the caller's business and flow_type filters.
        const filters: Array<[string, unknown]> = [];
        c.eq = vi.fn((col: string, val: unknown) => { filters.push([col, val]); return c; });
        c.then = (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => Promise.resolve({
          data: overrideRows.filter(r => filters.every(([col, v]) => (r as Record<string, unknown>)[col] === v))
            .map(r => ({ step_id: r.step_id, action: r.action, custom_prompt: r.custom_prompt ?? null, custom_options: null, branch_conditions: null })),
          error: null,
        }).then(ok, bad);
      }
      if (table === 'waitlist_entries') {
        c.insert = vi.fn((row: Record<string, unknown>) => { waitlistInserts.push(row); return c; });
        c.single = vi.fn().mockResolvedValue({ data: { id: `wl-${waitlistInserts.length}` }, error: null });
      }
      if (table === 'profiles') {
        c.maybeSingle = vi.fn().mockResolvedValue({ data: profile, error: null });
      }
      return c;
    }),
    rpc: vi.fn().mockImplementation(async (name: string) => {
      if (name === 'update_session_cas') {
        return { data: { success: true, version: 2 }, error: null };
      }
      if (name === 'deactivate_session_atomic') {
        return { data: null, error: null };
      }
      return { data: null, error: null };
    }),
  };
}

function buildSender() {
  return {
    sendText: vi.fn(async (opts: { to: string; text: string }) => {
      sentMessages.push({ type: 'text', text: opts.text });
      return {};
    }),
    sendButtons: vi.fn(async (opts: any) => {
      sentMessages.push({ type: 'buttons', body: opts.body, ...opts });
      return {};
    }),
    sendList: vi.fn(async (opts: any) => {
      sentMessages.push({ type: 'list', body: opts.body, ...opts });
      return {};
    }),
    sendDocument: vi.fn().mockResolvedValue({}),
    sendImage: vi.fn().mockResolvedValue({}),
    markAsRead: vi.fn().mockResolvedValue({}),
  };
}

beforeEach(() => {
  sentMessages = [];
  visitedSteps = [];
  waitlistInserts = [];
});

// loadOverrides caches per business + flow type for 5 minutes, so each test uses its own business.
let bizSeq = 0;
function freshBusiness() {
  bizSeq += 1;
  return {
    id: `biz-wl-ov-${bizSeq}`, name: 'TestBiz', slug: 'testbiz', category: 'gym' as any, flow_type: 'scheduling' as any,
    subscription_tier: 'growth', trial_ends_at: null, metadata: {}, country_code: 'NG',
  };
}
const FULLY_BOOKED = 'fully booked at *TestBiz*';
const nameAsk = getFlowCopy('en', 'waitlist.name_ask');
const bodies = () => sentMessages.map(m => String(m.body ?? m.text ?? ''));

/** The session as create_booking leaves it after offering "Join Waitlist" for a full class. */
function classFullSession(businessId: string) {
  return { id: 'sess-class', user_id: 'user-1', business_id: businessId, current_step: 'create_booking', version: 1,
    session_data: {
      active_capability: 'class_booking', capabilities: ['class_booking', 'waitlist'], business_category: 'gym',
      service_id: 'svc-yoga', service_name: 'Morning Yoga', _service_is_class: true, _class_session_id: 'cls-1',
      date: '2026-11-07', time: '09:00',
    } as Record<string, unknown> };
}

/** The session as select_date leaves it after "no available dates" offered Join Waitlist. */
function noDatesSession(businessId: string) {
  return { id: 'sess-nodates', user_id: 'user-1', business_id: businessId, current_step: 'select_date', version: 1,
    session_data: {
      active_capability: 'scheduling', capabilities: ['scheduling', 'waitlist'], business_category: 'gym',
      service_id: 'svc-cut', service_name: 'Haircut',
    } as Record<string, unknown> };
}

type Ov = { flow_type: string; action: string; step_id?: string; custom_prompt?: string };
async function tapJoin(overrides: Ov[] = [], from: 'class' | 'no_dates' = 'class') {
  const biz = freshBusiness();
  const rows = overrides.map(o => ({ business_id: biz.id, step_id: 'waitlist_join', ...o }));
  const s = from === 'class' ? classFullSession(biz.id) : noDatesSession(biz.id);
  const executor = new FlowExecutor(buildExecutorSupabase(rows) as any, buildSender() as any, {} as any, {} as any);
  await executor.execute('+2341234567890', 'wl_join', s as any, biz as any);
  return s;
}

describe('class full → Join Waitlist, through the real executor', () => {
  it('create_booking → waitlist_join → the name question, asked once', async () => {
    const s = await tapJoin();
    expect(bodies().some(b => b.includes(FULLY_BOOKED))).toBe(false);
    expect(bodies().filter(b => b.includes(nameAsk))).toHaveLength(1);
    expect(sentMessages).toHaveLength(1);
    expect(s.current_step).toBe('waitlist_collect_name');
    expect(s.session_data._join_waitlist).toBeUndefined();
    expect(s.session_data.waitlist_action).toBe('join');
  });
});

describe('waitlist_join overrides saved by the flow editor (flow_type "waitlist")', () => {
  it('"require" applies on the way in: the join question (the fully-booked message) is shown once, not the name question, and the join marker is cleared', async () => {
    const s = await tapJoin([{ flow_type: 'waitlist', action: 'require' }]);
    expect(bodies().filter(b => b.includes(FULLY_BOOKED))).toHaveLength(1);
    expect(bodies().some(b => b.includes(nameAsk))).toBe(false);
    expect(s.current_step).toBe('waitlist_join');
    // Not left behind to skip a later, unrelated visit to the ask
    expect(s.session_data._join_waitlist).toBeUndefined();
  });

  it('"skip" applies on the way in: straight to the name question and the join marker is cleared', async () => {
    const s = await tapJoin([{ flow_type: 'waitlist', action: 'skip' }]);
    expect(bodies().filter(b => b.includes(nameAsk))).toHaveLength(1);
    expect(bodies().some(b => b.includes(FULLY_BOOKED))).toBe(false);
    expect(s.current_step).toBe('waitlist_collect_name');
    expect(s.session_data._join_waitlist).toBeUndefined();
  });

  it('a waitlist_join row under the primary flow ("scheduling") is not the one that applies', async () => {
    const s = await tapJoin([{ flow_type: 'scheduling', action: 'require' }]);
    expect(bodies().some(b => b.includes(FULLY_BOOKED))).toBe(false);
    expect(bodies().filter(b => b.includes(nameAsk))).toHaveLength(1);
    expect(s.current_step).toBe('waitlist_collect_name');
  });
});

describe('moving into a step of another flow: only the waitlist reads its own overrides', () => {
  it('the waitlist join and name steps read the "waitlist" rows', () => {
    expect(nextStepOverrideFlowType('scheduling', 'waitlist', 'waitlist_join')).toBe('waitlist');
    expect(nextStepOverrideFlowType('scheduling', 'waitlist', 'waitlist_collect_name')).toBe('waitlist');
  });

  it('waitlist_confirm keeps the primary flow\'s rows, as on main (its prompt writes the entry)', () => {
    expect(nextStepOverrideFlowType('scheduling', 'waitlist', 'waitlist_confirm')).toBe('scheduling');
  });

  // Only the waitlist steps are switched on; the other flows' saved rows stay inactive here.
  it.each(['crowdfunding', 'invoice', 'loyalty', 'feedback', 'chat'])('%s steps keep the primary flow\'s rows, as before', (flow) => {
    expect(nextStepOverrideFlowType('payment', flow, 'any_step')).toBe('payment');
    expect(nextStepOverrideFlowType('scheduling', flow, 'any_step')).toBe('scheduling');
  });

  it('a step in the primary flow is unchanged', () => {
    expect(nextStepOverrideFlowType('scheduling', 'scheduling', 'select_date')).toBe('scheduling');
  });
});

describe('waitlist_confirm overrides do not skip the enrollment', () => {
  /** The customer sends their name at waitlist_collect_name; waitlist_confirm is where the entry is written. */
  async function sendName(override: { action: string; custom_prompt?: string }) {
    const biz = freshBusiness();
    const rows = [{ business_id: biz.id, flow_type: 'waitlist', step_id: 'waitlist_confirm', ...override }];
    const s = classFullSession(biz.id);
    s.current_step = 'waitlist_collect_name';
    s.session_data.waitlist_action = 'join';
    const executor = new FlowExecutor(buildExecutorSupabase(rows) as any, buildSender() as any, {} as any, {} as any);
    await executor.execute('+2341234567890', 'Ada Lovelace', s as any, biz as any);
    return biz;
  }

  it.each([
    ['Custom', { action: 'custom', custom_prompt: 'Thanks, we will be in touch!' }],
    ['Skip', { action: 'skip' }],
  ] as const)('a saved %s override on waitlist_confirm: the customer is still put on the waitlist', async (_name, override) => {
    const biz = await sendName(override);
    expect(waitlistInserts).toEqual([expect.objectContaining({
      business_id: biz.id, customer_phone: '+2341234567890', customer_name: 'Ada Lovelace', status: 'waiting',
    })]);
    expect(bodies().some(b => b.includes("You're on the waitlist, Ada Lovelace"))).toBe(true);
  });
});

describe('"no dates" (select_date) → Join Waitlist, through the real executor', () => {
  it('asks the name question once, with no override', async () => {
    const s = await tapJoin([], 'no_dates');
    expect(bodies().filter(b => b.includes(nameAsk))).toHaveLength(1);
    expect(s.current_step).toBe('waitlist_collect_name');
    expect(s.session_data._join_waitlist).toBeUndefined();
  });

  it('a "waitlist" require override on waitlist_join applies here too', async () => {
    const s = await tapJoin([{ flow_type: 'waitlist', action: 'require' }], 'no_dates');
    expect(s.current_step).toBe('waitlist_join');
    expect(bodies().some(b => b.includes(nameAsk))).toBe(false);
    expect(s.session_data._join_waitlist).toBeUndefined();
  });
});

describe('waitlist_collect_name overrides saved by the flow editor (flow_type "waitlist")', () => {
  it('"custom" replaces the name question with the merchant\'s text', async () => {
    const s = await tapJoin([{ flow_type: 'waitlist', step_id: 'waitlist_collect_name', action: 'custom', custom_prompt: 'Your full name please' }]);
    expect(bodies()).toContain('Your full name please');
    expect(bodies().some(b => b.includes(nameAsk))).toBe(false);
    expect(s.current_step).toBe('waitlist_collect_name');
  });

  it('a waitlist_collect_name row under the primary flow ("scheduling") is not the one that applies', async () => {
    const s = await tapJoin([{ flow_type: 'scheduling', step_id: 'waitlist_collect_name', action: 'custom', custom_prompt: 'Your full name please' }]);
    expect(bodies().filter(b => b.includes(nameAsk))).toHaveLength(1);
    expect(s.current_step).toBe('waitlist_collect_name');
  });

  // Owner decision (2027-01-01): a Skip is honoured only when the name is already known.
  it('"skip" with no known name: the name question is asked as usual, with no "undefined" and no entry yet', async () => {
    const s = await tapJoin([{ flow_type: 'waitlist', step_id: 'waitlist_collect_name', action: 'skip' }]);
    expect(bodies().filter(b => b.includes(nameAsk))).toHaveLength(1);
    expect(bodies().some(b => b.includes('undefined'))).toBe(false);
    expect(s.current_step).toBe('waitlist_collect_name');
    expect(waitlistInserts).toEqual([]);
  });

  it('"skip" with no known name, on the reply turn: the name the customer types is enrolled (reviewer B 8297280699)', async () => {
    const s = await tapJoin([{ flow_type: 'waitlist', step_id: 'waitlist_collect_name', action: 'skip' }]);
    expect(s.current_step).toBe('waitlist_collect_name');
    const biz = { ...freshBusiness(), id: s.business_id as string };
    const rows = [{ business_id: s.business_id, flow_type: 'waitlist', step_id: 'waitlist_collect_name', action: 'skip' }];
    const executor = new FlowExecutor(buildExecutorSupabase(rows) as any, buildSender() as any, {} as any, {} as any);
    await executor.execute('+2341234567890', 'Ada Lovelace', s as any, biz as any);
    expect(waitlistInserts).toEqual([expect.objectContaining({ customer_name: 'Ada Lovelace', status: 'waiting' })]);
    expect(bodies().some(b => b.includes("You're on the waitlist, Ada Lovelace"))).toBe(true);
    expect(bodies().some(b => b.includes('undefined'))).toBe(false);
  });

  it('"skip" with the name already known: the question is skipped and the customer is enrolled under that name', async () => {
    const biz = freshBusiness();
    const rows = [{ business_id: biz.id, flow_type: 'waitlist', step_id: 'waitlist_collect_name', action: 'skip' }];
    const s = classFullSession(biz.id);
    s.session_data.waitlist_name = 'Ada Lovelace';
    const executor = new FlowExecutor(buildExecutorSupabase(rows) as any, buildSender() as any, {} as any, {} as any);
    await executor.execute('+2341234567890', 'wl_join', s as any, biz as any);
    expect(bodies().some(b => b.includes(nameAsk))).toBe(false);
    expect(waitlistInserts).toEqual([expect.objectContaining({ customer_name: 'Ada Lovelace', status: 'waiting' })]);
    expect(bodies().some(b => b.includes("You're on the waitlist, Ada Lovelace"))).toBe(true);
  });

  it('"skip" with a saved profile name: the question is skipped and the customer is enrolled under the profile name', async () => {
    const biz = freshBusiness();
    const rows = [{ business_id: biz.id, flow_type: 'waitlist', step_id: 'waitlist_collect_name', action: 'skip' }];
    const s = classFullSession(biz.id);
    const executor = new FlowExecutor(buildExecutorSupabase(rows, { first_name: 'Grace', last_name: 'Hopper' }) as any, buildSender() as any, {} as any, {} as any);
    await executor.execute('+2341234567890', 'wl_join', s as any, biz as any);
    expect(bodies().some(b => b.includes(nameAsk))).toBe(false);
    expect(waitlistInserts).toEqual([expect.objectContaining({ customer_name: 'Grace Hopper', status: 'waiting' })]);
  });
});
