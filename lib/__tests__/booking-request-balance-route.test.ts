import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getUser: vi.fn(),
  ownerLookup: vi.fn(),
  capability: vi.fn(),
  initializePayment: vi.fn(),
  balance: vi.fn(),
  sendText: vi.fn(),
  emit: vi.fn(),
  ownerFilters: vi.fn(),
  entityFilters: vi.fn(),
  paymentRow: vi.fn((): unknown => null),
}));

const business = { id: 'business-1', name: 'Example', country_code: 'NG', payment_gateway: null };
const booking = {
  id: 'booking-1', reference_code: 'WA-BK-1000', total_amount: 20000,
  deposit_amount: 5000, deposit_status: 'paid', guest_phone: '+2348000000000',
  guest_email: null, user_id: 'customer-1',
};

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: mocks.getUser },
    from: () => {
      const query = {
        select: () => query,
        eq: (key: string, value: unknown) => { mocks.ownerFilters(key, value); return query; },
        single: mocks.ownerLookup,
      };
      return query;
    },
  }),
}));
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    from: (table: string) => {
      const query = {
        select: () => query,
        eq: (key: string, value: unknown) => { mocks.entityFilters(table, key, value); return query; },
        single: async () => ({ data: booking }),
        maybeSingle: async () => ({ data: mocks.paymentRow() }),
      };
      return query;
    },
  }),
}));
vi.mock('@/lib/capabilities/api-guard', () => ({ requireCapability: mocks.capability }));
vi.mock('@/lib/bot/flows/shared/payment', () => ({ initializePayment: mocks.initializePayment }));
vi.mock('@/lib/payments/entity-balance', () => ({ getEntityBalance: mocks.balance }));
vi.mock('@/lib/channels/channel-resolver', () => ({
  ChannelResolver: class {
    async resolveByBusinessId() { return { sender: { sendText: mocks.sendText } }; }
  },
}));
vi.mock('@/lib/payments/proactive-localization', () => ({
  resolveProactiveLocalization: async () => ({ language: 'en' }),
}));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: async () => null, getRateLimitKey: () => 'test' }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn() } }));

import { POST } from '@/app/api/bookings/request-balance/route';
import { overLimitGate } from './helpers/over-limit-gate';
import { encodePaymentId } from '@/lib/payments/pay-link-code';

function requestBalance(table: 'bookings' | 'reservations' = 'bookings') {
  return POST(new NextRequest('http://localhost/api/bookings/request-balance', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bookingId: booking.id, businessId: business.id, table, amount: 1 }),
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getUser.mockResolvedValue({ data: { user: { id: 'owner-1' } } });
  mocks.ownerLookup.mockResolvedValue({ data: business });
  mocks.capability.mockResolvedValue({ allowed: true });
  mocks.balance.mockResolvedValue({ totalAmount: 20000, netPaid: 5000, balanceDue: 15000 });
  mocks.paymentRow.mockReturnValue(null);
  mocks.initializePayment.mockResolvedValue({ reference: 'balance-reference', url: 'https://example.test/checkout' });
  mocks.sendText.mockImplementation(async (message: { messageCategory?: string }) => {
    // Model the existing financial guard at the sender boundary. No provider sends occur.
    if (!message.messageCategory) throw new Error('Financial authorization denied: missing_message_category');
    expect(message.messageCategory).toBe('service');
    mocks.emit(message);
    return { success: true };
  });
});

describe('booking request-balance route', () => {
  it('sends a categorized balance request using server balance and preserving the deposit link', async () => {
    const response = await requestBalance();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, balance: 15000, paymentUrl: 'https://example.test/checkout' });
    expect(mocks.ownerFilters).toHaveBeenCalledWith('owner_id', 'owner-1');
    expect(mocks.entityFilters).toHaveBeenCalledWith('bookings', 'business_id', business.id);
    expect(mocks.initializePayment).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      bookingId: booking.id, businessId: business.id, amount: 15000, preserveEntityPaymentLink: true, balanceRequest: true,
    }));
    expect(mocks.initializePayment.mock.calls[0][1]).not.toHaveProperty('reservationId');
    expect(mocks.sendText).toHaveBeenCalledWith(expect.objectContaining({
      to: '2348000000000', messageCategory: 'service', text: expect.stringContaining('https://example.test/checkout'),
    }));
    expect(mocks.emit).toHaveBeenCalledTimes(1);
  });

  it('a stay balance links the payment to the stay (reservation_id), never as a booking, and marks it as a balance link (M587)', async () => {
    const response = await requestBalance('reservations');
    expect(response.status).toBe(200);
    expect(mocks.entityFilters).toHaveBeenCalledWith('reservations', 'business_id', business.id);
    expect(mocks.balance).toHaveBeenCalledWith(expect.anything(), { reservationId: booking.id, totalAmount: 20000 });
    const opts = mocks.initializePayment.mock.calls[0][1];
    expect(opts).toMatchObject({ reservationId: booking.id, amount: 15000, balanceRequest: true });
    expect(opts).not.toHaveProperty('bookingId');
    expect(mocks.emit).toHaveBeenCalledTimes(1);
  });

  it('retains a financial authorization denial with no emission', async () => {
    mocks.sendText.mockImplementation(async () => { throw new Error('Financial authorization denied: insufficient_balance'); });
    const response = await requestBalance();
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Internal server error' });
    expect(mocks.emit).not.toHaveBeenCalled();
  });

  it('M598 T-H8: a shop at 0 credit, over its reply limit, still sends the balance request (bill_sent)', async () => {
    const gated = overLimitGate({ sendText: mocks.sendText.getMockImplementation()! }, { paymentStepLeft: 0 });
    mocks.sendText.mockImplementation((message: never) => gated.sendText(message));
    const response = await requestBalance();
    expect(response.status).toBe(200);
    expect(mocks.emit).toHaveBeenCalledTimes(1);
    expect(gated.gateLog).toEqual([{ method: 'sendText', purpose: 'bill_sent', allowed: true }]);
  });

  it('rejects a non-owner before creating a checkout or sending', async () => {
    mocks.ownerLookup.mockResolvedValue({ data: null });
    const response = await requestBalance();
    expect(response.status).toBe(403);
    expect(mocks.initializePayment).not.toHaveBeenCalled();
    expect(mocks.sendText).not.toHaveBeenCalled();
  });

  it('rejects a capability denial before creating a checkout or sending', async () => {
    mocks.capability.mockResolvedValue({ allowed: false, status: 403, denial: { error: 'Capability denied' } });
    const response = await requestBalance();
    expect(response.status).toBe(403);
    expect(mocks.initializePayment).not.toHaveBeenCalled();
    expect(mocks.sendText).not.toHaveBeenCalled();
  });
});

/**
 * Owner 2026-12-30: the balance request sends the short Waaiio pay link (/api/pay?ref=<code>), never
 * the provider's checkout address. The route takes the link from the payment row's id, whatever the
 * gateway or custody route; where the money goes is unchanged (initializePayment decides it). What a
 * tapped link then does for each route, and for a paid, closed or timed-out link, is
 * balance-request-pay-link.test.ts and pay-link-states.test.ts.
 */
describe('booking request-balance sends the short pay link', () => {
  const PAYMENT_ID = '0c5b7a3e-2f61-4d8a-9b1e-7a2c4f6d8e90';
  const SHORT = `https://www.waaiio.com/api/pay?ref=${encodePaymentId(PAYMENT_ID)}`;
  const PROVIDER_URLS: [string, string][] = [
    ['Waaiio Paystack', 'https://checkout.paystack.com/acc_waaiio'],
    ['Paystack split (merchant subaccount)', 'https://checkout.paystack.com/acc_split'],
    ['Waaiio Stripe', 'https://checkout.stripe.com/c/pay/cs_live_waaiio#long-fragment'],
    ['Stripe Connect split', 'https://checkout.stripe.com/c/pay/cs_live_connect#long-fragment'],
  ];

  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://waaiio.com');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('no network call expected'); }));
    mocks.paymentRow.mockReturnValue({ id: PAYMENT_ID });
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

  it.each(PROVIDER_URLS)('%s: the customer gets the short link, not the provider address', async (_route, providerUrl) => {
    mocks.initializePayment.mockResolvedValue({ reference: 'balance-reference', url: providerUrl });
    for (const table of ['bookings', 'reservations'] as const) {
      mocks.sendText.mockClear();
      const response = await requestBalance(table);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ success: true, balance: 15000, paymentUrl: SHORT });
      const text = mocks.sendText.mock.calls[0][0].text as string;
      expect(text).toContain(SHORT);
      expect(text).not.toContain(providerUrl);
      expect(text).not.toMatch(/checkout\.(paystack|stripe)\.com/);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('reads the new pending payment by the reference initializePayment returned', async () => {
    await requestBalance();
    expect(mocks.entityFilters).toHaveBeenCalledWith('payments', 'gateway_reference', 'balance-reference');
    expect(mocks.entityFilters).toHaveBeenCalledWith('payments', 'status', 'pending');
  });

  it('keeps the URL initializePayment returned when the payment row cannot be read', async () => {
    mocks.paymentRow.mockReturnValue(null);
    const response = await requestBalance();
    expect(await response.json()).toEqual({ success: true, balance: 15000, paymentUrl: 'https://example.test/checkout' });
  });
});
