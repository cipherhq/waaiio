/** Route behaviour for POST /api/web-shop/checkout/quote (#1201 step 2, WS-C1–C6). Supabase is a
 * table fake and the tax/total authority (quoteOrderTax) is stood in for; line building and
 * promo eligibility run for real. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const BIZ = '11111111-1111-4111-8111-111111111111';
const P1 = '33333333-3333-4333-8333-333333333333';
const V1 = '44444444-4444-4444-8444-444444444444';
const A1 = '55555555-5555-4555-8555-555555555555';
const Z1 = '77777777-7777-4777-8777-777777777777';
const ZNEG = '88888888-8888-4888-8888-888888888888';
const PROMO = '99999999-9999-4999-8999-999999999999';

let tables: Record<string, unknown[]>;
const quote = vi.fn();
const gate = vi.fn();

function chain(table: string) {
  const filters: Array<[string, unknown]> = [];
  const rows = () => (tables[table] || []).filter(r => filters.every(([k, v]) => (r as Record<string, unknown>)[k] === v));
  const c: Record<string, unknown> = {};
  for (const m of ['select', 'in', 'is', 'gte', 'neq', 'order', 'limit']) c[m] = () => c;
  c.eq = (k: string, v: unknown) => { filters.push([k, v]); return c; };
  c.maybeSingle = async () => ({ data: rows()[0] ?? null, error: null });
  c.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: rows(), error: null }).then(res);
  return c;
}

vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => ({ from: chain, rpc: () => { throw new Error('no rpc expected'); } }) }));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: async () => null, getRateLimitKey: () => 'k' }));
vi.mock('@/lib/shop/web-checkout-gate', () => ({ loadWebCheckoutBusiness: (...a: unknown[]) => gate(...a) }));
vi.mock('@/lib/tax/server-quote', () => ({ quoteOrderTax: (...a: unknown[]) => quote(...a) }));
// 6e: the card fee shown at checkout. The writer's own rules are proved in customer-fee-writer.test.ts;
// here it answers "no line" (every shop today) unless a case sets one.
const feeWriter = vi.hoisted(() => ({ fee: null as number | null, asked: [] as Record<string, unknown>[] }));
vi.mock('@/lib/payments/customerFeeWriter', () => ({
  resolveCustomerFeeForPayment: async (_db: unknown, inputs: Record<string, unknown>) => {
    feeWriter.asked.push(inputs);
    return feeWriter.fee == null ? { fee: null } : { fee: feeWriter.fee, basis: {}, configVersionId: 'cfg' };
  },
}));
vi.mock('@/lib/products/availability-today', () => ({ availabilityTimezone: () => 'Africa/Lagos', localDayIn: () => ({ date: '2026-12-16', weekday: 3 }) }));

const { POST } = await import('@/app/api/web-shop/checkout/quote/route');

const call = (body: Record<string, unknown>) => POST(new NextRequest('http://x/api/web-shop/checkout/quote', { method: 'POST', body: JSON.stringify(body) }));
const line = { product_id: P1, variant_id: V1, quantity: 2, unit_price: 1500, addons: [{ id: A1, quantity: 1 }] };
const body = (over: Record<string, unknown> = {}) => ({ businessId: BIZ, items: [line], zoneId: null, ...over });

beforeEach(() => {
  feeWriter.fee = null; feeWriter.asked = [];
  quote.mockReset(); gate.mockReset();
  gate.mockResolvedValue({ id: BIZ, name: 'Mama Put', country_code: 'NG', bot_code: 'MAMA', timezone: null, gateway: 'paystack', currency: 'NGN' });
  quote.mockResolvedValue({ is_preview: true, created: false, server_total: 4300, server_discount: 0, server_volume_discount: 0, tax_snapshot: null });
  tables = {
    delivery_zones: [
      { id: Z1, business_id: BIZ, is_active: true, price: '1000', is_negotiable: false },
      { id: ZNEG, business_id: BIZ, is_active: true, price: 0, is_negotiable: true },
    ],
    products: [{ id: P1, business_id: BIZ, name: 'Jollof', price: 1000, is_active: true, has_variants: true, min_order_qty: 1, available_days: null, available_from: null, available_until: null, deleted_at: null }],
    product_variants: [{ id: V1, product_id: P1, label: 'Large', price: 1500, is_active: true }],
    product_addons: [{ id: A1, business_id: BIZ, product_id: P1, name: 'Plantain', price: 300, price_type: 'fixed', min_quantity: 1, max_quantity: null, is_required: false, is_negotiable: false, is_active: true }],
    promo_codes: [],
  };
});

describe('POST /api/web-shop/checkout/quote', () => {
  it('quotes from database prices and the zone price; the total comes from the database preview', async () => {
    const res = await call(body({ zoneId: Z1 }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      subtotal: 3000, addonsTotal: 300, shipping: 1000, discount: 0, volumeDiscount: 0, tax: 0, total: 4300, promoApplied: false, promoError: null,
    });
    const args = quote.mock.calls[0][1];
    expect(args).toMatchObject({ businessId: BIZ, userId: null, shippingCost: 1000, deliveryZoneId: Z1, promoCodeId: null });
    expect(args.items).toEqual([{ product_id: P1, quantity: 2, unit_price: 1500, variant_id: V1, variant_label: 'Large',
      addons: [{ id: A1, name: 'Plantain', price: 300, quantity: 1 }] }]);
  });

  it('shows authoritative tax for two configurations of the same variant and preserves both rows', async () => {
    const plain = { ...line, quantity: 1, addons: null };
    quote.mockResolvedValueOnce({ is_preview: true, created: false, server_total: 5160, server_discount: 0, server_volume_discount: 0,
      tax_snapshot: { currency: 'NGN', taxAmount: 36000 } });
    expect(await (await call(body({ items: [plain, line] }))).json()).toMatchObject({ subtotal: 4500, addonsTotal: 300, tax: 360, total: 5160 });
    expect(quote.mock.calls[0][1].items).toEqual([
      { product_id: P1, quantity: 1, unit_price: 1500, variant_id: V1, variant_label: 'Large', addons: null },
      { product_id: P1, quantity: 2, unit_price: 1500, variant_id: V1, variant_label: 'Large', addons: [{ id: A1, name: 'Plantain', price: 300, quantity: 1 }] },
    ]);
  });

  it('a negotiable or unknown zone: ZONE_UNAVAILABLE and no price check', async () => {
    for (const zoneId of [ZNEG, '00000000-0000-4000-8000-000000000000']) {
      const res = await call(body({ zoneId }));
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'ZONE_UNAVAILABLE' });
    }
    expect(quote).not.toHaveBeenCalled();
  });

  it('an unreadable cart or shop id: INVALID_CART', async () => {
    for (const b of [body({ items: [] }), body({ items: [{ ...line, product_id: 'x' }] }), body({ items: [{ ...line, quantity: 0 }] }), body({ businessId: 'nope' })]) {
      const res = await call(b);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'INVALID_CART' });
    }
    expect(gate).not.toHaveBeenCalled();
  });

  it('a shop that cannot take web orders: NOT_AVAILABLE', async () => {
    gate.mockResolvedValueOnce(null);
    const res = await call(body());
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'NOT_AVAILABLE' });
  });

  it('a stale cart price: 409 PRICE_CHANGED with the new price', async () => {
    const res = await call(body({ items: [{ ...line, unit_price: 1200 }] }));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'PRICE_CHANGED', staleItems: [{ product_id: P1, newPrice: 1500 }] });
    expect(quote).not.toHaveBeenCalled();
  });

  it('a promo problem is shown in the quote, not dropped silently', async () => {
    const unknown = await call(body({ promoCode: 'nope' }));
    expect(unknown.status).toBe(200);
    expect(await unknown.json()).toMatchObject({ promoApplied: false, promoError: 'This promo code is not valid for this business.' });

    tables.promo_codes = [{ id: PROMO, business_id: BIZ, code: 'OLD10', is_active: true, discount_type: 'percentage', discount_value: 10,
      current_uses: 0, max_uses: null, valid_from: null, valid_until: '2020-01-01T00:00:00Z', applicable_services: null, applicable_flow_types: null }];
    const expired = await call(body({ promoCode: 'old10' }));
    expect(await expired.json()).toMatchObject({ promoApplied: false, promoError: 'This promo code has expired.' });
    expect(quote.mock.calls.every(c => c[1].promoCodeId === null)).toBe(true);
  });

  it('a valid promo is passed to the database preview and shown as applied', async () => {
    tables.promo_codes = [{ id: PROMO, business_id: BIZ, code: 'SAVE10', is_active: true, discount_type: 'percentage', discount_value: 10,
      current_uses: 0, max_uses: null, valid_from: null, valid_until: null, applicable_services: null, applicable_flow_types: null }];
    quote.mockResolvedValueOnce({ server_total: 2970, server_discount: 330, server_volume_discount: 0, tax_snapshot: null });
    const res = await call(body({ promoCode: 'save10' }));
    expect(await res.json()).toMatchObject({ promoApplied: true, promoError: null, discount: 330, total: 2970 });
    expect(quote.mock.calls[0][1].promoCodeId).toBe(PROMO);
  });

  it('the price check failing: 503 PRICE_CHECK_FAILED, no fallback total', async () => {
    quote.mockRejectedValueOnce(new Error('connection reset'));
    const res = await call(body());
    expect(res.status).toBe(503);
    const json = await res.json();
    expect(json).toMatchObject({ code: 'PRICE_CHECK_FAILED' });
    expect(json.total).toBeUndefined();
  });

  it('a stock error from the preview: 409 OUT_OF_STOCK', async () => {
    quote.mockRejectedValueOnce(new Error('insufficient stock: Jollof'));
    const res = await call(body());
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'OUT_OF_STOCK' });
  });
});

describe('the payment fee shown before paying by card (6e; F15, S9)', () => {
  it('adds the fee and the total to pay, worked out on the quoted total, as amounts only', async () => {
    feeWriter.fee = 64.5;
    const json = await (await call(body({ zoneId: Z1 }))).json();
    expect(json).toMatchObject({ total: 4300, paymentFee: 64.5, totalToPay: 4364.5 });
    expect(feeWriter.asked).toEqual([{ businessId: BIZ, goodsMajor: 4300, transactionCategory: 'ordering' }]);
  });

  it('adds nothing when there is no line, so the page is exactly as before', async () => {
    const json = await (await call(body({ zoneId: Z1 }))).json();
    expect(json).not.toHaveProperty('paymentFee');
    expect(json).not.toHaveProperty('totalToPay');
  });

  it('does not offer a line on an order that will carry a tax record (S29)', async () => {
    feeWriter.fee = 64.5;
    quote.mockResolvedValueOnce({ is_preview: true, created: false, server_total: 5160, server_discount: 0, server_volume_discount: 0,
      tax_snapshot: { currency: 'NGN', taxAmount: 36000 } });
    const json = await (await call(body())).json();
    expect(json).not.toHaveProperty('paymentFee');
    expect(feeWriter.asked).toEqual([]);
  });
});
