/**
 * Own-number S4 part C, AC7 — caller: POST /api/broadcasts/send (app/api/broadcasts/send/route.ts:111).
 *
 * The route runs for real (harness from broadcasts-recipients-591b.test.ts). checkConversationLimit is the
 * REAL guard, run against the scenario database (helpers/own-number-limit-db.ts), with the client the route
 * passed recorded. Over the limit: shared is refused (403, nothing sent), own number sends, own number with a
 * failed read is refused. The client the route passes is the service client instance.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { createMemoryDb, type MemoryDb } from './helpers/memory-db';
import type { LimitScenario } from './helpers/own-number-limit-db';

const m = vi.hoisted(() => ({
  db: null as unknown as MemoryDb,
  delivered: [] as string[],
  service: null as unknown as Record<string, unknown>,
  scenario: 'shared' as LimitScenario,
  seen: [] as unknown[],
  reads: [] as string[][],
}));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'owner-a' } } }) }, from: (t: string) => m.db.from(t) }),
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => m.service }));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: async () => null, getRateLimitKey: () => 'k' }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/capabilities/api-guard', () => ({ requireCapability: async () => ({ allowed: true }) }));
vi.mock('@/lib/platformSettings', () => ({
  loadPlatformSettings: async () => ({
    broadcast_limits: { growth: { maxBroadcasts: 100, maxRecipients: 1000 } },
    conversation_limits: { free: 200, growth: 1000, business: 5000 },
  }),
}));
vi.mock('@/lib/bot/conversation-guard', async (io) => (await import('./helpers/own-number-limit-callers')).limitGuardMock(io, m));
vi.mock('@/lib/bot/automation/sealed-rule-actions', () => ({ resolveTemplateCategory: async () => null }));
vi.mock('@/lib/email/templates', () => ({ businessNotificationEmail: () => ({ html: '', subject: '' }) }));
vi.mock('@/lib/channels/channel-resolver', () => ({
  ChannelResolver: class { async resolveByBusinessId() { return { cloud: {}, sender: { sendText: vi.fn(), sendTemplate: vi.fn() } }; } },
}));
vi.mock('@/lib/channels/send-or-email', () => ({
  findCustomerEmail: async () => null,
  sendOrEmail: async ({ to }: { to: string }) => { m.delivered.push(to); return { whatsapp: 'sent', email: 'skipped' }; },
}));

import { POST as send } from '@/app/api/broadcasts/send/route';
import { checkConversationLimit } from '@/lib/bot/conversation-guard';

const BIZ = 'biz-a';
const PHONE = '+2348031111111';

beforeEach(() => {
  vi.clearAllMocks();
  m.delivered = [];
  m.seen = [];
  m.reads = [];
  m.db = createMemoryDb({
    businesses: [{ id: BIZ, owner_id: 'owner-a', name: 'Ada Salon', subscription_tier: 'growth', country_code: 'NG' }],
    customer_consents: [{ id: 'c1', business_id: BIZ, phone: PHONE, channel: 'whatsapp', purpose: 'marketing', status: 'granted', expires_at: null, created_at: new Date(Date.now() - 60_000).toISOString() }],
    messaging_opt_outs: [],
    customer_profiles: [],
    broadcast_usage: [],
    notifications: [],
  });
  m.service = { from: (t: string) => m.db.from(t), rpc: vi.fn(async () => ({ data: null, error: null })) };
});

const post = () => send(new NextRequest('https://example.test/api/broadcasts/send', {
  method: 'POST', body: JSON.stringify({ business_id: BIZ, message: 'Hello', phones: [PHONE] }),
}));

describe('own-number limit through POST /api/broadcasts/send (AC7)', () => {
  it.each([
    ['shared', 403, false],
    ['own', 200, true],
    ['own_read_fails', 403, false],
  ] as const)('over the limit, %s shop: status %i, sent=%s', async (scenario, status, sends) => {
    m.scenario = scenario;
    const res = await post();
    expect(res.status).toBe(status);
    if (sends) {
      expect(m.delivered).toEqual([PHONE]);
    } else {
      expect(m.delivered).toEqual([]);
      expect((await res.json()).message).toMatch(/^Monthly conversation limit reached \(100000\/200\)/);
    }
    expect(m.reads[0]).toContain('svc_own_number_in_use');
    expect(vi.mocked(checkConversationLimit)).toHaveBeenCalledTimes(1);
    expect(m.seen[0]).toBe(m.service);
  });
});
