/**
 * Own-number S4 part C, AC7 — callers: POST /api/polls/[id]/send (route.ts:48) and
 * POST /api/surveys/[id]/send (route.ts:59).
 *
 * Real route handlers and the real consent helper on an in-memory database (setup after
 * poll-survey-recipient-rules.test.ts). checkConversationLimit is the REAL guard on the scenario database
 * (helpers/own-number-limit-callers.ts). Over the limit: shared is refused (403, no send), own number sends,
 * own number with a failed read is refused. The client each route passes is a createServiceClient instance.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { createMemoryDb, type MemoryDb } from './helpers/memory-db';
import type { LimitState } from './helpers/own-number-limit-callers';

const m = vi.hoisted(() => ({
  db: null as unknown as MemoryDb,
  sendWithTemplate: vi.fn(),
  scenario: 'shared', seen: [] as unknown[], reads: [] as string[][],
}) as LimitState & { db: MemoryDb; sendWithTemplate: ReturnType<typeof vi.fn> });

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'user-1' } } }) }, from: (t: string) => m.db.from(t) }),
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: vi.fn(() => ({ from: (t: string) => m.db.from(t) })) }));
vi.mock('@/lib/capabilities/api-guard', () => ({ requireCapability: async () => ({ allowed: true }) }));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: async () => null }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/platformSettings', () => ({
  loadPlatformSettings: async () => ({ conversation_limits: { free: 200, growth: 1000, business: 5000 } }),
}));
vi.mock('@/lib/bot/conversation-guard', async (io) => (await import('./helpers/own-number-limit-callers')).limitGuardMock(io, m));
vi.mock('@/lib/channels/channel-resolver', () => ({
  ChannelResolver: class { async resolveByBusinessId() { return { channel: { channel_type: 'dedicated', connection_method: 'embedded_signup', waba_id: '999888777' }, sender: { sendText: vi.fn(), sendButtons: vi.fn(), sendList: vi.fn() } }; } },
}));
vi.mock('@/lib/channels/send-with-template', () => ({ sendWithTemplate: m.sendWithTemplate }));

import { POST as pollSend } from '@/app/api/polls/[id]/send/route';
import { POST as surveySend } from '@/app/api/surveys/[id]/send/route';
import { checkConversationLimit } from '@/lib/bot/conversation-guard';
import { createServiceClient } from '@/lib/supabase/service';
import { OVER_LIMIT_CASES } from './helpers/own-number-limit-callers';

const BIZ = 'biz-1';
const PHONE = '+15555550101';

beforeEach(() => {
  vi.clearAllMocks();
  m.seen = []; m.reads = [];
  m.sendWithTemplate.mockResolvedValue({ sent: true });
  m.db = createMemoryDb({
    businesses: [{ id: BIZ, owner_id: 'user-1', name: 'Test Biz', country_code: 'US' }],
    polls: [{ id: 'poll-1', business_id: BIZ, question: 'Favorite color?', options: ['Red', 'Blue'], status: 'active', allow_change_vote: false, show_results: 'after_vote' }],
    surveys: [{ id: 'survey-1', business_id: BIZ, title: 'Feedback', description: null, questions: [{ id: 'q1' }], status: 'active' }],
    customer_consents: [{ id: 'c1', business_id: BIZ, phone: PHONE, channel: 'whatsapp', purpose: 'marketing', status: 'granted', expires_at: null, created_at: new Date(Date.now() - 60_000).toISOString() }],
    messaging_opt_outs: [],
    bot_sessions: [],
  });
});

const routes = [
  { name: 'poll', handler: pollSend, path: '/api/polls/poll-1/send', id: 'poll-1', refusal: 'Monthly conversation limit reached (100000/200).' },
  { name: 'survey', handler: surveySend, path: '/api/surveys/survey-1/send', id: 'survey-1', refusal: 'Monthly conversation limit reached (100000/200). Upgrade for more.' },
] as const;

describe.each(routes)('own-number limit through the $name send route (AC7)', (route) => {
  it.each(OVER_LIMIT_CASES)('over the limit, %s shop: sends=%s', async (scenario, sends) => {
    m.scenario = scenario;
    const res = await route.handler(
      new NextRequest(new URL(route.path, 'http://localhost:3000'), { method: 'POST', body: JSON.stringify({ phones: [PHONE] }) }),
      { params: Promise.resolve({ id: route.id }) },
    );
    const body = await res.json();
    if (sends) {
      expect(res.status).toBe(200);
      expect(body).toMatchObject({ sent: 1, failed: 0 });
      expect(m.sendWithTemplate).toHaveBeenCalledWith(expect.objectContaining({ to: PHONE, templateName: 'feedback_request' }));
    } else {
      expect(res.status).toBe(403);
      expect(body.error).toBe(route.refusal);
      expect(m.sendWithTemplate).not.toHaveBeenCalled();
      expect(m.db.tables.bot_sessions).toHaveLength(0);
    }
    expect(m.reads[0]).toContain('svc_own_number_in_use');
    expect(vi.mocked(checkConversationLimit)).toHaveBeenCalledTimes(1);
    const serviceClients = vi.mocked(createServiceClient).mock.results.map(r => r.value);
    expect(serviceClients).toContain(m.seen[0]);
  });
});
