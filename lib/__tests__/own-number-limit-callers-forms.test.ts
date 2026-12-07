/**
 * Own-number S4 part C, AC7 — caller: POST /api/forms/send (app/api/forms/send/route.ts:197).
 *
 * Real route on the in-memory database (setup after forms-send-591.test.ts). checkConversationLimit is the
 * REAL guard on the scenario database (helpers/own-number-limit-callers.ts). Over the limit: shared is
 * refused (403, no send), own number sends the form link, own number with a failed read is refused. The
 * client the route passes is the service client instance.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { createMemoryDb, type MemoryDb } from './helpers/memory-db';
import type { LimitState } from './helpers/own-number-limit-callers';

const net = vi.hoisted(() => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => { throw new Error('NETWORK-DENY'); }) as typeof fetch;
  return { restore: () => { globalThis.fetch = original; } };
});
afterAll(() => net.restore());

const m = vi.hoisted(() => ({
  db: null as unknown as MemoryDb,
  service: null as unknown as Record<string, unknown>,
  text: vi.fn(), template: vi.fn(),
  scenario: 'shared', seen: [] as unknown[], reads: [] as string[][],
}) as LimitState & { db: MemoryDb; service: Record<string, unknown>; text: ReturnType<typeof vi.fn>; template: ReturnType<typeof vi.fn> });
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'owner-a' } } }) }, from: (t: string) => m.db.from(t) }),
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => m.service }));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: async () => null, getRateLimitKey: () => 'k' }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/platformSettings', () => ({
  loadPlatformSettings: async () => ({ conversation_limits: { free: 200, growth: 1000, business: 5000 } }),
}));
vi.mock('@/lib/bot/conversation-guard', async (io) => (await import('./helpers/own-number-limit-callers')).limitGuardMock(io, m));
vi.mock('@/lib/channels/channel-resolver', () => ({
  ChannelResolver: class {
    async resolveByBusinessId(businessId: string) {
      return {
        channel: { id: `chan-${businessId}`, channel_type: 'shared', business_id: null },
        cloud: { getTemplates: vi.fn() },
        sender: { sendText: m.text, sendTemplate: m.template },
      };
    }
  },
}));

import { POST as send } from '@/app/api/forms/send/route';
import { checkConversationLimit } from '@/lib/bot/conversation-guard';
import { OVER_LIMIT_CASES } from './helpers/own-number-limit-callers';

const BIZ = 'biz-a';
const P1 = '+2348031111111';

beforeEach(() => {
  vi.clearAllMocks();
  m.seen = []; m.reads = [];
  m.text.mockResolvedValue({ success: true, messageId: 'wamid.text' });
  m.template.mockResolvedValue({ success: true, messageId: 'wamid.tpl' });
  m.db = createMemoryDb({
    businesses: [{ id: BIZ, owner_id: 'owner-a', name: 'Ada Salon', country_code: 'NG' }],
    forms: [{ id: 'form-a', business_id: BIZ, title: 'Guest list', description: 'Tell us', token: 'tokA', is_active: true, fields: [], settings: {} }],
    customer_consents: [{ business_id: BIZ, phone: P1, channel: 'whatsapp', purpose: 'marketing', status: 'granted', expires_at: null, created_at: new Date(Date.now() - 10_000).toISOString() }],
    messaging_opt_outs: [],
    // Inside the 24-hour window, so the link goes as text.
    whatsapp_inbound_receipts: [{ channel_id: `chan-${BIZ}`, sender_phone: P1.slice(1), provider_timestamp: new Date(Date.now() - 3_600_000).toISOString() }],
    notifications: [],
    form_sends: [],
    customer_profiles: [],
    bot_sessions: [],
  });
  m.service = { from: (t: string) => m.db.from(t), rpc: vi.fn(async () => ({ data: null, error: null })) };
});

describe('own-number limit through POST /api/forms/send (AC7)', () => {
  it.each(OVER_LIMIT_CASES)('over the limit, %s shop: sends=%s', async (scenario, sends) => {
    m.scenario = scenario;
    const res = await send(new NextRequest('https://example.test/api/forms/send', {
      method: 'POST', body: JSON.stringify({ formId: 'form-a', businessId: BIZ, phone: P1 }),
    }));
    const body = await res.json();
    if (sends) {
      expect(res.status).toBe(200);
      expect(body).toMatchObject({ success: true, sent: 1 });
      expect(m.text).toHaveBeenCalledWith(expect.objectContaining({ to: P1.slice(1) }));
    } else {
      expect(res.status).toBe(403);
      expect(body.error).toBe('Monthly conversation limit reached (100000/200).');
      expect(m.text).not.toHaveBeenCalled();
      expect(m.template).not.toHaveBeenCalled();
      expect(m.db.tables.form_sends).toHaveLength(0);
    }
    expect(m.reads[0]).toContain('svc_own_number_in_use');
    expect(vi.mocked(checkConversationLimit)).toHaveBeenCalledTimes(1);
    expect(m.seen[0]).toBe(m.service);
  });
});
