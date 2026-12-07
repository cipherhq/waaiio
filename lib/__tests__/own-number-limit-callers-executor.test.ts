/**
 * Own-number S4 part C, AC7 — caller: FlowExecutor.execute (lib/bot/flows/executor.ts:245), bot replies.
 *
 * Real FlowExecutor.execute() (harness from refused-reply-executor-976.test.ts: flow registry, overrides,
 * translation and Supabase are stubbed). checkConversationLimit is the REAL guard on the scenario database
 * (helpers/own-number-limit-callers.ts); getConversationLimitMessage is real. Over the limit: shared gets
 * only the limit message, own number gets the step's reply, own number with a failed read gets only the
 * limit message. The client the executor passes is the one it was constructed with (this.supabase; in
 * production that is createServiceClient() from app/api/webhook/meta-cloud/route.ts).
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LimitState } from './helpers/own-number-limit-callers';

const m = vi.hoisted(() => ({
  scenario: 'shared', seen: [] as unknown[], reads: [] as string[][],
  loadOverrides: vi.fn(async () => new Map()),
  getFlowStep: vi.fn(),
}) as LimitState & { loadOverrides: ReturnType<typeof vi.fn>; getFlowStep: ReturnType<typeof vi.fn> });

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), withContext: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) } }));
vi.mock('@sentry/nextjs', () => ({ captureMessage: vi.fn(), captureException: vi.fn() }));
vi.mock('@/lib/bot/flows/analytics-flush', () => ({ flushExecutionAnalytics: vi.fn() }));
vi.mock('@/lib/bot/translate', () => ({ translateBotResponse: vi.fn(async (t: string) => t) }));
vi.mock('@/lib/bot/language-policy', () => ({
  getEffectiveLanguages: vi.fn(() => ({ tier: 'free', allowed: ['en'] })),
  loadBusinessLanguages: vi.fn(async () => null),
}));
vi.mock('@/lib/platformSettings', () => ({
  loadPlatformSettings: async () => ({ conversation_limits: { free: 200, growth: 1000, business: 5000 } }),
}));
vi.mock('@/lib/bot/conversation-guard', async (io) => ({
  ...(await (await import('./helpers/own-number-limit-callers')).limitGuardMock(io, m)),
  // Post-send counters are not under test here.
  trackOutboundMessage: vi.fn(async () => {}),
  checkSpendThresholds: vi.fn(async () => {}),
}));
vi.mock('@/lib/messaging/low-balance-alerts', () => ({ checkLowBalanceAlerts: vi.fn(async () => {}) }));
vi.mock('next/server', async (orig) => ({ ...(await orig<typeof import('next/server')>()), after: () => {} }));
vi.mock('@/lib/bot/step-overrides', () => ({ loadOverrides: m.loadOverrides, evaluateBranchConditions: vi.fn() }));
vi.mock('@/lib/bot/flow-analytics', () => ({ logDropoff: vi.fn() }));
vi.mock('@/lib/bot/flows/registry', () => ({
  getFlowStep: m.getFlowStep,
  getFlowStepAcrossFlows: vi.fn(() => null),
  getFlowDefinition: vi.fn(),
  getExtendedFlowDefinition: vi.fn(),
}));

import { checkConversationLimit, getConversationLimitMessage } from '@/lib/bot/conversation-guard';
import { OVER_LIMIT_CASES } from './helpers/own-number-limit-callers';

let FlowExecutor: typeof import('@/lib/bot/flows/executor').FlowExecutor;
beforeAll(async () => {
  ({ FlowExecutor } = await import('@/lib/bot/flows/executor'));
}, 60_000);

function supabase() {
  return {
    rpc: vi.fn((_fn: string, args: { p_expected_version: number }) =>
      Promise.resolve({ data: { success: true, version: (args?.p_expected_version ?? 0) + 1 }, error: null })),
    from: vi.fn(() => ({ update: vi.fn(() => ({ eq: vi.fn(() => Promise.resolve({ data: null, error: null })) })) })),
  };
}

const session = () => ({
  id: 'sess-limit', user_id: null, business_id: 'biz-1', current_step: 'welcome', version: 3,
  session_data: { active_capability: 'scheduling', capabilities: ['scheduling'] } as Record<string, unknown>,
  conversation_log: [{ role: 'user' as const, content: 'Hi', timestamp: '2026-12-07T00:00:00.000Z' }],
});
const business = {
  id: 'biz-1', name: 'TestBiz', slug: 'testbiz', category: 'general' as never, flow_type: 'scheduling' as never,
  subscription_tier: 'free', trial_ends_at: null, metadata: {}, country_code: 'NG' as never,
};

beforeEach(() => {
  vi.clearAllMocks();
  m.seen = []; m.reads = [];
  m.loadOverrides.mockImplementation(async () => new Map());
  m.getFlowStep.mockImplementation((_f: string, id: string) => id === 'welcome' ? {
    id: 'welcome',
    async prompt() { return [{ type: 'text', text: 'Welcome to TestBiz!' }]; },
    async validate() { return { valid: true }; },
    async next() { return null; },
  } : null);
});

describe('own-number limit through FlowExecutor.execute (bot replies, AC7)', () => {
  it.each(OVER_LIMIT_CASES)('over the limit, %s shop: replies=%s', async (scenario, replies) => {
    m.scenario = scenario;
    const db = supabase();
    const sendText = vi.fn(async () => ({ success: true }));
    const sender = { sendText, sendButtons: vi.fn(), sendList: vi.fn(), sendImage: vi.fn(), sendDocument: vi.fn() };
    const ex = new FlowExecutor(db as never, sender as never, {} as never, {} as never);

    await ex.execute('+2348000000001', '', session(), business);

    const texts = sendText.mock.calls.map(c => (c as unknown as [{ text: string }])[0].text);
    if (replies) {
      expect(texts).toEqual(['Welcome to TestBiz!']);
    } else {
      expect(texts).toEqual([getConversationLimitMessage()]);
      expect(texts[0]).toBe('This business has reached its monthly messaging limit. Please try again next month or contact the business directly.');
    }
    expect(m.reads[0]).toContain('svc_own_number_in_use');
    expect(vi.mocked(checkConversationLimit)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(checkConversationLimit)).toHaveBeenCalledWith(db, 'biz-1', 'free');
    expect(m.seen[0]).toBe(db);
  });
});
