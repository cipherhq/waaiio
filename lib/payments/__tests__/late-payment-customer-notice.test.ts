/**
 * Late payment part 4 (L4): the customer notice (F16, F16a, S11; Q8b = A, Q13 = A).
 *
 * Proves: told once through the M622 claim (anything but "claimed" sends nothing); LW2
 * by reason and custody, LW18 for payment review; WhatsApp on the payment's inbound
 * channel; email only for a real address (never a generated alias); a STOP to this
 * business or to Waaiio gets no WhatsApp but still the email, and the shop alert gets
 * LW10o; menu + footer only when the customer is in this business's chat or none;
 * stamped only when a send was accepted (else left for the one retry); the notice is
 * sent only after the shop's alert; a contact read error sends nothing to the customer.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const emails: Array<{ to: string; subject: string; html: string; idempotencyKey?: string }> = [];
const alerts: Array<Record<string, unknown>> = [];
let emailOk = true;

vi.mock('@/lib/email/client', () => ({
  sendEmail: vi.fn(async (o: { to: string; subject: string; html: string; idempotencyKey?: string }) => {
    emails.push(o);
    return emailOk ? { success: true } : { success: false };
  }),
}));
vi.mock('@/lib/alerts/create-alert', () => ({
  createAlert: vi.fn(async (_s: unknown, a: Record<string, unknown>) => { alerts.push(a); return { error: null }; }),
}));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn() }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/channels/send-or-email', () => ({ findCustomerEmail: vi.fn(async () => null) }));

const resolved = {
  channel: { channel_type: 'shared' },
  sender: {
    sendText: vi.fn(async () => ({ success: true, messageId: 'm-text' })),
    sendButtons: vi.fn(async (_msg: Record<string, unknown>) => ({ success: true, messageId: 'm-btn' })),
  },
};
const resolveByChannelIdForBusiness = vi.fn(async () => resolved);
const resolveByBusinessId = vi.fn(async () => resolved);
vi.mock('@/lib/channels/channel-resolver', () => ({
  ChannelResolver: class { resolveByChannelIdForBusiness = resolveByChannelIdForBusiness; resolveByBusinessId = resolveByBusinessId; },
}));

// The F16 notice is held until the Owner approves the translated words (CUSTOMER_NOTICE_APPROVED
// is false in the code). These tests exercise the sending path as it will run once switched on;
// late-payment-notices.test.ts proves that, as shipped, the customer is never told.
vi.mock('@/lib/payments/late-payment-customer-notice', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/payments/late-payment-customer-notice')>()),
  CUSTOMER_NOTICE_APPROVED: true,
}));

import { sendLatePaymentNotices } from '@/lib/payments/late-payment-notices';
import { isGeneratedAliasEmail, readCustomerContact, sendCustomerNotice } from '@/lib/payments/late-payment-customer-notice';
import { findCustomerEmail } from '@/lib/channels/send-or-email';
import { LW10O } from '@/lib/payments/late-payment-words';

type World = {
  record?: Record<string, unknown>;
  payment?: Record<string, unknown> | null;
  order?: Record<string, unknown> | null;
  profile?: Record<string, unknown> | null;
  optOutCount?: number;
  platformOptOut?: boolean;
  session?: { business_id: string | null } | null;
  customerClaim?: string;
  shopClaim?: string;
  readError?: string;
};

function makeService(w: World) {
  const rpcs: Array<{ fn: string; args: Record<string, unknown> }> = [];
  const filters: Array<{ table: string; m: string; args: unknown[] }> = [];
  const rows: Record<string, unknown> = {
    late_payments: w.record,
    businesses: { name: 'Jollof Palace', owner_id: 'owner-1', subscription_tier: 'starter', is_whitelabel: false },
    orders: w.order === undefined ? { reference_code: 'ORD-77', delivery_phone: '+2348012345678' } : w.order,
    payments: w.payment === undefined ? { user_id: null, metadata: { _inbound_channel_id: 'ch-1', _confirmation_origin: 'whatsapp' } } : w.payment,
    profiles: w.profile === undefined ? { email: 'owner@shop.test', phone: null } : w.profile,
  };
  const builder = (table: string) => {
    const b: Record<string, unknown> = {};
    for (const m of ['select', 'in', 'or', 'eq', 'is', 'gte', 'order', 'limit', 'contains']) {
      b[m] = (...args: unknown[]) => { filters.push({ table, m, args }); return b; };
    }
    const err = w.readError === table ? { message: 'boom' } : null;
    b.maybeSingle = async () => ({ data: err ? null : (rows[table] ?? null), error: err });
    b.single = b.maybeSingle;
    b.then = (resolve: (v: unknown) => void) => {
      if (table === 'messaging_opt_outs') return resolve({ count: err ? null : (w.optOutCount ?? 0), error: err });
      if (table === 'launch_subscribers') return resolve({ data: w.platformOptOut ? [{ opt_in_status: 'opted_out' }] : [], error: err });
      if (table === 'bot_sessions') return resolve({ data: w.session ? [w.session] : [], error: err });
      if (table === 'alerts') return resolve({ data: [], error: null });
      return resolve({ data: rows[table] ?? null, error: err });
    };
    return b;
  };
  const service = {
    from: (t: string) => builder(t),
    rpc: async (fn: string, args: Record<string, unknown>) => {
      rpcs.push({ fn, args });
      if (fn === 'svc_late_payment_claim_notice') return { data: { status: w.shopClaim ?? 'claimed' }, error: null };
      if (fn === 'svc_late_payment_claim_customer_notice') return { data: { status: w.customerClaim ?? 'claimed' }, error: null };
      return { data: true, error: null };
    },
  };
  return { service: service as never, rpcs, filters };
}

const rec = {
  id: 'lp-1', payment_id: 'pay-1', business_id: 'biz-1', order_id: 'ord-1', kind: 'late', reason: 'order_closed',
  custody: 'merchant_own', amount: 10000, currency: 'NGN', created_at: '2026-12-14T10:00:00Z', shop_notice_sent_at: null,
};

beforeEach(() => {
  emails.length = 0; alerts.length = 0; emailOk = true;
  vi.mocked(findCustomerEmail).mockResolvedValue(null);
  resolved.sender.sendText.mockClear(); resolved.sender.sendButtons.mockClear();
  resolved.sender.sendText.mockResolvedValue({ success: true, messageId: 'm-text' });
  resolved.sender.sendButtons.mockResolvedValue({ success: true, messageId: 'm-btn' });
  resolveByChannelIdForBusiness.mockClear(); resolveByBusinessId.mockClear();
  resolveByChannelIdForBusiness.mockResolvedValue(resolved);
});

describe('alias detection', () => {
  it('generated addresses are never real', () => {
    expect(isGeneratedAliasEmail('2348012345678@whatsapp.waaiio.com')).toBe(true);
    expect(isGeneratedAliasEmail('REF123@PAY.waaiio.com')).toBe(true);
    expect(isGeneratedAliasEmail('ada@example.com')).toBe(false);
    expect(isGeneratedAliasEmail('support@waaiio.com')).toBe(false);
  });
});

describe('readCustomerContact', () => {
  it('uses the order phone, drops an alias email, and finds no opt-out', async () => {
    const { service } = makeService({ record: rec, payment: { user_id: 'u-1' }, profile: { phone: '+2349999', email: '2348012345678@whatsapp.waaiio.com' } });
    const c = await readCustomerContact(service, rec);
    expect(c).toEqual({ phone: '2348012345678', email: null, optedOut: false });
  });

  it('falls back to the paying account phone and keeps a real email', async () => {
    const { service } = makeService({ record: rec, order: { delivery_phone: null }, payment: { user_id: 'u-1' }, profile: { phone: '+44 7700 900000', email: 'ada@example.com' } });
    expect(await readCustomerContact(service, rec)).toEqual({ phone: '447700900000', email: 'ada@example.com', optedOut: false });
  });

  it('a STOP to this business or Waaiio-wide counts; only full STOPs, scoped to the business or global', async () => {
    const one = makeService({ record: rec, optOutCount: 1 });
    expect((await readCustomerContact(one.service, rec)).optedOut).toBe(true);
    const orFilter = one.filters.find(f => f.table === 'messaging_opt_outs' && f.m === 'or')!;
    expect(orFilter.args[0]).toBe('business_id.eq.biz-1,business_id.is.null');
    expect(one.filters).toContainEqual({ table: 'messaging_opt_outs', m: 'eq', args: ['opt_out_type', 'all'] });
    const two = makeService({ record: rec, platformOptOut: true });
    expect((await readCustomerContact(two.service, rec)).optedOut).toBe(true);
  });

  it('a read error throws (never sends past an unread STOP)', async () => {
    const { service } = makeService({ record: rec, readError: 'messaging_opt_outs' });
    await expect(readCustomerContact(service, rec)).rejects.toThrow('opt_out_unreadable');
  });
});

const ctx = { shopName: 'Jollof Palace', orderRef: 'ORD-77', amountText: '₦10,000', dueDate: '21 Dec 2026' };
const row = { ...rec, kind: 'late' as const, reason: 'order_closed' as const, custody: 'merchant_own' as const };

describe('sendCustomerNotice', () => {
  it('claimed: LW2 with the menu on the inbound channel, email to a real address, then stamped', async () => {
    const { service, rpcs } = makeService({ record: rec, session: null });
    const r = await sendCustomerNotice(service, row, ctx, { phone: '2348012345678', email: 'ada@example.com', optedOut: false });
    expect(r).toBe('sent');
    expect(resolveByChannelIdForBusiness).toHaveBeenCalledWith('ch-1', 'biz-1', { allowRetired: true });
    expect(resolveByBusinessId).not.toHaveBeenCalled();
    const sent = resolved.sender.sendButtons.mock.calls[0][0] as Record<string, unknown>;
    expect(sent.to).toBe('2348012345678');
    expect(sent.body).toContain('arrived after the order was closed');
    expect(sent.body).toContain('*Jollof Palace* received the money and has been asked to refund you.');
    expect(sent.footer).toBeTruthy();
    expect(sent.billingPurpose).toBe('payment_receipt');
    expect(emails).toHaveLength(1);
    expect(emails[0].to).toBe('ada@example.com');
    expect(emails[0].subject).toBe('About your payment for order ORD-77'); // Owner choice B, 2026-12-14
    expect(emails[0].html).not.toContain('*');
    expect(emails[0].idempotencyKey).toBe('late-payment-customer/lp-1');
    expect(rpcs.map(x => x.fn)).toEqual(['svc_late_payment_claim_customer_notice', 'svc_late_payment_stamp_customer_notice']);
  });

  it('in another business chat: text only, no menu, session untouched', async () => {
    const { service } = makeService({ record: rec, session: { business_id: 'other-biz' } });
    await sendCustomerNotice(service, row, ctx, { phone: '2348012345678', email: null, optedOut: false });
    expect(resolved.sender.sendButtons).not.toHaveBeenCalled();
    expect(resolved.sender.sendText).toHaveBeenCalledTimes(1);
  });

  it('opted out (Q13 = A): no WhatsApp, email still sent', async () => {
    const { service } = makeService({ record: rec });
    const r = await sendCustomerNotice(service, row, ctx, { phone: '2348012345678', email: 'ada@example.com', optedOut: true });
    expect(r).toBe('sent');
    expect(resolved.sender.sendButtons).not.toHaveBeenCalled();
    expect(resolved.sender.sendText).not.toHaveBeenCalled();
    expect(emails).toHaveLength(1);
  });

  it('a WhatsApp-origin payment whose channel is gone never borrows another channel', async () => {
    resolveByChannelIdForBusiness.mockResolvedValueOnce(null as never);
    const { service, rpcs } = makeService({ record: rec });
    const r = await sendCustomerNotice(service, row, ctx, { phone: '2348012345678', email: null, optedOut: false });
    expect(resolveByBusinessId).not.toHaveBeenCalled();
    expect(r).toBe('failed');
    expect(rpcs.map(x => x.fn)).not.toContain('svc_late_payment_stamp_customer_notice');
  });

  it('a web payment with no inbound channel uses the business channel, like the receipt', async () => {
    const { service } = makeService({ record: rec, payment: { metadata: {} } });
    await sendCustomerNotice(service, row, ctx, { phone: '2348012345678', email: null, optedOut: false });
    expect(resolveByBusinessId).toHaveBeenCalledWith('biz-1');
  });

  it('nothing accepted: not stamped (left for the one retry); a send error surfaces', async () => {
    emailOk = false;
    resolved.sender.sendButtons.mockRejectedValueOnce(new Error('meta down'));
    const { service, rpcs } = makeService({ record: rec });
    await expect(sendCustomerNotice(service, row, ctx, { phone: '2348012345678', email: 'ada@example.com', optedOut: false }))
      .rejects.toThrow('meta down');
    expect(rpcs.map(x => x.fn)).not.toContain('svc_late_payment_stamp_customer_notice');
  });

  it.each(['already_sent', 'not_eligible', 'expired', 'in_progress', 'not_told'])('claim %s: nothing is sent', async (status) => {
    const { service } = makeService({ record: rec, customerClaim: status });
    const r = await sendCustomerNotice(service, row, ctx, { phone: '2348012345678', email: 'ada@example.com', optedOut: false });
    expect(r).toBe('skipped');
    expect(resolved.sender.sendButtons).not.toHaveBeenCalled();
    expect(emails).toHaveLength(0);
  });

  it('payment review sends LW18 (= LW2r)', async () => {
    const { service } = makeService({ record: rec });
    await sendCustomerNotice(service, { ...row, kind: 'payment_review' }, ctx, { phone: '2348012345678', email: null, optedOut: false });
    const body = (resolved.sender.sendButtons.mock.calls[0][0] as { body: string }).body;
    expect(body).not.toContain('arrived after the order was closed');
    expect(body).toContain('ORD-77');
  });
});

describe('sendLatePaymentNotices with the customer notice', () => {
  it('after the shop alert: the customer is told; the email goes too', async () => {
    const { service } = makeService({ record: rec, payment: { user_id: 'u-1', metadata: { _inbound_channel_id: 'ch-1' } }, profile: { phone: null, email: 'ada@example.com' } });
    const r = await sendLatePaymentNotices(service, 'lp-1');
    expect(r).toEqual({ shop: 'sent', admin: 'sent', customer: 'sent' });
    expect(alerts).toHaveLength(1);
    expect(String(alerts[0].message)).not.toContain(LW10O);
  });

  it('a customer who sent STOP: LW10o is added to the shop alert and email; no WhatsApp', async () => {
    const { service } = makeService({ record: rec, optOutCount: 1 });
    await sendLatePaymentNotices(service, 'lp-1');
    expect(String(alerts[0].message)).toContain(LW10O);
    expect(emails.find(e => e.to === 'owner@shop.test')!.html).toContain('contact them directly');
    expect(resolved.sender.sendButtons).not.toHaveBeenCalled();
    expect(resolved.sender.sendText).not.toHaveBeenCalled();
  });

  it('the shop alert not sent yet: the customer is not told this pass', async () => {
    const { service, rpcs } = makeService({ record: rec, shopClaim: 'in_progress' });
    const r = await sendLatePaymentNotices(service, 'lp-1');
    expect(r.customer).toBe('n/a');
    expect(rpcs.map(x => x.fn)).not.toContain('svc_late_payment_claim_customer_notice');
  });

  it('the shop alert was sent earlier: the customer is told now', async () => {
    const { service } = makeService({ record: { ...rec, shop_notice_sent_at: '2026-12-14T10:01:00Z' }, shopClaim: 'already_sent' });
    const r = await sendLatePaymentNotices(service, 'lp-1');
    expect(r.customer).toBe('sent');
  });

  it('a contact read error: nothing is claimed for the customer; the shop alert still goes', async () => {
    const { service, rpcs } = makeService({ record: rec, readError: 'messaging_opt_outs' });
    const r = await sendLatePaymentNotices(service, 'lp-1');
    expect(r.shop).toBe('sent');
    expect(r.customer).toBe('n/a');
    expect(rpcs.map(x => x.fn)).not.toContain('svc_late_payment_claim_customer_notice');
  });

  it('internal review: the customer is never told', async () => {
    const { service, rpcs } = makeService({ record: { ...rec, kind: 'internal_review', reason: 'two_orders' } });
    const r = await sendLatePaymentNotices(service, 'lp-1');
    expect(r.customer).toBe('n/a');
    expect(rpcs).toHaveLength(0);
  });
});
