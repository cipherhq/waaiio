/**
 * Rich confirmed-booking merchant alert (Owner approved 2026-12-15). Real delivery + booking-alert
 * modules; the database, channel resolver and Meta sender are doubles. Filters are applied by the
 * double, so a read that forgets its business scope finds nothing.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ resolve: vi.fn(), sendTemplate: vi.fn(), getTemplates: vi.fn() }));
vi.mock('@/lib/email/client', () => ({ sendEmail: vi.fn() }));
vi.mock('@/lib/channels/channel-resolver', () => ({ ChannelResolver: class { resolveByChannelIdForBusiness = mocks.resolve; } }));
import { deliverMerchantNotification } from '@/lib/merchant-notifications/delivery';
import {
  BOOKING_ALERT_PARAM_MAX, BOOKING_ALERT_TEMPLATE_DEFINITION, bookingPaymentWords, loadBookingAlertParams, whenWords,
} from '@/lib/merchant-notifications/booking-alert';
import { lintTemplateDefinition } from '@/lib/merchant-notifications/order-alert';
import { MERCHANT_ALERT_TEMPLATE_NAMES, type MerchantNotificationDelivery } from '@/lib/merchant-notifications/types';

type Row = Record<string, unknown>;
const BIZ = 'biz-a', OTHER = 'biz-b', BOOKING = 'booking-1';
let tables: Record<string, Row[]>;
let failTable: string | null;

function makeDb() {
  const rpc = vi.fn(async (name: string) => ({ data: name === 'svc_fence_merchant_alert' ? { dispatched: true, config_version_id: 'cfg', cost_minor: 1300, currency: 'NGN' } : true, error: null }));
  const from = vi.fn((table: string) => {
    const filters: Array<(r: Row) => boolean> = [];
    const result = () => failTable === table ? { data: null, error: { message: 'down' } } : { data: (tables[table] ?? []).filter(r => filters.every(f => f(r))), error: null };
    const q: any = {
      select: () => q,
      eq: (c: string, v: unknown) => { filters.push(r => r[c] === v); return q; },
      in: (c: string, v: unknown[]) => { filters.push(r => v.includes(r[c])); return q; },
      limit: () => q,
      maybeSingle: async () => { const r = result(); return r.error ? r : { data: r.data![0] ?? null, error: null }; },
      single: async () => { const r = result(); return r.error ? r : { data: r.data![0] ?? null, error: r.data![0] ? null : { message: 'none' } }; },
      then: (ok: (v: unknown) => unknown) => Promise.resolve(result()).then(ok),
    };
    return q;
  });
  return { from, rpc } as any;
}
const booking = (over: Row = {}): Row => ({
  id: BOOKING, business_id: BIZ, reference_code: 'WA-BK-6643', date: '2026-12-16', time: '14:00:00', service_id: 's1',
  appointment_id: null, user_id: 'u1', guest_name: null, flow_type: 'scheduling', total_amount: 20000, deposit_amount: 5000, deposit_status: 'paid', status: 'confirmed', ...over,
});
function seed(over: Row = {}) {
  tables = {
    businesses: [{ id: BIZ, name: 'TestBiz', country_code: 'NG' }],
    bookings: [booking(over)],
    services: [{ id: 's1', business_id: BIZ, name: 'Haircut' }],
    appointments: [{ id: 'a1', business_id: BIZ, name: 'Gel manicure' }],
    payments: [{ id: 'pay1', booking_id: BOOKING, business_id: BIZ, status: 'success', amount: 5000, refund_amount: 0 }],
    profiles: [{ id: 'u1', first_name: 'Ada Obi' }],
  };
}
const load = () => loadBookingAlertParams(makeDb(), BIZ, BOOKING, 'TestBiz');
const approved = (name: string) => ({ name, status: 'APPROVED', category: 'UTILITY', language: 'en' });
const delivery = (over: Partial<MerchantNotificationDelivery> = {}): MerchantNotificationDelivery => ({
  id: 'd', business_id: BIZ, recipient_id: 'r', channel: 'whatsapp', address: '+2348012345678', whatsapp_channel_id: 'c', event: 'appointment',
  source_table: 'bookings', source_id: BOOKING, claim_token: 'claim',
  payload: { title: 'Appointment confirmed', reference: 'WA-BK-6643', detail: 'View your dashboard for the schedule and customer details.' }, ...over,
});

beforeEach(() => {
  vi.clearAllMocks(); seed(); failTable = null;
  process.env.MERCHANT_NOTIFICATIONS_ENABLED = 'true';
  mocks.sendTemplate.mockResolvedValue({ success: true, messageId: 'wamid.1' });
  mocks.getTemplates.mockResolvedValue({ data: [approved('name_waaiio_merchant_alert_v1'), approved('waaiio_booking_alert_v1')] });
  mocks.resolve.mockResolvedValue({ sender: { sendTemplate: mocks.sendTemplate }, cloud: { getTemplates: mocks.getTemplates } });
});

describe('booking template definition', () => {
  it('has the Owner-approved wording exactly and passes the pre-submit Meta checks', () => {
    expect(lintTemplateDefinition(BOOKING_ALERT_TEMPLATE_DEFINITION, BOOKING_ALERT_PARAM_MAX)).toEqual([]);
    expect(BOOKING_ALERT_TEMPLATE_DEFINITION).toMatchObject({ name: 'waaiio_booking_alert_v1', category: 'UTILITY', language: 'en' });
    const [body, footer, buttons] = BOOKING_ALERT_TEMPLATE_DEFINITION.components;
    expect(body.text).toBe([
      '📅 *Booking confirmed for {{1}}*', '', 'Booking {{2}} for {{3}}.', '',
      '💇 Service: {{4}}', '🕒 When: {{5}}', '💰 Payment: {{6}}', '',
      'Please open your Waaiio dashboard to see or manage this booking.',
    ].join('\n'));
    expect(footer).toEqual({ type: 'FOOTER', text: 'Reply STOP to stop these alerts' });
    expect(buttons.buttons).toEqual([{ type: 'URL', text: 'View bookings', url: 'https://www.waaiio.com/dashboard/reservations' }]);
  });
  it('charged-alert counts include the booking template', () => {
    expect(MERCHANT_ALERT_TEMPLATE_NAMES).toContain('waaiio_booking_alert_v1');
  });
});

describe('booking alert values', () => {
  it('first name only, service, local date and time, deposit paid', async () => {
    expect(await load()).toEqual(['TestBiz', 'WA-BK-6643', 'Ada', 'Haircut', 'Wed 16 Dec, 2:00 PM', 'deposit paid, balance due']);
  });
  it.each([
    ['2026-12-16', '09:05', 'Wed 16 Dec, 9:05 AM'],
    ['2026-12-16', '00:30', 'Wed 16 Dec, 12:30 AM'],
    ['2026-12-16', '12:00:00', 'Wed 16 Dec, 12:00 PM'],
    ['2026-12-16', null, 'Wed 16 Dec'],
    ['2026-02-30', '10:00', 'see your dashboard'],
    [null, '10:00', 'see your dashboard'],
  ])('when %s %s → %s (no timezone shift)', (date, time, want) => {
    expect(whenWords(date, time)).toBe(want);
  });
  it.each([
    ['deposit then balance paid (Codex P2)', { total_amount: 20000, deposit_amount: 5000, deposit_status: 'paid' }, 20000, true, 'paid ✅'],
    ['deposit paid only', { total_amount: 20000, deposit_amount: 5000, deposit_status: 'paid' }, 5000, true, 'deposit paid, balance due'],
    ['deposit confirmed by hand, no payment row', { total_amount: 20000, deposit_amount: 5000, deposit_status: 'paid' }, 0, false, 'deposit paid, balance due'],
    ['partial refund keeps deposit_status paid (Codex P2)', { total_amount: 5000, deposit_amount: 5000, deposit_status: 'paid' }, 4000, true, 'deposit paid, balance due'],
    ['full refund keeps deposit_status paid', { total_amount: 5000, deposit_amount: 5000, deposit_status: 'paid' }, 0, true, 'not paid yet'],
    ['paid in full online, no deposit', { total_amount: 5000, deposit_amount: 0, deposit_status: 'none' }, 5000, true, 'paid ✅'],
    ['fully refunded', { total_amount: 5000, deposit_amount: 0, deposit_status: 'refunded' }, 0, true, 'not paid yet'],
    ['priced, nothing paid', { total_amount: 5000, deposit_amount: 0, deposit_status: 'none' }, 0, false, 'not paid yet'],
    ['deposit pending', { total_amount: 5000, deposit_amount: 1000, deposit_status: 'pending' }, 0, false, 'not paid yet'],
    ['no price known, something paid', { total_amount: null, deposit_amount: null, deposit_status: 'none' }, 3000, true, 'paid ✅'],
    ['no price known', { total_amount: null, deposit_amount: null, deposit_status: 'none' }, 0, false, 'see your dashboard'],
  ])('payment: %s', (_label, row, netPaid, history, want) => {
    expect(bookingPaymentWords(row as any, netPaid, history)).toBe(want);
  });
  it('package-covered booking (no payment of its own): paid, never "not paid yet" (Codex P2)', async () => {
    seed({ total_amount: 5000, deposit_amount: 0, deposit_status: 'none' });
    tables.payments = [];
    tables.package_redemptions = [{ id: 'pr', booking_id: BOOKING, business_id: BIZ, status: 'active' }];
    expect((await load())![5]).toBe('paid ✅');
    tables.package_redemptions = [{ id: 'pr', booking_id: BOOKING, business_id: BIZ, status: 'released' }];
    expect((await load())![5]).toBe('not paid yet');
    tables.package_redemptions = [{ id: 'pr', booking_id: BOOKING, business_id: OTHER, status: 'active' }];
    expect((await load())![5]).toBe('not paid yet');
  });
  it('drop-off service: placeholder date and time are never shown (Codex P2)', async () => {
    seed({ time: '00:00' });
    tables.services = [{ id: 's1', business_id: BIZ, name: 'Wig revamp', metadata: { is_dropoff: true } }];
    expect((await load())!.slice(3, 5)).toEqual(['Wig revamp', 'see your dashboard']);
    seed({ service_id: null, appointment_id: 'a1', time: '00:00' });
    tables.appointments = [{ id: 'a1', business_id: BIZ, name: 'Styling', metadata: { is_dropoff: true } }];
    expect((await load())![4]).toBe('see your dashboard');
  });
  it('partial refund before delivery: read from payment history, never "paid ✅"', async () => {
    seed({ total_amount: 5000, deposit_amount: 5000 });
    tables.payments = [{ id: 'p', booking_id: BOOKING, business_id: BIZ, status: 'success', amount: 5000, refund_amount: 1000 }];
    expect((await load())![5]).toBe('deposit paid, balance due');
  });
  it('balance paid later: reads "paid ✅" from the payment history, not the configured deposit', async () => {
    tables.payments.push({ id: 'pay2', booking_id: BOOKING, business_id: BIZ, status: 'success', amount: 15000, refund_amount: 0 });
    expect((await load())![5]).toBe('paid ✅');
  });
  it('appointment booking: service name comes from the appointment, scoped to the business (Codex P2)', async () => {
    seed({ service_id: null, appointment_id: 'a1' });
    expect((await load())![3]).toBe('Gel manicure');
    tables.appointments = [{ id: 'a1', business_id: OTHER, name: 'Secret' }];
    expect((await load())![3]).toBe('see your dashboard');
  });
  it('guest booking uses the guest first name; links and digits are never shown', async () => {
    seed({ user_id: null, guest_name: 'Tunde https://evil.example 0801' });
    expect((await load())![2]).toBe('Tunde');
  });
  it('missing service shows "see your dashboard"; another business\'s service is never read', async () => {
    tables.services = [{ id: 's1', business_id: OTHER, name: 'Secret' }];
    expect((await load())![3]).toBe('see your dashboard');
  });
  it('a booking of another business is never read', async () => {
    tables.bookings = [booking({ business_id: OTHER })];
    expect(await load()).toBeNull();
  });
  it('table reservation: no rich values, so the v1 alert is used (reviewer B P2-2)', async () => {
    seed({ flow_type: 'table_reservation', service_id: null });
    expect(await load()).toBeNull();
  });
  it('cent payments that sum to the total read "paid ✅" (no float drift)', () => {
    expect(bookingPaymentWords({ total_amount: 0.8, deposit_amount: 0, deposit_status: 'none' } as any, 0.7 + 0.1, true)).toBe('paid ✅');
  });
  it('a failed read returns null', async () => {
    failTable = 'payments';
    expect(await load()).toBeNull();
  });
});

describe('delivery uses the booking template before the dispatch fence', () => {
  const fenceIndex = (db: any) => db.rpc.mock.calls.findIndex((c: unknown[]) => c[0] === 'svc_fence_merchant_alert');
  it.each(['appointment', 'booking'] as const)('confirmed %s: sends the rich alert once, same billing pin', async (event) => {
    const db = makeDb();
    expect(await deliverMerchantNotification(db, delivery({ event }))).toBe('accepted');
    expect(mocks.sendTemplate).toHaveBeenCalledTimes(1);
    expect(mocks.sendTemplate).toHaveBeenCalledWith(expect.objectContaining({
      templateName: 'waaiio_booking_alert_v1', languageCode: 'en', messageCategory: 'utility', noRetry: true,
      configVersionId: 'cfg', estimatedCostMinor: 1300, currencyCode: 'NGN',
      templateParams: ['TestBiz', 'WA-BK-6643', 'Ada', 'Haircut', 'Wed 16 Dec, 2:00 PM', 'deposit paid, balance due'],
    }));
    const lastRead = Math.max(...db.from.mock.invocationCallOrder);
    expect(lastRead).toBeLessThan(db.rpc.mock.invocationCallOrder[fenceIndex(db)]);
  });
  it('booking template not approved: v1 alert exactly as before', async () => {
    mocks.getTemplates.mockResolvedValue({ data: [approved('name_waaiio_merchant_alert_v1')] });
    expect(await deliverMerchantNotification(makeDb(), delivery())).toBe('accepted');
    expect(mocks.sendTemplate.mock.calls[0][0]).toMatchObject({ templateName: 'name_waaiio_merchant_alert_v1',
      templateParams: ['TestBiz', 'Appointment confirmed', 'WA-BK-6643', 'View your dashboard for the schedule and customer details'] });
  });
  it('booking read fails: v1 alert', async () => {
    failTable = 'bookings';
    expect(await deliverMerchantNotification(makeDb(), delivery())).toBe('accepted');
    expect(mocks.sendTemplate.mock.calls[0][0].templateName).toBe('name_waaiio_merchant_alert_v1');
  });
  it('only the booking template approved and the read fails: pending, never sent', async () => {
    mocks.getTemplates.mockResolvedValue({ data: [approved('waaiio_booking_alert_v1')] });
    failTable = 'bookings';
    const db = makeDb();
    expect(await deliverMerchantNotification(db, delivery())).toBe('pending');
    expect(mocks.sendTemplate).not.toHaveBeenCalled();
    expect(fenceIndex(db)).toBe(-1);
  });
  it('reservations and payments keep v1 even when the booking template is approved', async () => {
    await deliverMerchantNotification(makeDb(), delivery({ event: 'booking', source_table: 'reservations' }));
    await deliverMerchantNotification(makeDb(), delivery({ event: 'payment', source_table: 'payments' }));
    expect(mocks.sendTemplate.mock.calls.map(c => c[0].templateName)).toEqual(['name_waaiio_merchant_alert_v1', 'name_waaiio_merchant_alert_v1']);
  });
  it('orders never use the booking template', async () => {
    await deliverMerchantNotification(makeDb(), delivery({ event: 'sale', source_table: 'orders' }));
    expect(mocks.sendTemplate.mock.calls[0][0].templateName).toBe('name_waaiio_merchant_alert_v1');
  });
});
