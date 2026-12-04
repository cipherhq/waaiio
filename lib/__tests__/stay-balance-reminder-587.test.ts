/**
 * M587: the day-before balance reminder for a stay sends a Waaiio balance link
 * (marked, so the stay accepts the payment) for the amount still owed, worked
 * out like Request balance (#381: total less successful payments, net of
 * refunds). A stay with nothing left to pay gets no reminder.
 *
 * Real cron route over an in-memory database; faked: the WhatsApp sender,
 * email, cron auth and the payment link creation (its call is what is checked).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryDb } from './helpers/memory-db';

const h = vi.hoisted(() => {
  const sent: Array<{ to: string; text?: string }> = [];
  const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
  return {
    sent, quiet,
    initializePayment: vi.fn(async () => ({ url: 'https://www.waaiio.com/api/pay?ref=balance', reference: 'ref-balance' })),
    sender: { sendText: async (m: { to: string; text?: string }) => { sent.push(m); return { success: true, messageId: 'wamid.1' }; } },
  };
});
vi.mock('@/lib/logger', () => ({ logger: { ...h.quiet, withContext: () => h.quiet } }));
vi.mock('@/lib/observability/report-failure', () => ({ reportFailure: vi.fn() }));
vi.mock('@/lib/cron-auth', () => ({ verifyCronAuth: () => null }));
vi.mock('@/lib/email/client', () => ({ sendEmail: vi.fn(async () => ({ success: true })) }));
vi.mock('@/lib/sms/bulksms-ng', () => ({ sendSms: vi.fn(async () => ({ sent: true })), isSmsEligible: () => false }));
vi.mock('@/lib/bot/conversation-guard', () => ({
  checkConversationLimit: vi.fn(async () => ({ allowed: true })), trackOutboundMessage: vi.fn(),
}));
vi.mock('@/lib/bot/flows/shared/payment', () => ({ initializePayment: h.initializePayment }));
vi.mock('@/lib/channels/channel-resolver', () => ({
  ChannelResolver: class {
    async resolveByBusinessId() { return { channel: { id: 'ch-1', channel_type: 'dedicated', phone_number_id: 'pn-1' }, sender: h.sender }; }
  },
}));

const BIZ = '11111111-1111-4111-8111-111111111111';
const NOW = new Date('2026-12-04T09:00:00Z');
const TOMORROW = '2026-12-05';
const PHONE = { owing: '2348011111111', paid: '2348022222222' };
const req = () => new Request('http://localhost/api/cron/balance-reminder') as never;

function world() {
  const stay = (id: string, phone: string) => ({
    id, business_id: BIZ, check_in: TOMORROW, status: 'confirmed', deposit_status: 'paid',
    total_amount: 50000, deposit_amount: 10000, guest_phone: phone, guest_name: 'Ada', reference_code: `RES-${id}`,
    businesses: { name: 'Lagos Suites', country_code: 'NG', payment_gateway: 'paystack' },
  });
  return createMemoryDb({
    reservations: [stay('stay-owing', PHONE.owing), stay('stay-paid', PHONE.paid)],
    payments: [
      // stay-owing: deposit 10,000, of which 2,000 refunded -> 42,000 still owed
      { id: 'p1', reservation_id: 'stay-owing', amount: 10000, refund_amount: 2000, status: 'success' },
      { id: 'p2', reservation_id: 'stay-owing', amount: 5000, refund_amount: 0, status: 'failed' },
      // stay-paid: deposit plus a balance already paid
      { id: 'p3', reservation_id: 'stay-paid', amount: 10000, refund_amount: 0, status: 'success' },
      { id: 'p4', reservation_id: 'stay-paid', amount: 40000, refund_amount: 0, status: 'success' },
    ],
    profiles: [{ id: 'user-owing', phone: `+${PHONE.owing}` }, { id: 'user-paid', phone: `+${PHONE.paid}` }],
    bookings: [], whatsapp_config: [], customer_profiles: [], customer_suspensions: [], orders: [],
  });
}

beforeEach(() => {
  h.sent.length = 0;
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => { vi.useRealTimers(); });

describe('stay balance reminder (M587)', () => {
  it('sends a marked balance link for the amount still owed, and nothing for a stay already paid', async () => {
    const db = world();
    vi.doMock('@/lib/supabase/service', () => ({ createServiceClient: () => db }));
    vi.resetModules();
    const { GET } = await import('@/app/api/cron/balance-reminder/route');
    await GET(req());

    expect(h.initializePayment).toHaveBeenCalledTimes(1);
    const opts = (h.initializePayment.mock.calls as unknown as Array<[unknown, Record<string, unknown>]>)[0][1];
    expect(opts).toMatchObject({ reservationId: 'stay-owing', amount: 42000, balanceRequest: true, businessId: BIZ });
    expect(opts).not.toHaveProperty('bookingId');
    expect(h.sent.map(s => s.to)).toEqual([PHONE.owing]);
    expect(h.sent[0].text).toContain('42,000');
    expect(h.sent[0].text).toContain('https://www.waaiio.com/api/pay?ref=balance');
  });
});
