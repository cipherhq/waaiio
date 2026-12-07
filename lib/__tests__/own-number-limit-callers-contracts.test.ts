/**
 * Own-number S4 part C, AC7 — caller: POST /api/contracts/send (app/api/contracts/send/route.ts:193).
 *
 * The route runs for real on an in-memory database; checkConversationLimit is the REAL guard on the scenario
 * database (helpers/own-number-limit-callers.ts). Over the limit: shared is refused (403, no contract, no
 * send), own number creates the contract and sends, own number with a failed read is refused. The client the
 * route passes is the service client instance.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { createMemoryDb, type MemoryDb } from './helpers/memory-db';
import type { LimitState } from './helpers/own-number-limit-callers';

const m = vi.hoisted(() => ({
  db: null as unknown as MemoryDb,
  service: null as unknown as Record<string, unknown>,
  sent: [] as string[],
  scenario: 'shared', seen: [] as unknown[], reads: [] as string[][],
}) as LimitState & { db: MemoryDb; service: Record<string, unknown>; sent: string[] });
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'owner-a' } } }) } }),
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => m.service }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/capabilities/api-guard', () => ({ requireCapability: async () => ({ allowed: true }) }));
vi.mock('@/lib/platformSettings', () => ({
  loadPlatformSettings: async () => ({ contract_signing_hours: 72, conversation_limits: { free: 200, growth: 1000, business: 5000 } }),
}));
vi.mock('@/lib/bot/conversation-guard', async (io) => (await import('./helpers/own-number-limit-callers')).limitGuardMock(io, m));
vi.mock('@/lib/email/templates', () => ({ businessNotificationEmail: () => ({ html: '', subject: '' }) }));
vi.mock('@/lib/channels/channel-resolver', () => ({
  ChannelResolver: class {
    async resolveByBusinessId() {
      return { sender: { sendTemplate: async ({ to }: { to: string }) => { m.sent.push(to); return { success: true, messageId: 'wamid.1' }; } } };
    }
    async getSharedChannelForCountry() { return null; }
  },
}));
vi.mock('@/lib/channels/send-or-email', () => ({ findCustomerEmail: async () => null, sendOrEmail: async () => ({ whatsapp: 'failed', email: 'skipped' }) }));

import { POST as send } from '@/app/api/contracts/send/route';
import { checkConversationLimit } from '@/lib/bot/conversation-guard';
import { OVER_LIMIT_CASES } from './helpers/own-number-limit-callers';

const BIZ = 'biz-a';

beforeEach(() => {
  vi.clearAllMocks();
  m.sent = []; m.seen = []; m.reads = [];
  m.db = createMemoryDb({
    businesses: [{ id: BIZ, owner_id: 'owner-a', name: 'Ada Salon', country_code: 'NG' }],
    contracts: [],
  });
  m.service = { from: (t: string) => m.db.from(t) };
});

describe('own-number limit through POST /api/contracts/send (AC7)', () => {
  it.each(OVER_LIMIT_CASES)('over the limit, %s shop: sends=%s', async (scenario, sends) => {
    m.scenario = scenario;
    const res = await send(new NextRequest('https://example.test/api/contracts/send', {
      method: 'POST', body: JSON.stringify({ business_id: BIZ, title: 'Lease', signer_phone: '+2348031111111', signer_name: 'Ade' }),
    }));
    const body = await res.json();
    if (sends) {
      expect(res.status).toBe(200);
      expect(body.message_delivered).toBe(true);
      expect(m.sent).toEqual(['2348031111111']);
      expect(m.db.tables.contracts).toHaveLength(1);
    } else {
      expect(res.status).toBe(403);
      expect(body.error).toBe('Monthly conversation limit reached (100000/200). Upgrade for more.');
      expect(m.sent).toEqual([]);
      expect(m.db.tables.contracts).toHaveLength(0);
    }
    expect(m.reads[0]).toContain('svc_own_number_in_use');
    expect(vi.mocked(checkConversationLimit)).toHaveBeenCalledTimes(1);
    expect(m.seen[0]).toBe(m.service);
  });
});
