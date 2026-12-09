/**
 * Owner 2026-12-09 (Paystack Pay with Transfer, decision 3 "No, always on"):
 * the pay-link and recurring-setup routes honour the shop's accepted payment
 * methods (`businesses.payment_channels`) like bot checkouts do, and the real
 * PaystackGateway always adds `bank_transfer` to any channel list it sends.
 *
 * Real route handlers and the real PaystackGateway; Supabase is a recording fake,
 * Paystack HTTP is a stubbed fetch whose request bodies are inspected.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const BIZ = '11111111-1111-4111-8111-111111111111';
const h = vi.hoisted(() => ({
  rows: {} as Record<string, unknown>,
  sent: [] as Array<Record<string, unknown>>,
}));

function builder(table: string) {
  let writing = false; let written: Record<string, unknown> = {};
  const result = (single: boolean) => {
    if (writing) return { data: single ? { id: 'pay-1', ...written } : [{ id: 'pay-1', ...written }], error: null };
    const row = h.rows[table] ?? null;
    return { data: single ? row : row ? [row] : [], error: null };
  };
  const q: any = {};
  for (const m of ['select', 'eq', 'neq', 'in', 'is', 'not', 'or', 'order', 'limit']) q[m] = () => q;
  for (const op of ['insert', 'update', 'upsert']) q[op] = (values: Record<string, unknown>) => { writing = true; written = values; return q; };
  q.single = async () => result(true);
  q.maybeSingle = async () => result(true);
  q.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve(result(false)).then(resolve, reject);
  return q;
}
const service = () => ({
  from: (table: string) => builder(table),
  rpc: () => Promise.resolve({ data: null, error: null }),
});

vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => service() }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => service() }));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: vi.fn().mockResolvedValue(null), getRateLimitKey: () => 'rl' }));
vi.mock('@/lib/customer-block', () => ({ webCheckoutBlocked: async () => false, customerBlockedResponse: vi.fn() }));
vi.mock('@/lib/payments/gateway-resolver', () => ({ resolveBusinessGateway: async () => ({ gateway: 'paystack', currency: 'NGN' }) }));
// Country tables are not loaded here; both routes get the real Paystack gateway.
vi.mock('@/lib/payments/factory', async () => {
  const { PaystackGateway } = await import('@/lib/payments/paystack');
  const gateway = new PaystackGateway();
  return { getPaymentGateway: () => gateway, getPaymentGatewayByName: () => gateway };
});
vi.mock('@/lib/api-auth', () => ({ authenticateRequest: async () => ({ user: { id: 'owner-1' } }) }));
vi.mock('@/lib/capabilities/api-guard', () => ({ requireCapability: async () => ({ allowed: true }) }));
vi.mock('@/lib/observability', () => ({ observeProvider: (_ctx: unknown, fn: () => Promise<unknown>) => fn() }));
vi.mock('@/lib/logger', () => {
  const quiet: any = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
  quiet.withContext = () => quiet;
  return { logger: quiet };
});

function rows(paymentChannels: unknown) {
  h.rows = {
    payment_links: {
      id: 'pl-1', title: 'Pay', amount: 5000, currency: 'NGN', uses_count: 0, expires_at: null, max_uses: null, business_id: BIZ, is_active: true,
      businesses: { name: 'Shop', country_code: 'NG', payment_gateway: 'paystack', status: 'active', payment_channels: paymentChannels },
    },
    merchant_tax_settings: null,
    businesses: { id: BIZ, name: 'Shop', slug: 'shop', country_code: 'NG', recurring_enabled: true, payment_gateway: 'paystack', payment_channels: paymentChannels },
    services: { billing_type: 'recurring' },
  };
}

const post = (path: string, body: unknown) => new NextRequest(new URL(`http://localhost${path}`), {
  method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' },
});
const payLink = async () => (await import('@/app/api/pay-link/pay/route')).POST(post('/api/pay-link/pay', {
  token: 'tok', amount: 5000, customer_name: 'Ann', customer_phone: '+2348012345678',
}));
const recurring = async () => (await import('@/app/api/recurring/setup/route')).POST(post('/api/recurring/setup', {
  businessId: BIZ, serviceId: 'svc-1', amount: '5000', frequency: 'monthly',
  customerName: 'Ann', customerEmail: 'ann@example.com', customerPhone: '+2348012345678',
}));

beforeEach(() => {
  process.env.PAYSTACK_SECRET_KEY = ['platform', 'fixture'].join('_');
  process.env.NEXT_PUBLIC_APP_URL = 'https://www.waaiio.com';
  h.sent = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body || '{}'));
    h.sent.push(body);
    return { ok: true, status: 200, json: async () => ({ status: true, data: { authorization_url: 'https://checkout.paystack.com/x', reference: body.reference, access_code: 'ac' } }) } as any;
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

describe.each([['pay-link', payLink], ['recurring setup', recurring]] as const)('%s on Paystack', (_name, call) => {
  it("sends the shop's channel list, with Pay with Transfer always added", async () => {
    rows(['card', 'ussd']);
    expect((await call()).status).toBe(200);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].channels).toEqual(['card', 'ussd', 'bank_transfer']);
  });

  it('keeps a list that already has transfer as it is', async () => {
    rows(['bank_transfer', 'card']);
    expect((await call()).status).toBe(200);
    expect(h.sent[0].channels).toEqual(['bank_transfer', 'card']);
  });

  it.each([[null], [[]]])('sends no channel list when the shop accepts everything (%j)', async stored => {
    rows(stored);
    expect((await call()).status).toBe(200);
    expect(h.sent[0]).not.toHaveProperty('channels');
  });
});
