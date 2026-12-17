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

describe('Stripe checkout expiry', () => {
  it('web shop: expires_at is 31 minutes out (30-minute hold, above Stripe\'s 30-minute floor)', async () => {
    const before = Math.floor(Date.now() / 1000);
    const body = await sessionBody({ checkoutExpiresInMinutes: 30 });
    const at = Number(body.get('expires_at'));
    expect(at).toBeGreaterThanOrEqual(before + 31 * 60);
    expect(at).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 31 * 60);
  });

  it('a value under Stripe\'s floor is raised to 30 minutes', async () => {
    const before = Math.floor(Date.now() / 1000);
    const body = await sessionBody({ checkoutExpiresInMinutes: 5 });
    expect(Number(body.get('expires_at'))).toBeGreaterThanOrEqual(before + 31 * 60);
  });

  it('other callers send no expires_at (unchanged)', async () => {
    const body = await sessionBody();
    expect(body.has('expires_at')).toBe(false);
  });
});
