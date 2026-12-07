/**
 * Own-number S4 part C, AC7 — callers in GET /api/cron/reminders: booking reminders (route.ts:101) and
 * event reminders (route.ts:250).
 *
 * Real cron over the in-memory database (setup after customer-suspension-reminders-1103.test.ts); the real
 * sendOrEmail runs with a recording WhatsApp sender. checkConversationLimit is the REAL guard on the scenario
 * database (helpers/own-number-limit-callers.ts). Over the limit: shared sends no reminder and leaves it
 * unmarked, own number sends and marks it, own number with a failed read sends nothing. The client the cron
 * passes is the service client instance (`supabase`).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryDb, type MemoryDb } from './helpers/memory-db';
import type { LimitState } from './helpers/own-number-limit-callers';

const h = vi.hoisted(() => {
  const sent: Array<{ to: string; text?: string }> = [];
  const record = async (msg: { to: string; text?: string }) => { sent.push({ to: msg.to, text: msg.text }); return { success: true, messageId: 'wamid.x' }; };
  return {
    sent,
    db: null as unknown as MemoryDb,
    quiet: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    sender: { sendText: record, sendButtons: record, sendList: record, sendTemplate: record },
    scenario: 'shared', seen: [] as unknown[], reads: [] as string[][],
  } as LimitState & { sent: typeof sent; db: MemoryDb; quiet: Record<string, () => void>; sender: Record<string, typeof record> };
});
vi.mock('@/lib/logger', () => ({ logger: { ...h.quiet, withContext: () => h.quiet } }));
vi.mock('@/lib/observability/report-failure', () => ({ reportFailure: vi.fn() }));
vi.mock('@/lib/cron-auth', () => ({ verifyCronAuth: () => null }));
vi.mock('@/lib/email/client', () => ({ sendEmail: vi.fn(async () => ({ success: true })) }));
vi.mock('@/lib/sms/bulksms-ng', () => ({ sendSms: vi.fn(async () => ({ sent: true })), isSmsEligible: () => false }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => h.db }));
vi.mock('@/lib/platformSettings', () => ({
  loadPlatformSettings: async () => ({ conversation_limits: { free: 200, growth: 1000, business: 5000 } }),
}));
vi.mock('@/lib/bot/conversation-guard', async (io) => (await import('./helpers/own-number-limit-callers')).limitGuardMock(io, h));
vi.mock('@/lib/channels/channel-resolver', () => ({
  ChannelResolver: class {
    async resolveByBusinessId() { return { channel: { id: 'ch-1', channel_type: 'dedicated', phone_number_id: 'pn-1' }, sender: h.sender }; }
  },
}));

import { GET } from '@/app/api/cron/reminders/route';
import { checkConversationLimit } from '@/lib/bot/conversation-guard';
import { OVER_LIMIT_CASES } from './helpers/own-number-limit-callers';

const BIZ = '11111111-1111-4111-8111-111111111111';
const PHONE = '2348099999999';
const tomorrow = () => new Date(Date.now() + 86_400_000).toISOString().split('T')[0];
const req = () => new Request('http://localhost/api/cron/reminders') as never;

function world(kind: 'booking' | 'event') {
  return createMemoryDb({
    businesses: [{ id: BIZ, metadata: { reminder_hours: [24] }, subscription_tier: 'growth' }],
    bookings: kind === 'booking' ? [{
      id: 'bk-1', business_id: BIZ, date: tomorrow(), time: null, status: 'confirmed', guest_name: 'Ada',
      guest_phone: PHONE, guest_email: null, user_id: null, reference_code: 'REF-1',
      reminder_24h_sent: false, reminder_2h_sent: true, businesses: { name: 'Lagos Barbers' }, services: { name: 'Haircut' },
    }] : [],
    reservations: [],
    events: kind === 'event' ? [{ id: 'ev-1', business_id: BIZ, name: 'AfroFest', date: tomorrow(), time: '18:00', venue: 'Lagos', status: 'published', businesses: { name: 'AfroFest', country_code: 'NG' } }] : [],
    event_tickets: kind === 'event' ? [{ id: 'tk-1', event_id: 'ev-1', status: 'valid', reminder_sent: false, guest_name: 'Ada', guest_phone: PHONE, guest_email: null }] : [],
    parties: [], invoices: [], customer_profiles: [], orders: [], customer_suspensions: [],
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  h.sent.length = 0;
  h.seen = []; h.reads = [];
});

describe('own-number limit through the booking reminder (cron/reminders route.ts:101, AC7)', () => {
  it.each(OVER_LIMIT_CASES)('over the limit, %s shop: sends=%s', async (scenario, sends) => {
    h.scenario = scenario;
    h.db = world('booking');
    expect((await GET(req())).status).toBe(200);
    const booking = h.db.tables.bookings[0];
    if (sends) {
      expect(h.sent).toEqual([{ to: PHONE, text: expect.stringContaining('Haircut') }]);
      expect(booking.reminder_24h_sent).toBe(true);
    } else {
      expect(h.sent).toEqual([]);
      expect(booking.reminder_24h_sent).toBe(false);
    }
    expect(h.reads[0]).toContain('svc_own_number_in_use');
    expect(vi.mocked(checkConversationLimit)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(checkConversationLimit)).toHaveBeenCalledWith(h.db, BIZ);
    expect(h.seen[0]).toBe(h.db);
  });
});

describe('own-number limit through the event reminder (cron/reminders route.ts:250, AC7)', () => {
  it.each(OVER_LIMIT_CASES)('over the limit, %s shop: sends=%s', async (scenario, sends) => {
    h.scenario = scenario;
    h.db = world('event');
    expect((await GET(req())).status).toBe(200);
    const ticket = h.db.tables.event_tickets[0];
    if (sends) {
      expect(h.sent).toEqual([{ to: PHONE, text: expect.stringContaining('AfroFest') }]);
      expect(ticket.reminder_sent).toBe(true);
    } else {
      expect(h.sent).toEqual([]);
      expect(ticket.reminder_sent).toBe(false);
    }
    expect(h.reads[0]).toContain('svc_own_number_in_use');
    expect(vi.mocked(checkConversationLimit)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(checkConversationLimit)).toHaveBeenCalledWith(h.db, BIZ);
    expect(h.seen[0]).toBe(h.db);
  });
});
