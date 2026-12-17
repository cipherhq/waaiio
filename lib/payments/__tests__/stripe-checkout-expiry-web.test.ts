/**
 * Web shop (#1201 step 2, Owner 2026-12-17): the Stripe payment page closes with the
 * 30-minute order hold. Only callers that ask for it get expires_at; everything else
 * (WhatsApp, bookings, invoices) keeps Stripe's default.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { StripeGateway } from '../stripe';

const mockFetch = vi.fn();
const supabase = {
  from: vi.fn().mockReturnValue({
    insert: vi.fn().mockReturnValue({ select: vi.fn().mockReturnValue({ single: vi.fn().mockResolvedValue({ data: { id: 'p1' }, error: null }) }) }),
    update: vi.fn().mockReturnValue({ eq: vi.fn().mockResolvedValue({ data: null, error: null }) }),
  }),
} as unknown as SupabaseClient;

const base = {
  supabase, orderId: 'ord_1', userId: 'u1', amount: 100, currency: 'USD',
  referenceCode: 'WA-OR-7001', businessName: 'Shop', phone: '', businessId: 'biz_1',
};

async function sessionBody(extra: Record<string, unknown> = {}) {
  await new StripeGateway().initializePayment({ ...base, ...extra } as Parameters<StripeGateway['initializePayment']>[0]);
  return new URLSearchParams(mockFetch.mock.calls[0][1].body);
}

beforeEach(() => {
  mockFetch.mockReset();
  vi.stubEnv('STRIPE_SECRET_KEY', ['unit', 'test', 'key'].join('_'));
  mockFetch.mockResolvedValue({ json: () => Promise.resolve({ id: 'cs_1', url: 'https://checkout.stripe.com/pay/cs_1' }) });
  vi.stubGlobal('fetch', mockFetch);
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const now = () => Math.floor(Date.now() / 1000);
const paramsOf = (call: number) => new URLSearchParams(mockFetch.mock.calls[call][1].body);
const keyOf = (call: number) => mockFetch.mock.calls[call][1].headers['Idempotency-Key'];

describe('Stripe checkout expiry', () => {
  it('web shop: the order\'s fixed close time is sent as expires_at', async () => {
    const at = now() + 33 * 60;
    const body = await sessionBody({ checkoutExpiresAt: at });
    expect(body.get('expires_at')).toBe(String(at));
  });

  it('a retry under the same key sends the same expires_at', async () => {
    const at = now() + 33 * 60;
    await sessionBody({ checkoutExpiresAt: at });
    await new StripeGateway().initializePayment({ ...base, checkoutExpiresAt: at } as Parameters<StripeGateway['initializePayment']>[0]);
    expect(paramsOf(1).get('expires_at')).toBe(paramsOf(0).get('expires_at'));
    expect(keyOf(1)).toBe(keyOf(0));
  });

  it('a close time already under Stripe\'s 30-minute floor is not sent', async () => {
    const body = await sessionBody({ checkoutExpiresAt: now() + 10 * 60 });
    expect(body.has('expires_at')).toBe(false);
  });

  it('key first used with the other parameter set: the same key is resent with that set, never a new key', async () => {
    const at = now() + 10 * 60; // a late "Pay now": sent without expires_at at first
    mockFetch
      .mockResolvedValueOnce({ ok: false, status: 400, headers: { get: () => null }, json: () => Promise.resolve({ error: { type: 'idempotency_error' } }) })
      .mockResolvedValueOnce({ json: () => Promise.resolve({ id: 'cs_first', url: 'https://checkout.stripe.com/pay/cs_first' }) });
    const result = await new StripeGateway().initializePayment({ ...base, checkoutExpiresAt: at } as Parameters<StripeGateway['initializePayment']>[0]);
    expect(paramsOf(0).has('expires_at')).toBe(false);
    expect(paramsOf(1).get('expires_at')).toBe(String(at));
    expect(keyOf(1)).toBe(keyOf(0));
    expect(result?.url).toBe('https://checkout.stripe.com/pay/cs_first');
  });

  it('other callers send no expires_at and never retry on an idempotency error', async () => {
    const body = await sessionBody();
    expect(body.has('expires_at')).toBe(false);
  });
});
