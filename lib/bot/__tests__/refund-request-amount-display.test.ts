/**
 * Refund request amounts (S10): payments.amount is in major units (the gateways
 * multiply by 100 to charge, lib/payments/paystack.ts), so the customer's list of
 * payments and the shop owner's "New Refund Request" email must show the amount
 * as stored, in the payment's own currency.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ sendEmail: vi.fn(async () => ({ success: true })) }));
vi.mock('@/lib/email/client', () => ({ sendEmail: h.sendEmail }));
vi.mock('@/lib/merchant-notifications/alerts', () => ({ queueMerchantAlert: vi.fn(async () => 0) }));
vi.mock('@/lib/bot/flows/shared/notifications', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/bot/flows/shared/notifications')>()),
  createNotification: vi.fn(async () => undefined),
}));

import { handleRefundRequest } from '@/lib/bot/handlers/refund-request';

const PHONE = '+2348000000000';
const booking = { guest_phone: PHONE, guest_name: 'Ann', service_id: 's', event_id: null, services: { name: 'Haircut' }, events: null };
const pay = (id: string, amount: number, currency: string, refund_amount = 0) => ({
  id, amount, currency, status: 'success', refund_amount, created_at: '2026-12-01T10:00:00Z',
  business_id: 'biz-1', booking_id: `bk-${id}`, order_id: null, invoice_id: null, tax_allocation: null, bookings: booking,
});

const inserted: Record<string, unknown>[] = [];
function supabaseWith(payments: unknown[]) {
  const chain = (table: string): Record<string, unknown> => {
    const c: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'in', 'or', 'order']) c[m] = vi.fn(() => c);
    c.insert = vi.fn((row: Record<string, unknown>) => { inserted.push({ table, ...row }); return c; });
    c.limit = vi.fn(() => (table === 'payments' ? Promise.resolve({ data: payments, error: null }) : c));
    c.maybeSingle = vi.fn(async () => ({ data: table === 'bookings' ? { guest_name: 'Ann' } : null, error: null }));
    c.single = vi.fn(async () => ({
      data: table === 'businesses'
        ? { phone: null, owner_id: 'owner-1', wa_method: 'shared', whatsapp_channel_id: null, subscription_tier: 'starter', metadata: null, profiles: { email: 'owner@example.test', phone: null } }
        : { id: 'new-request' },
      error: null,
    }));
    return c;
  };
  return { from: vi.fn((t: string) => chain(t)), rpc: vi.fn(async () => ({ data: { success: true, version: 2 }, error: null })) };
}

const listSession = () => ({ id: 's1', user_id: 'u1', business_id: 'biz-1', current_step: 'refund_select', version: 1, session_data: {} });
const reasonSession = (amount: number, currency: string) => ({
  id: 's1', user_id: 'u1', business_id: 'biz-1', current_step: 'refund_reason', version: 1,
  session_data: { refund_selected: { id: 'pay-1', amount, currency, refundAmount: 0, businessId: 'biz-1', bookingId: 'bk-1', taxed: false } },
});

describe('refund request amounts are shown as stored, in the payment\'s own currency', () => {
  beforeEach(() => { h.sendEmail.mockClear(); inserted.length = 0; });

  it('the customer\'s payment list (NGN, USD, GBP with cents, partly refunded)', async () => {
    const sendList = vi.fn(async () => undefined);
    await handleRefundRequest(supabaseWith([pay('a', 5000, 'NGN'), pay('b', 20, 'USD'), pay('c', 15.5, 'GBP'), pay('d', 100, 'NGN', 40)]) as never,
      { sendList, sendButtons: vi.fn() } as never, async () => {}, listSession() as never, PHONE, '', 'en');
    const descriptions = (sendList.mock.calls[0] as unknown as [{ items: { description: string }[] }])[0].items.map(i => i.description.split(' • ')[0]);
    expect(descriptions).toEqual(['₦5,000', '$20', '£15.50', '₦60']);
  });

  // M597 (item 4): what is left of a payment is rounded to the cent, so a float
  // leftover is never shown as 15.049999 (or £15.00) nor stored as one.
  it('a float leftover is shown to the cent: 20.15 - 5.10 shows £15.05, 16.10 - 1.10 shows £15', async () => {
    expect(20.15 - 5.10).not.toBe(15.05); // the float leftover is real
    expect(16.10 - 1.10).not.toBe(15);
    const sendList = vi.fn(async () => undefined);
    const supabase = supabaseWith([pay('a', 20.15, 'GBP', 5.10), pay('b', 16.10, 'GBP', 1.10)]);
    await handleRefundRequest(supabase as never, { sendList, sendButtons: vi.fn() } as never, async () => {}, listSession() as never, PHONE, '', 'en');
    const descriptions = (sendList.mock.calls[0] as unknown as [{ items: { description: string }[] }])[0].items.map(i => i.description.split(' • ')[0]);
    expect(descriptions).toEqual(['£15.05', '£15']);
    // The amounts kept for the request are the rounded ones.
    const saved = JSON.stringify(supabase.rpc.mock.calls);
    expect(saved).toContain('"amount":15.05');
    expect(saved).not.toContain('15.049999');
  });

  it.each([[5000, 'NGN', '₦5,000'], [20, 'USD', '$20'], [15.5, 'GBP', '£15.50']])(
    'the shop owner\'s New Refund Request email: %s %s shows %s', async (amount, currency, shown) => {
      await handleRefundRequest(supabaseWith([]) as never, {} as never, async () => {}, reasonSession(amount, currency) as never, PHONE, 'Changed my mind', 'en');
      await vi.waitFor(() => expect(h.sendEmail).toHaveBeenCalledTimes(1));
      const { html } = (h.sendEmail.mock.calls[0] as unknown as [{ html: string }])[0];
      expect(html).toContain(`has requested a refund of ${shown}.`);
      // Display only: the request still stores the amount exactly as the payment holds it (major units).
      expect(inserted.filter(r => r.table === 'refund_requests').map(r => r.amount)).toEqual([amount]);
    });
});
