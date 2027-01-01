/**
 * #1742: after checkout on the shop domain the customer must land on the order page of the same
 * domain, because the order's access cookie is host-only on the host that handled checkout. The
 * payment return (on the app domain) must send a web-shop customer back to the shop domain's order
 * page. The order page's own access check is untouched.
 */
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { NextRequest } from 'next/server';

const ORDER = '66666666-6666-4666-8666-666666666666';
const BIZ = '11111111-1111-4111-8111-111111111111';
const TOKEN = '22222222-2222-4222-8222-222222222222';
const P1 = '33333333-3333-4333-8333-333333333333';

const routerReplace = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: routerReplace, push: vi.fn() }) }));

let tables: Record<string, unknown[]>;
const rpc = vi.fn();
const pay = vi.fn();
function chain(table: string) {
  const filters: Array<[string, unknown]> = [];
  const rows = () => (tables[table] || []).filter(r => filters.every(([k, v]) => (r as Record<string, unknown>)[k] === v));
  const c: Record<string, unknown> = {};
  for (const m of ['select', 'in', 'is', 'gte', 'neq', 'order', 'limit', 'not']) c[m] = () => c;
  c.eq = (k: string, v: unknown) => { filters.push([k, v]); return c; };
  c.maybeSingle = async () => ({ data: rows()[0] ?? null, error: null });
  c.single = c.maybeSingle;
  c.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: rows(), count: rows().length, error: null }).then(res);
  return c;
}
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => ({ from: chain, rpc }) }));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: async () => null, getRateLimitKey: () => 'k' }));
vi.mock('@/lib/shop/web-checkout-gate', () => ({ loadWebCheckoutBusiness: async () => ({ id: BIZ, name: 'Shop', country_code: 'NG', bot_code: 'SHOP', timezone: null, gateway: 'paystack', currency: 'NGN' }) }));
vi.mock('@/lib/customer-block', () => ({ webCheckoutBlocked: async () => false }));
vi.mock('@/lib/tax/server-quote', () => ({ quoteOrderTax: async () => ({ is_preview: true, created: false, server_total: 1000, server_discount: 0, server_volume_discount: 0, tax_snapshot: null }) }));
vi.mock('@/lib/shop/web-guest-user', () => ({ resolveWebGuestUser: async () => 'user-1' }));
vi.mock('@/lib/bot/flows/shared/payment', () => ({ initializePayment: (...a: unknown[]) => pay(...a) }));
vi.mock('@/lib/products/availability-today', () => ({ availabilityTimezone: () => 'Africa/Lagos', localDayIn: () => ({ date: '2026-12-16', weekday: 3 }) }));

const { POST } = await import('@/app/api/web-shop/checkout/route');
const { WebOrderReturn } = await import('@/app/payment-success/web-order-return');

const checkout = (body: Record<string, unknown>) => POST(new NextRequest('https://staging.waaiio.shop/api/web-shop/checkout', {
  method: 'POST', headers: { 'Content-Type': 'application/json', origin: 'https://staging.waaiio.shop' }, body: JSON.stringify(body),
}));
const cartBody = (over: Record<string, unknown> = {}) => ({
  tokenId: TOKEN, businessId: BIZ, zoneId: null, fulfilment: 'pickup', notes: '',
  items: [{ product_id: P1, variant_id: null, quantity: 1, unit_price: 1000, addons: [], name: 'x' }], expectedTotal: 1000, ...over,
});

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://staging.waaiio.com');
  vi.stubEnv('NEXT_PUBLIC_SHOP_URL', 'https://staging.waaiio.shop');
  rpc.mockReset(); pay.mockReset(); routerReplace.mockReset();
  pay.mockResolvedValue({ url: 'https://checkout.paystack.com/abc', reference: 'ref' });
  rpc.mockResolvedValue({ data: { order_id: ORDER, reference_code: 'ORD-1' }, error: null });
  tables = {
    web_checkout_tokens: [{ id: TOKEN, business_id: BIZ, phone_e164: '+2348011111111', phone_verified: true, name_first: 'A', name_last: 'B',
      email: null, email_verified: false, expires_at: new Date(Date.now() + 600_000).toISOString(), used_at: null, order_id: null }],
    delivery_zones: [],
    products: [{ id: P1, business_id: BIZ, name: 'Bag', price: 1000, is_active: true, has_variants: false, min_order_qty: 1, available_days: null, available_from: null, available_until: null }],
    product_variants: [], product_addons: [], promo_codes: [], customer_profiles: [],
    orders: [{ id: ORDER, business_id: BIZ, status: 'pending', total_amount: 1000, reference_code: 'ORD-1', user_id: 'user-1', channel: 'web', created_at: '2026-12-17T10:00:00.000Z' }],
  };
});
afterEach(() => { cleanup(); vi.unstubAllEnvs(); vi.useRealTimers(); });

describe('#1742 checkout keeps the order page on the host that placed the order', () => {
  it('card checkout: the order page is a same-host path, never the app domain', async () => {
    const res = await checkout(cartBody());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.orderPageUrl).toBe(`/order/${ORDER}`);
    expect(body.orderPageUrl).not.toContain('waaiio.com');
  });

  it('managed bank checkout: the order page is on the same host as the receipt cookie', async () => {
    vi.stubEnv('WAAIIO_WEB_BANK_ENABLED', 'true');
    vi.stubEnv('WAAIIO_BANK_VERIFIED_PROVIDER_ACCOUNTS', JSON.stringify({ paystack: { platform: { id: '123', live: false } } }));
    tables.businesses = [{ id: BIZ, subscription_tier: 'growth', metadata: { bank_transfer_enabled: true }, payout_mode: 'platform_managed' }];
    tables.business_bank_accounts = [{ business_id: BIZ, is_default: true, is_active: true, bank_name: 'Bank', account_number: '123', account_name: 'M' }];
    tables.platform_settings = [{ key: 'minimum_bank_transfer', value: { NG: 100 } }];
    const res = await checkout(cartBody({ paymentMethod: 'bank_transfer' }));
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toBeTruthy();
    expect((await res.json()).orderPageUrl).toBe(`/order/${ORDER}`);
  });
});

describe('#1742 payment return sends a web-shop customer to the shop domain order page', () => {
  it('shop domain configured: link and move go to the shop domain', async () => {
    vi.useFakeTimers();
    render(<WebOrderReturn orderId={ORDER} confirmed={false} />);
    expect(screen.getByRole('link', { name: 'View my order' }).getAttribute('href')).toBe(`https://staging.waaiio.shop/order/${ORDER}`);
    cleanup();
    const assign = vi.fn();
    const original = window.location;
    Object.defineProperty(window, 'location', { configurable: true, value: { ...original, replace: assign } });
    try {
      render(<WebOrderReturn orderId={ORDER} confirmed />);
      await act(async () => { vi.advanceTimersByTime(2_000); });
      expect(assign).toHaveBeenCalledWith(`https://staging.waaiio.shop/order/${ORDER}`);
      expect(routerReplace).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: original });
    }
  });

  it('shop domain not configured: unchanged same-host /order/<id>', async () => {
    vi.stubEnv('NEXT_PUBLIC_SHOP_URL', '');
    vi.useFakeTimers();
    render(<WebOrderReturn orderId={ORDER} confirmed />);
    await act(async () => { vi.advanceTimersByTime(6_000); });
    expect(screen.getByRole('link', { name: 'View my order' }).getAttribute('href')).toBe(`/order/${ORDER}`);
    expect(routerReplace).toHaveBeenCalledWith(`/order/${ORDER}`);
  });
});
