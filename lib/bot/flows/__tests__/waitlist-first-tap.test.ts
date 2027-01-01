/**
 * #1714 comment (waitlist first tap): with every date full, the booking flow's date step offers
 * "join the waitlist?" with a Join button. The tap used to land on waitlist_join, which asked the
 * same question again, so only the second tap reached the name question. Real FlowExecutor with
 * the real scheduling and waitlist steps.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { FlowExecutor } from '../executor';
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

// Track what messages are sent and what steps are visited
let sentMessages: PromptMessage[] = [];
let visitedSteps: string[] = [];

type PromptMessage = { type: string; text?: string; body?: string; [key: string]: unknown };

// Build mock supabase for FlowExecutor (needs CAS, overrides, etc.)
function buildExecutorSupabase() {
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
        // No overrides
      }
      if (table === 'profiles') {
        c.maybeSingle = vi.fn().mockResolvedValue({ data: null, error: null });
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
});

const business = {
  id: 'biz-wl', name: 'TestBiz', slug: 'testbiz', category: 'salon' as any, flow_type: 'scheduling' as any,
  subscription_tier: 'growth', trial_ends_at: null, metadata: {}, country_code: 'NG',
};
const FULLY_BOOKED = 'fully booked at *TestBiz*';
const nameAsk = getFlowCopy('en', 'waitlist.name_ask');

function session(step: string, data: Record<string, unknown>) {
  return { id: 'sess-wl', user_id: 'user-1', business_id: business.id, current_step: step,
    session_data: { capabilities: ['waitlist', 'scheduling'], business_category: 'salon', ...data } as Record<string, unknown>, version: 1 };
}
const bodies = () => sentMessages.map(m => String(m.body ?? m.text ?? ''));

describe('#1714 waitlist first tap: one ask, not two', () => {
  it('tapping Join on the date step\'s "no dates" offer goes straight to the name question', async () => {
    const s = session('select_date', {});
    const executor = new FlowExecutor(buildExecutorSupabase() as any, buildSender() as any, {} as any, {} as any);
    await executor.execute('+2341234567890', 'wl_join', s as any, business as any);
    expect(bodies().some(b => b.includes(FULLY_BOOKED))).toBe(false);
    // Exactly one name question and exactly one message in all: no repeat of either ask.
    expect(bodies().filter(b => b.includes(nameAsk))).toHaveLength(1);
    expect(sentMessages).toHaveLength(1);
    // The marker is used once; the join is recorded for the later steps.
    expect(s.session_data._join_waitlist).toBeUndefined();
    expect(s.session_data.waitlist_action).toBe('join');
  });

  it('joining from the menu (no earlier ask) still asks once, as before', async () => {
    const s = session('waitlist_join', {});
    const executor = new FlowExecutor(buildExecutorSupabase() as any, buildSender() as any, {} as any, {} as any);
    await executor.execute('+2341234567890', '', s as any, business as any);
    expect(bodies().filter(b => b.includes(FULLY_BOOKED))).toHaveLength(1);
    expect(s.session_data.waitlist_action).toBeUndefined();
  });
});
