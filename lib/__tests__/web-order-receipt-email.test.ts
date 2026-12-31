/**
 * #1201 step 2, Owner Q9 (wording approved 2026-12-17): the emailed receipt of a paid web
 * order. Only a code-confirmed email of a web-origin payment gets it, once per payment, with
 * the approved words; a failed send throws so the confirmation effect is retried.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { computeApplicableEffects } from '@/lib/payments/terminal-effects';
import { webOrderReceiptEmail } from '@/lib/email/templates';

const H = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('@/lib/email/client', () => ({ sendEmail: (...a: unknown[]) => H.send(...a) }));
vi.mock('@/lib/url', () => ({ canonicalPublicOrigin: () => 'https://waaiio.com' }));

const { loadWebOrderReceiptEmail, sendWebOrderReceiptEmail } = await import('@/lib/shop/web-order-receipt-email');

function db(rows: { payments?: unknown; web_checkout_tokens?: unknown; web_order_tenders?: unknown }) {
  const reads: Array<{ table: string; eq: Array<[string, unknown]> }> = [];
  return {
    reads,
    client: {
      from(table: string) {
        const r = { table, eq: [] as Array<[string, unknown]> };
        reads.push(r);
        const c = {
          select: () => c,
          eq: (k: string, v: unknown) => { r.eq.push([k, v]); return c; },
          maybeSingle: async () => ({ data: (rows as Record<string, unknown>)[table] ?? null, error: null }),
        };
        return c;
      },
    } as never,
  };
}

const webPay = { metadata: { _confirmation_origin: 'web', source: 'web_shop' } };

describe('who gets the emailed receipt', () => {
  it('a web payment with a code-confirmed email', async () => {
    const d = db({ payments: webPay, web_checkout_tokens: { email: ' ada@example.test ', email_verified: true } });
    expect(await loadWebOrderReceiptEmail(d.client, 'pay-1', 'ord-1')).toBe('ada@example.test');
    expect(d.reads[1]).toEqual({ table: 'web_order_tenders', eq: [['order_id', 'ord-1']] });
    expect(d.reads[2]).toEqual({ table: 'web_checkout_tokens', eq: [['order_id', 'ord-1']] });
  });

  it('managed receipt contact is limited to the exact recorded payment winner', async () => {
    const order = '11111111-1111-4111-8111-111111111111';
    const biz = '22222222-2222-4222-8222-222222222222';
    const customer = '33333333-3333-4333-8333-333333333333';
    const d = db({ payments: webPay, web_order_tenders: { order_id: order, business_id: biz, customer_user_id: customer, winner_payment_id:'winner', verified_phone:'+2348011111111' }, web_checkout_tokens: { email:'wrong@example.test',email_verified:true } });
    const rpc=vi.fn(async()=>({data:{verified_email:'verified@example.test'},error:null}));
    const client={ ...(d.client as any), rpc };
    expect(await loadWebOrderReceiptEmail(client, 'loser', order)).toBeNull();expect(rpc).not.toHaveBeenCalled();
    expect(await loadWebOrderReceiptEmail(client, 'winner', order)).toBe('verified@example.test');
    expect(rpc).toHaveBeenCalledWith('svc_web_bank_receipt_contact_647',{p_business:biz,p_order:order,p_payment:'winner'});
    expect(d.reads.some(r=>r.table==='web_checkout_tokens')).toBe(false);
  });
  it('no one when the email was typed but never confirmed', async () => {
    const d = db({ payments: webPay, web_checkout_tokens: { email: 'ada@example.test', email_verified: false } });
    expect(await loadWebOrderReceiptEmail(d.client, 'pay-1', 'ord-1')).toBeNull();
  });

  it('no one for a WhatsApp payment, without reading checkout tokens', async () => {
    const d = db({ payments: { metadata: { _confirmation_origin: 'whatsapp' } } });
    expect(await loadWebOrderReceiptEmail(d.client, 'pay-1', 'ord-1')).toBeNull();
    expect(d.reads.map(r => r.table)).toEqual(['payments']);
  });
});

describe('the email', () => {
  beforeEach(() => H.send.mockReset());

  it('approved words, order page button, one send per payment', async () => {
    H.send.mockResolvedValue({ success: true });
    await sendWebOrderReceiptEmail({ to: 'ada@example.test', paymentId: 'pay-1', orderId: 'ord-1', businessName: 'Mama Put', amount: '₦5,000', referenceCode: 'WA-OR-1234' });
    const arg = H.send.mock.calls[0][0];
    expect(arg.to).toBe('ada@example.test');
    expect(arg.subject).toBe('Your receipt from Mama Put — WA-OR-1234');
    expect(arg.html).toContain('Thanks for your order');
    expect(arg.html).toContain('Mama Put has received your payment of ₦5,000 for order WA-OR-1234.');
    expect(arg.html).toContain('View order and receipt');
    expect(arg.html).toContain('href="https://waaiio.com/order/ord-1"');
    expect(arg.idempotencyKey).toBe('web-order-receipt-pay-1');
  });

  it('#1742: with the shop domain configured, the order button opens the shop-domain order page', async () => {
    vi.stubEnv('NEXT_PUBLIC_SHOP_URL', 'https://waaiio.shop');
    try {
      H.send.mockResolvedValue({ success: true });
      await sendWebOrderReceiptEmail({ to: 'ada@example.test', paymentId: 'pay-2', orderId: 'ord-2', businessName: 'Mama Put', amount: '₦5,000', referenceCode: 'WA-OR-1235' });
      expect(H.send.mock.calls[0][0].html).toContain('href="https://waaiio.shop/order/ord-2"');
    } finally { vi.unstubAllEnvs(); }
  });

  it('a send that is not accepted throws, so the effect is retried', async () => {
    H.send.mockResolvedValue({ success: false, error: 'x' });
    await expect(sendWebOrderReceiptEmail({ to: 'a@example.test', paymentId: 'p', orderId: 'o', businessName: 'B', amount: '1', referenceCode: 'R' })).rejects.toThrow();
  });

  it('shop names are escaped in the body', () => {
    const { html } = webOrderReceiptEmail({ businessName: '<b>X</b>', amount: '1', referenceCode: 'R', orderUrl: 'https://waaiio.com/order/o' });
    expect(html).not.toContain('<b>X</b>');
  });
});

describe('confirmation effect', () => {
  const pay = { id: 'p1', order_id: 'o1' };
  it('a web order with a confirmed email gets customer_order_email once', () => {
    const e = computeApplicableEffects(pay as never, { hasCustomerPhone: true, hasWebOrderEmail: true, amountPaid: 10 });
    expect(e.filter(k => k === 'customer_order_email')).toHaveLength(1);
  });
  it('without one it does not', () => {
    const e = computeApplicableEffects(pay as never, { hasCustomerPhone: true, amountPaid: 10 });
    expect(e).not.toContain('customer_order_email');
  });
});
