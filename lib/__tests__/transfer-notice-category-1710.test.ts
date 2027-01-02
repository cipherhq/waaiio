/**
 * #1710: the customer's WhatsApp notice after a merchant confirms or rejects a bank transfer on
 * Pending Transfers was refused by the send guard (missing_message_category), so only the email
 * copy went out.
 *
 * Runs the real PATCH /api/dashboard/pending-transfers/[id] route and the real sendOrEmail.
 * The WhatsApp sender is a stub that behaves like the guard: a free-form send with no category is
 * refused. Also checks the customer gets exactly one notice, and none when the payment is not
 * actually confirmed (refused by the database, or already confirmed).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  rpc: vi.fn(),
  transfer: null as Record<string, unknown> | null,
  sendText: vi.fn(),
  sendEmail: vi.fn(async () => ({ success: true, id: 'e1' })),
  resolveByBusinessId: vi.fn(),
  resolveByChannelIdForBusiness: vi.fn(),
}));

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('@/lib/email/client', () => ({ sendEmail: h.sendEmail }));
vi.mock('@/lib/sms/send', () => ({ sendBusinessSms: vi.fn(async () => ({ status: 'skipped', reason: 'business_not_eligible' })) }));
vi.mock('@/lib/customer-block', () => ({ customerEmailSendBlocked: vi.fn(async () => false) }));
vi.mock('@/lib/channels/channel-resolver', () => ({
  ChannelResolver: class {
    resolveByBusinessId = h.resolveByBusinessId;
    resolveByChannelIdForBusiness = h.resolveByChannelIdForBusiness;
  },
}));
vi.mock('@/lib/shop/web-bank-merchant', () => ({
  classifyManagedTransfer: vi.fn(async () => ({ kind: 'legacy' })),
  resumeManagedFulfillment: vi.fn(),
}));
vi.mock('@/lib/payments/transfer-link-check', () => ({
  alreadyPaidOnline: vi.fn(async () => null),
  checkOpenLink: vi.fn(async () => null),
  REFUSED_BY_DATABASE: {},
}));
vi.mock('@/lib/bot/flows/shared/notifications', () => ({ createNotification: vi.fn(async () => undefined) }));
vi.mock('@/lib/intake/send', () => ({ deliverAfterBookingIntake: vi.fn(async () => undefined) }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'owner-1' } }, error: null }) },
    from: () => {
      const q: Record<string, unknown> = {};
      q.select = () => q;
      q.eq = () => q;
      q.maybeSingle = async () => ({ data: { id: 'biz-1', subscription_tier: 'pro' }, error: null });
      return q;
    },
  }),
}));
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    rpc: (...a: unknown[]) => h.rpc(...a),
    from: (table: string) => {
      const q: Record<string, unknown> = {};
      for (const m of ['select', 'eq', 'or', 'update', 'in', 'not', 'is', 'order', 'limit']) q[m] = () => q;
      const row = table === 'pending_transfers' ? h.transfer
        : table === 'businesses' ? { name: 'TestBiz', country_code: 'NG' }
        : null;
      q.maybeSingle = async () => ({ data: row, error: null });
      q.single = async () => ({ data: row, error: null });
      // customer email lookups (customer_profiles, bookings) find none; the pending_transfers update succeeds
      q.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(resolve);
      return q;
    },
  }),
}));

import { PATCH } from '@/app/api/dashboard/pending-transfers/[id]/route';

/** Like the send guard: a free-form WhatsApp text with no message category is refused. */
function guardedSendText(msg: { messageCategory?: string }) {
  if (!msg.messageCategory) {
    return Promise.reject(new Error('Financial authorization denied: missing_message_category'));
  }
  return Promise.resolve({ success: true, messageId: 'wamid.1' });
}

function nonOrderTransfer(status = 'pending') {
  return {
    id: 'xf-1', order_id: null, booking_id: 'book-1', invoice_id: null, business_id: 'biz-1',
    customer_phone: '+2348000000001', status, metadata: {}, reference_code: 'WA-CA01',
    expected_amount: 500000, currency: 'NGN',
  };
}

function orderTransfer() {
  return { ...nonOrderTransfer(), id: 'xf-2', order_id: 'ord-1', booking_id: null, metadata: { _inbound_channel_id: 'ch-a' } };
}

async function patch(id: string, body: Record<string, unknown>) {
  const req = new Request('http://x', { method: 'PATCH', body: JSON.stringify({ business_id: 'biz-1', ...body }) });
  return PATCH(req as never, { params: Promise.resolve({ id }) });
}

beforeEach(() => {
  h.rpc.mockReset();
  h.sendText.mockReset().mockImplementation(guardedSendText);
  h.sendEmail.mockClear();
  h.resolveByBusinessId.mockReset().mockResolvedValue({ sender: { sendText: h.sendText } });
  h.resolveByChannelIdForBusiness.mockReset().mockResolvedValue({ sender: { sendText: h.sendText } });
  h.transfer = nonOrderTransfer();
});

describe('#1710 non-order transfer confirmed: the customer gets one WhatsApp notice', () => {
  it('Confirm & Approve: one notice, sent as a service message and a payment receipt', async () => {
    // #1813: a transfer linked to a booking, stay, donation or invoice now gets that kind's card
    // confirmation (bank-transfer-confirm-per-kind-1813.test.ts); one linked to nothing keeps this notice.
    h.transfer = { ...nonOrderTransfer(), booking_id: null };
    h.rpc.mockResolvedValue({ data: { confirmed: true, approved: true, payment_id: 'pay-1' }, error: null });
    const res = await patch('xf-1', { action: 'confirm', approve_fulfillment: true });
    expect(res.status).toBe(200);
    expect(h.rpc).toHaveBeenCalledWith('confirm_nonorder_transfer_atomic', expect.objectContaining({ p_transfer_id: 'xf-1' }));
    expect(h.sendText).toHaveBeenCalledTimes(1);
    const msg = h.sendText.mock.calls[0][0];
    expect(msg).toMatchObject({ to: '+2348000000001', messageCategory: 'service', billingPurpose: 'payment_receipt' });
    expect(msg.text).toContain('Booking Confirmed');
    await expect(h.sendText.mock.results[0].value).resolves.toMatchObject({ success: true });
  });

  it('Confirm without approval: one "Payment Received" notice, also accepted', async () => {
    h.rpc.mockResolvedValue({ data: { confirmed: true, approved: false, payment_id: 'pay-1' }, error: null });
    const res = await patch('xf-1', { action: 'confirm', approve_fulfillment: false });
    expect(res.status).toBe(200);
    expect(h.sendText).toHaveBeenCalledTimes(1);
    const msg = h.sendText.mock.calls[0][0];
    expect(msg).toMatchObject({ messageCategory: 'service', billingPurpose: 'payment_receipt' });
    expect(msg.text).toContain('Payment Received');
    await expect(h.sendText.mock.results[0].value).resolves.toMatchObject({ success: true });
  });

  it('the database does not confirm the payment: no notice', async () => {
    h.rpc.mockResolvedValue({ data: { confirmed: false, reason: 'amount_mismatch' }, error: null });
    const res = await patch('xf-1', { action: 'confirm', approve_fulfillment: true });
    expect(res.status).toBe(409);
    expect(h.sendText).not.toHaveBeenCalled();
    expect(h.sendEmail).not.toHaveBeenCalled();
  });

  it('a second click on an already-confirmed transfer: no second notice', async () => {
    h.transfer = nonOrderTransfer('confirmed');
    const res = await patch('xf-1', { action: 'confirm', approve_fulfillment: true });
    expect(res.status).toBe(409);
    expect(h.rpc).not.toHaveBeenCalled();
    expect(h.sendText).not.toHaveBeenCalled();
  });
});

describe('#1710 transfer rejected: the customer gets one WhatsApp notice', () => {
  it('non-order reject: one notice, sent as a service message', async () => {
    const res = await patch('xf-1', { action: 'reject', reason: 'Not received' });
    expect(res.status).toBe(200);
    expect(h.sendText).toHaveBeenCalledTimes(1);
    expect(h.sendText.mock.calls[0][0]).toMatchObject({ messageCategory: 'service', billingPurpose: 'bill_sent' });
    await expect(h.sendText.mock.results[0].value).resolves.toMatchObject({ success: true });
  });

  it('order reject: one notice on the order\'s own channel, sent as a service message', async () => {
    h.transfer = orderTransfer();
    h.rpc.mockResolvedValue({ data: { rejected: true }, error: null });
    const res = await patch('xf-2', { action: 'reject', reason: 'Not received' });
    expect(res.status).toBe(200);
    expect(h.resolveByChannelIdForBusiness).toHaveBeenCalledWith('ch-a', 'biz-1', { allowRetired: true });
    expect(h.sendText).toHaveBeenCalledTimes(1);
    expect(h.sendText.mock.calls[0][0]).toMatchObject({ messageCategory: 'service', billingPurpose: 'bill_sent' });
    await expect(h.sendText.mock.results[0].value).resolves.toMatchObject({ success: true });
  });
});
