/**
 * Own-number S4 part C, AC7 — caller: GET /api/cron/scheduled-form-sends
 * (app/api/cron/scheduled-form-sends/route.ts:143).
 *
 * Real cron route on the in-memory database (setup after forms-scheduled-send-591.test.ts).
 * checkConversationLimit is the REAL guard on the scenario database (helpers/own-number-limit-callers.ts).
 * Over the limit: shared ends the send unsent, own number sends it, own number with a failed read ends it
 * unsent. The client the cron passes is the service client instance (`db`).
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
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => m.service }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn() }));
vi.mock('@/lib/cron-auth', () => ({ verifyCronAuth: () => null }));
vi.mock('@/lib/platformSettings', () => ({
  loadPlatformSettings: async () => ({ conversation_limits: { free: 200, growth: 1000, business: 5000 } }),
}));
vi.mock('@/lib/bot/conversation-guard', async (io) => (await import('./helpers/own-number-limit-callers')).limitGuardMock(io, m));
vi.mock('@/lib/channels/channel-resolver', () => ({
  ChannelResolver: class {
    async resolveByBusinessId(businessId: string) {
      return { channel: { id: `chan-${businessId}`, channel_type: 'dedicated', business_id: businessId }, cloud: { getTemplates: vi.fn() }, sender: { sendText: m.text, sendTemplate: m.template } };
    }
  },
}));

import { GET as cron } from '@/app/api/cron/scheduled-form-sends/route';
import { checkConversationLimit } from '@/lib/bot/conversation-guard';
import { OVER_LIMIT_CASES } from './helpers/own-number-limit-callers';

const BIZ = 'biz-a';
const FORM = '33333333-3333-4333-a333-333333333333';
const P1 = '+2348031111111';

beforeEach(() => {
  vi.clearAllMocks();
  m.seen = []; m.reads = [];
  m.text.mockResolvedValue({ success: true, messageId: 'w-text' });
  m.template.mockResolvedValue({ success: true, messageId: 'w-tpl' });
  m.db = createMemoryDb({
    businesses: [{ id: BIZ, owner_id: 'owner-a', name: 'Ada Salon', country_code: 'NG' }],
    forms: [{ id: FORM, business_id: BIZ, title: 'Guest list', description: null, token: 'tokA', is_active: true, settings: {} }],
    customer_consents: [{ business_id: BIZ, phone: P1, channel: 'whatsapp', purpose: 'marketing', status: 'granted', expires_at: null, created_at: new Date(Date.now() - 60_000).toISOString() }],
    messaging_opt_outs: [], notifications: [], form_responses: [],
    // Inside the 24-hour window, so the link goes as text.
    whatsapp_inbound_receipts: [{ channel_id: `chan-${BIZ}`, sender_phone: P1.slice(1), provider_timestamp: new Date(Date.now() - 3_600_000).toISOString() }],
    form_sends: [{
      id: 'send-1', business_id: BIZ, form_id: FORM, template_name: null, recipients: [P1], results: [],
      sent_count: 0, failed_count: 0, skipped_count: 0, status: 'scheduled',
      scheduled_at: new Date(Date.now() - 1000).toISOString(), updated_at: new Date(Date.now() - 1000).toISOString(),
    }],
  });
  m.service = { from: (t: string) => m.db.from(t) };
});

describe('own-number limit through the scheduled-form-sends cron (AC7)', () => {
  it.each(OVER_LIMIT_CASES)('over the limit, %s shop: sends=%s', async (scenario, sends) => {
    m.scenario = scenario;
    const res = await cron(new NextRequest('https://example.test/api/cron/scheduled-form-sends'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ processed: 1 });
    const row = m.db.tables.form_sends[0];
    if (sends) {
      expect(m.text).toHaveBeenCalledWith(expect.objectContaining({ to: P1.slice(1) }));
      expect(row).toMatchObject({ status: 'sent', sent_count: 1 });
    } else {
      expect(m.text).not.toHaveBeenCalled();
      expect(m.template).not.toHaveBeenCalled();
      expect(row.status).toBe('failed');
      expect(row.error_message).toBe('Nothing was sent because the monthly conversation limit was reached.');
    }
    expect(m.reads[0]).toContain('svc_own_number_in_use');
    expect(vi.mocked(checkConversationLimit)).toHaveBeenCalledTimes(1);
    expect(m.seen[0]).toBe(m.service);
  });
});
