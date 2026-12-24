/**
 * #1193 F9, F29, F31, F12 items 9–10, S11: owner WhatsApp alerts are never free text.
 * Real notify-owner, real queueMerchantAlert, real notifyCustomerChargeFailed and the real
 * low-stock cron; only the database, email, channel and delivery boundaries are doubles.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({ deliver: vi.fn(), sendEmail: vi.fn(), sendOrEmail: vi.fn(), db: null as any }));
vi.mock('@/lib/merchant-notifications/delivery', () => ({ deliverMerchantNotification: mocks.deliver }));
vi.mock('@/lib/email/client', () => ({ sendEmail: mocks.sendEmail }));
vi.mock('@/lib/channels/send-or-email', () => ({ sendOrEmail: mocks.sendOrEmail, findCustomerEmail: vi.fn(async () => null) }));
vi.mock('@/lib/channels/channel-resolver', () => ({ ChannelResolver: class { resolveByBusinessId = vi.fn(async () => null); } }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => mocks.db }));
vi.mock('@/lib/cron-auth', () => ({ verifyCronAuth: () => null }));
vi.mock('@/lib/logger', () => ({ logger: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() } }));

import {
  notifyOwnerNewOrder, notifyOwnerNewBooking, notifyOwnerNewTicketSale, notifyOwnerNewDonation, notifyOwnerNewPayment,
  notifyOwnerNewInvoicePayment, notifyOwnerNewQueueCheckin, notifyOwnerNewQuoteRequest, notifyOwnerGeneric,
} from '../shared/notify-owner';
import { notifyCustomerChargeFailed } from '@/lib/payments/notify-charge-failed';
import { GET as lowStockCron } from '@/app/api/cron/low-stock-alerts/route';

/** Database double: owner has WhatsApp alerts "on" in the owner-writable columns (legacy state). */
function makeDb(extra: Record<string, unknown[]> = {}) {
  const tables: Record<string, unknown> = {
    businesses: { phone: '+2348011111111', owner_id: 'u', wa_method: 'shared', whatsapp_channel_id: null, subscription_tier: 'free', metadata: null, profiles: { email: 'owner@test.com', phone: '+2348022222222' }, name: 'Shop' },
    whatsapp_config: { notify_email_enabled: true, notify_sound_enabled: true, notify_whatsapp_enabled: true, notify_whatsapp_phone: '+2348033333333', notify_monthly_count: 0 },
    customer_subscriptions: { id: 'sub-1', business_id: 'biz', charge_count: 3, customer_name: 'Ada' },
    subscription_charges: [],
    ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [k, v])),
  };
  const builder = (table: string) => {
    const q: any = {};
    for (const m of ['select', 'eq', 'is', 'not', 'gte', 'limit', 'in', 'order', 'update']) q[m] = vi.fn(() => q);
    const row = tables[table];
    q.single = vi.fn(async () => ({ data: Array.isArray(row) ? row[0] ?? null : row ?? null, error: null }));
    q.maybeSingle = q.single;
    q.then = (resolve: (v: unknown) => unknown) => resolve({ data: Array.isArray(row) ? row : row ? [row] : [], error: null });
    return q;
  };
  const rpc = vi.fn(async (name: string) => {
    if (name === 'svc_enqueue_merchant_alert') return { data: ['d-1'], error: null };
    if (name === 'svc_claim_merchant_alert') return { data: { id: 'd-1', claim_token: 'c' }, error: null };
    return { data: null, error: null };
  });
  // Supabase stand-in: typed `any` like makeSender() below, so it is both accepted where the
  // notify-owner functions want a SupabaseClient and inspectable as a mock (db.rpc.mock.calls).
  return { from: vi.fn(builder), rpc } as any;
}
function makeSender() {
  return { sendText: vi.fn(async () => ({})), sendImage: vi.fn(async () => ({})), sendTemplate: vi.fn(async () => ({})) } as any;
}
const base = (db: any, sender: any) => ({ supabase: db, sender, businessId: 'biz', businessName: 'Shop', countryCode: 'NG' as const });
const enqueues = (db: any) => db.rpc.mock.calls.filter((c: any[]) => c[0] === 'svc_enqueue_merchant_alert').map((c: any[]) => c[1]);

beforeEach(() => {
  vi.clearAllMocks();
  process.env.MERCHANT_NOTIFICATIONS_ENABLED = 'true';
  mocks.sendEmail.mockResolvedValue({ success: true });
  mocks.deliver.mockResolvedValue('accepted');
  mocks.sendOrEmail.mockResolvedValue({});
});

describe('#1193 owner WhatsApp alerts', () => {
  it('F29/F9: no notify-owner function ever sends free-form WhatsApp text or images, even with legacy columns on', async () => {
    const db = makeDb(); const sender = makeSender();
    await notifyOwnerNewOrder({ ...base(db, sender), referenceCode: 'R1', customerName: 'Ada', items: [{ name: 'Rice', quantity: 1, price: 10 }], totalAmount: 10, paymentPending: true });
    await notifyOwnerNewBooking({ ...base(db, sender), referenceCode: 'R2', customerName: 'Ada', date: 'd', time: 't', quantity: 1, quantityLabel: 'guest' });
    await notifyOwnerNewTicketSale({ ...base(db, sender), referenceCode: 'R3', customerName: 'Ada', eventName: 'E', quantity: 1, totalAmount: 5 });
    await notifyOwnerNewDonation({ ...base(db, sender), referenceCode: 'R4', donorName: null, amount: 5 });
    await notifyOwnerNewPayment({ ...base(db, sender), referenceCode: 'R5', customerName: 'Ada', amount: 5, categoryName: 'Tithe' });
    await notifyOwnerNewInvoicePayment({ ...base(db, sender), referenceCode: 'R6', customerName: 'Ada', amount: 5, invoiceNumber: 'INV' });
    await notifyOwnerNewQuoteRequest({ ...base(db, sender), customerName: 'Ada', customerPhone: '+234', items: [], estimatedSubtotal: 5, customOrderData: { style_photo_url: 'https://x/y.png' }, quoteId: 'q-1' });
    await notifyOwnerNewQueueCheckin({ supabase: db, sender, businessId: 'biz', businessName: 'Shop', customerName: 'Ada', queueNumber: 4, entryId: 'e-1' });
    await notifyOwnerGeneric({ supabase: db, sender, businessId: 'biz', subject: 's', emailHtml: '<p>x</p>', whatsappText: 'free text' });
    expect(sender.sendText).not.toHaveBeenCalled();
    expect(sender.sendImage).not.toHaveBeenCalled();
    // Email alerts still go (B2, F3).
    expect(mocks.sendEmail).toHaveBeenCalled();
  });

  it('F31/Q10c: an unpaid order at creation and the #511-captured events queue no inline WhatsApp alert', async () => {
    const db = makeDb(); const sender = makeSender();
    await notifyOwnerNewOrder({ ...base(db, sender), referenceCode: 'R1', customerName: 'Ada', items: [], totalAmount: 10, paymentPending: true });
    await notifyOwnerNewBooking({ ...base(db, sender), referenceCode: 'R2', customerName: 'Ada', date: 'd', time: 't', quantity: 1, quantityLabel: 'guest' });
    await notifyOwnerNewPayment({ ...base(db, sender), referenceCode: 'R5', customerName: 'Ada', amount: 5, categoryName: 'Tithe' });
    expect(enqueues(db)).toEqual([]);
  });

  it('F12 item 10: quote request, queue check-in and refund request queue one paid template alert each, keyed per record', async () => {
    const db = makeDb(); const sender = makeSender();
    await notifyOwnerNewQuoteRequest({ ...base(db, sender), customerName: 'Ada', customerPhone: '+234', items: [], estimatedSubtotal: 5, quoteId: 'q-1' });
    await notifyOwnerNewQueueCheckin({ supabase: db, sender, businessId: 'biz', businessName: 'Shop', customerName: 'Ada', queueNumber: 4, entryId: 'e-1' });
    await notifyOwnerGeneric({ supabase: db, sender, businessId: 'biz', subject: 's', emailHtml: 'x', whatsappText: 'x',
      whatsappAlert: { kind: 'refund_request', eventKey: 'refund:p-1', title: 'New refund request', reference: 'Ada', detail: 'd' } });
    expect(enqueues(db)).toEqual([
      expect.objectContaining({ p_business_id: 'biz', p_kind: 'new_inquiry', p_event_key: 'quote:q-1', p_source_table: 'alert_events' }),
      expect.objectContaining({ p_kind: 'new_queue_checkin', p_event_key: 'queue:e-1', p_reference: '#4' }),
      expect.objectContaining({ p_kind: 'refund_request', p_event_key: 'refund:p-1' }),
    ]);
    // Each queued row is delivered inline through the #511 template delivery.
    expect(mocks.deliver).toHaveBeenCalledTimes(3);
  });

  it('generic notices without an approved alert kind (feedback, poll, survey, contracts) are email only', async () => {
    const db = makeDb(); const sender = makeSender();
    await notifyOwnerGeneric({ supabase: db, sender, businessId: 'biz', subject: 'Feedback', emailHtml: 'x', whatsappText: 'x' });
    expect(enqueues(db)).toEqual([]);
    expect(mocks.sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'owner@test.com', subject: 'Feedback' }));
  });

  it('rollout flag off: nothing is queued or sent', async () => {
    process.env.MERCHANT_NOTIFICATIONS_ENABLED = '';
    const db = makeDb(); const sender = makeSender();
    await notifyOwnerNewQueueCheckin({ supabase: db, sender, businessId: 'biz', businessName: 'Shop', customerName: 'Ada', queueNumber: 4, entryId: 'e-1' });
    expect(db.rpc).not.toHaveBeenCalled();
    expect(sender.sendText).not.toHaveBeenCalled();
  });

  it('F12 item 9 / S11: a failed renewal alerts the merchant keyed on subscription + successful-charge count (shared by retries)', async () => {
    const db = makeDb();
    const opts = { subscriptionId: 'sub-1', businessId: 'biz', customerPhone: '+2348044444444', amount: 50, currency: 'NGN', gateway: 'paystack' };
    await notifyCustomerChargeFailed(db as any, opts);
    await notifyCustomerChargeFailed(db as any, opts); // retry attempt of the same cycle
    const keys = enqueues(db).map((a: any) => a.p_event_key);
    expect(keys).toEqual(['renewal_failed:sub-1:3', 'renewal_failed:sub-1:3']); // same key → the database keeps one row
    expect(enqueues(db)[0]).toMatchObject({ p_kind: 'renewal_failed', p_business_id: 'biz' });
    // Queued only: the payment webhook is not slowed by a Meta send; the dispatcher delivers it.
    expect(mocks.deliver).not.toHaveBeenCalled();
  });

  it('F29: the low-stock cron queues a paid template alert and sends no free text', async () => {
    const product = { id: 'p1', name: 'Rice', stock_quantity: 1, low_stock_threshold: 5, business_id: 'biz',
      businesses: { name: 'Shop', phone: '+2348011111111', owner_id: 'u', metadata: null, profiles: { phone: '+2348022222222', email: 'owner@test.com' } } };
    mocks.db = makeDb({ products: [product] });
    const res = await lowStockCron(new NextRequest('https://www.waaiio.com/api/cron/low-stock-alerts'));
    expect(res.status).toBe(200);
    expect(enqueues(mocks.db)).toEqual([expect.objectContaining({ p_kind: 'low_stock', p_business_id: 'biz', p_reference: '1 product', p_event_key: expect.stringMatching(/^low_stock:\d{4}-\d{2}-\d{2}:[0-9a-f]{32}$/) })]);
    expect(mocks.sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'owner@test.com' }));
  });
});
