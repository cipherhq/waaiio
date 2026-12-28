/** Route behaviour for POST /api/web-shop/checkout (#1201 step 2). Supabase is a table fake;
 * the SQL authority itself (token use, caps, order) is proven in web-checkout-636.pg.test.ts. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { NextRequest } from 'next/server';
import { calculateTaxQuote } from '@/lib/tax/calculation';

const BIZ = '11111111-1111-4111-8111-111111111111';
const TOKEN = '22222222-2222-4222-8222-222222222222';
const P1 = '33333333-3333-4333-8333-333333333333';
const V1 = '44444444-4444-4444-8444-444444444444';
const A1 = '55555555-5555-4555-8555-555555555555';
const ORDER = '66666666-6666-4666-8666-666666666666';

let tables: Record<string, unknown[]>;
const rpc = vi.fn();
const quote = vi.fn();
const pay = vi.fn();
const gate = vi.fn();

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
vi.mock('@/lib/shop/web-checkout-gate', () => ({ loadWebCheckoutBusiness: (...a: unknown[]) => gate(...a) }));
vi.mock('@/lib/customer-block', () => ({ webCheckoutBlocked: async () => false }));
vi.mock('@/lib/tax/server-quote', () => ({ quoteOrderTax: (...a: unknown[]) => quote(...a) }));
vi.mock('@/lib/shop/web-guest-user', () => ({ resolveWebGuestUser: async () => 'user-1' }));
vi.mock('@/lib/bot/flows/shared/payment', () => ({ initializePayment: (...a: unknown[]) => pay(...a) }));
vi.mock('@/lib/products/availability-today', () => ({ availabilityTimezone: () => 'Africa/Lagos', localDayIn: () => ({ date: '2026-12-16', weekday: 3 }) }));

const { POST } = await import('@/app/api/web-shop/checkout/route');

const call = (body: Record<string, unknown>) => POST(new NextRequest('http://x/api/web-shop/checkout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
const cartBody = (over: Record<string, unknown> = {}) => ({
  tokenId: TOKEN, businessId: BIZ, zoneId: null, fulfilment: 'pickup', notes: '',
  items: [{ product_id: P1, variant_id: V1, quantity: 2, unit_price: 1500, addons: [{ id: A1, quantity: 1 }], variant_label: 'FREE', name: 'x' }],
  ...over,
});

afterEach(() => vi.unstubAllEnvs());
beforeEach(() => {
  rpc.mockReset(); quote.mockReset(); pay.mockReset(); gate.mockReset();
  gate.mockResolvedValue({ id: BIZ, name: 'Mama Put', country_code: 'NG', bot_code: 'MAMA', timezone: null, gateway: 'paystack', currency: 'NGN' });
  quote.mockResolvedValue({ is_preview: true, created: false, server_total: 3300, server_discount: 0, server_volume_discount: 0, tax_snapshot: null });
  pay.mockResolvedValue({ url: 'https://checkout.paystack.com/abc', reference: 'ref' });
  rpc.mockResolvedValue({ data: { order_id: ORDER, reference_code: 'ORD-1' }, error: null });
  tables = {
    web_checkout_tokens: [{ id: TOKEN, business_id: BIZ, phone_e164: '+2348011111111', phone_verified: true, name_first: 'Ada', name_last: 'Obi',
      email: 'typed@example.test', email_verified: false, expires_at: new Date(Date.now() + 600_000).toISOString(), used_at: null, order_id: null }],
    delivery_zones: [],
    products: [{ id: P1, business_id: BIZ, name: 'Jollof', price: 1000, is_active: true, has_variants: true, min_order_qty: 1, available_days: null, available_from: null, available_until: null }],
    product_variants: [{ id: V1, product_id: P1, label: 'Large', price: 1500, is_active: true }],
    product_addons: [{ id: A1, business_id: BIZ, product_id: P1, name: 'Plantain', price: 300, price_type: 'fixed', min_quantity: 1, max_quantity: null, is_required: false, is_negotiable: false, is_active: true }],
    orders: [{ id: ORDER, business_id: BIZ, status: 'pending', total_amount: 3300, reference_code: 'ORD-1', user_id: 'user-1', channel: 'web', created_at: '2026-12-17T10:00:00.000Z' }],
    promo_codes: [],
    customer_profiles: [],
  };
});

describe('POST /api/web-shop/checkout', () => {
  it('places the order with database names and prices, then starts a web card payment', async () => {
    const res = await call(cartBody({ expectedTotal: 3300 }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ orderId: ORDER, paymentUrl: 'https://checkout.paystack.com/abc' });
    expect(rpc).toHaveBeenCalledTimes(1);
    const [name, args] = rpc.mock.calls[0];
    expect(name).toBe('svc_web_checkout_place_order');
    expect(args.p_order.items).toEqual([{ product_id: P1, quantity: 2, unit_price: 1500, variant_id: V1, variant_label: 'Large',
      addons: [{ id: A1, name: 'Plantain', price: 300, quantity: 1 }] }]);
    expect(args.p_order.total_amount).toBe(3300);
    expect(pay.mock.calls[0][1]).toMatchObject({ orderId: ORDER, confirmationOrigin: 'web', skipSaveCard: true, paymentSource: 'web_shop', checkoutExpiresAt: Date.parse('2026-12-17T10:00:00.000Z') / 1000 + 33 * 60,
      phone: '+2348011111111', userEmail: undefined });
  });

  it('commits a repeated-variant tax quote unchanged and initializes payment only from the persisted gross', async () => {
    const parent = `product:${P1}:${V1}`;
    const snapshot = calculateTaxQuote({ enabled: true, label: 'Tax', rateBps: 750, priceMode: 'exclusive' }, 'NGN', [
      { id: `${parent}:line:1`, description: 'Jollof', quantity: 1, unitAmount: 150000 },
      { id: `${parent}:line:2`, description: 'Jollof', quantity: 2, unitAmount: 150000 },
      { id: `addon:${parent}:line:2:${A1}`, description: 'Plantain', quantity: 1, unitAmount: 30000 },
    ]);
    quote.mockResolvedValueOnce({ is_preview: true, created: false, server_total: 5160, server_discount: 0, server_volume_discount: 0, tax_snapshot: snapshot });
    tables.orders[0] = { ...(tables.orders[0] as object), total_amount: 5160 };
    const items = [{ product_id: P1, variant_id: V1, quantity: 1, unit_price: 1500 },
      { product_id: P1, variant_id: V1, quantity: 2, unit_price: 1500, addons: [{ id: A1, quantity: 1 }] }];
    const response = await call(cartBody({ items, expectedTotal: 5160 }));
    expect(response.status).toBe(200);
    expect(rpc.mock.calls[0][1].p_order).toMatchObject({ items: quote.mock.calls[0][1].items, tax_snapshot: snapshot, total_amount: 5160 });
    expect(rpc.mock.calls[0][1].p_order.items).toHaveLength(2);
    expect(pay.mock.calls[0][1]).toMatchObject({ orderId: ORDER, amount: 5160 });
  });

  it('never uses the code when the phone is not verified, the shop is not eligible, or the price changed', async () => {
    tables.web_checkout_tokens[0] = { ...(tables.web_checkout_tokens[0] as object), phone_verified: false };
    expect((await call(cartBody())).status).toBe(401);
    tables.web_checkout_tokens[0] = { ...(tables.web_checkout_tokens[0] as object), phone_verified: true };

    gate.mockResolvedValueOnce(null);
    expect((await call(cartBody())).status).toBe(400);

    const stale = await call(cartBody({ items: [{ product_id: P1, variant_id: V1, quantity: 2, unit_price: 1200 }] }));
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: 'PRICE_CHANGED', staleItems: [{ product_id: P1, newPrice: 1500 }] });
    expect(rpc).not.toHaveBeenCalled();
    expect(pay).not.toHaveBeenCalled();
  });

  it('stops when the price check fails — no fallback total, no order', async () => {
    quote.mockRejectedValueOnce(new Error('connection reset'));
    const res = await call(cartBody());
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'PRICE_CHECK_FAILED' });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('refuses a total the customer was not shown', async () => {
    const res = await call(cartBody({ expectedTotal: 3000 }));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'TOTAL_CHANGED', total: 3300 });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('tells the customer about an invalid promo instead of dropping it', async () => {
    const res = await call(cartBody({ promoCode: 'nope' }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'PROMO_INVALID' });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('a shop without zones: Delivery or Pickup is required, Delivery needs an address (WS-D2)', async () => {
    const none = await call(cartBody({ fulfilment: undefined }));
    expect(none.status).toBe(400);
    expect(await none.json()).toMatchObject({ code: 'ZONE_REQUIRED' });

    const noAddress = await call(cartBody({ fulfilment: 'delivery', address: '' }));
    expect(noAddress.status).toBe(400);
    expect(await noAddress.json()).toMatchObject({ code: 'ADDRESS_REQUIRED' });
    expect(rpc).not.toHaveBeenCalled();

    expect((await call(cartBody({ fulfilment: 'delivery', address: '12 Allen Ave' }))).status).toBe(200);
    expect(rpc.mock.calls[0][1].p_order).toMatchObject({ delivery_address: '12 Allen Ave', notes: null, shipping_cost: 0 });
  });

  it('a shop without zones: Pickup stores no address and the WhatsApp pickup marker', async () => {
    expect((await call(cartBody({ fulfilment: 'pickup', address: 'ignored', notes: 'No pepper' }))).status).toBe(200);
    expect(rpc.mock.calls[0][1].p_order).toMatchObject({ delivery_address: null, notes: 'Pickup order — No pepper' });
  });

  it('requires a delivery choice and an address for delivery; refuses negotiable zones', async () => {
    tables.delivery_zones = [
      { id: 'z-del', business_id: BIZ, name: 'Lekki', price: 500, is_pickup: false, is_negotiable: false, is_active: true },
      { id: 'z-neg', business_id: BIZ, name: 'Far', price: 0, is_pickup: false, is_negotiable: true, is_active: true },
    ];
    expect(await (await call(cartBody())).json()).toMatchObject({ code: 'ZONE_REQUIRED' });
    expect(await (await call(cartBody({ zoneId: 'z-del' }))).json()).toMatchObject({ code: 'ADDRESS_REQUIRED' });
    expect(await (await call(cartBody({ zoneId: 'z-neg', address: 'x' }))).json()).toMatchObject({ code: 'WHATSAPP_ONLY' });
    expect(await (await call(cartBody({ notes: 'x'.repeat(501) }))).json()).toMatchObject({ code: 'NOTES_TOO_LONG' });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('maps the database answers: unpaid order waiting, shop busy, sold out', async () => {
    rpc.mockResolvedValueOnce({ data: { error: 'unpaid_order_exists', order_id: ORDER }, error: null });
    const unpaid = await call(cartBody());
    expect(unpaid.status).toBe(409);
    expect(await unpaid.json()).toMatchObject({ code: 'UNPAID_ORDER_EXISTS', orderId: ORDER });

    rpc.mockResolvedValueOnce({ data: { error: 'shop_busy' }, error: null });
    expect(await (await call(cartBody())).json()).toMatchObject({ code: 'SHOP_BUSY', error: 'This shop is busy right now. Order on WhatsApp.' });

    rpc.mockResolvedValueOnce({ data: null, error: { message: 'insufficient_stock:Product x has 1' } });
    const sold = await call(cartBody());
    expect(sold.status).toBe(409);
    expect(await sold.json()).toMatchObject({ code: 'OUT_OF_STOCK' });
    expect(pay).not.toHaveBeenCalled();
  });

  it('a repeat submit of a used code reopens payment for its own order (no second order)', async () => {
    tables.web_checkout_tokens[0] = { ...(tables.web_checkout_tokens[0] as object), used_at: new Date().toISOString(), order_id: ORDER };
    const res = await call(cartBody());
    expect(res.status).toBe(200);
    expect(rpc).not.toHaveBeenCalled();
    expect(pay).toHaveBeenCalledTimes(1);
  });

  it('keeps the order and answers PAYMENT_INIT_FAILED when the payment page cannot open', async () => {
    pay.mockResolvedValueOnce(null);
    const res = await call(cartBody());
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ code: 'PAYMENT_INIT_FAILED', orderId: ORDER });
  });
});


describe('managed Bank checkout admission', () => {
  function eligible() {
    vi.stubEnv('WAAIIO_WEB_BANK_ENABLED','true');
    vi.stubEnv('WAAIIO_BANK_VERIFIED_PROVIDER_ACCOUNTS',JSON.stringify({paystack:{platform:{id:'123',live:false}}}));
    tables.businesses=[{id:BIZ,subscription_tier:'growth',metadata:{bank_transfer_enabled:true},payout_mode:'platform_managed'}];
    tables.business_bank_accounts=[{business_id:BIZ,is_default:true,is_active:true,bank_name:'Bank',account_number:'123',account_name:'Merchant'}];
    tables.platform_settings=[{key:'minimum_bank_transfer',value:{NG:100}}];
  }
  it('managed placement commits only a digest and returns a scoped Secure HttpOnly receipt cookie, never invokes legacy initialization',async()=>{
    eligible();
    const response=await call(cartBody({paymentMethod:'bank_transfer',expectedTotal:3300}));expect(response.status).toBe(200);
    const result=await response.json();expect(result).toMatchObject({orderId:ORDER,paymentUrl:null});
    const header=response.headers.get('set-cookie')!;expect(header).toMatch(/HttpOnly/i);expect(header).toMatch(/Secure/i);expect(header).toMatch(/SameSite=lax/i);
    const raw=header.split(';')[0].split('=')[1];expect(JSON.stringify(result)).not.toContain(raw);
    expect(rpc).toHaveBeenCalledWith('svc_web_bank_place_647',expect.objectContaining({p_method:'bank_transfer',p_digest:createHash('sha256').update(raw).digest('hex'),p_order:expect.objectContaining({total_amount:3300})}));
    expect(pay).not.toHaveBeenCalled();
  });
  it('unconfigured provider cohort retains legacy card, and explicit bank selection fails without placement',async()=>{
    eligible();vi.stubEnv('WAAIIO_BANK_VERIFIED_PROVIDER_ACCOUNTS','{}');
    const bank=await call(cartBody({paymentMethod:'bank_transfer'}));expect(bank.status).toBe(409);expect(rpc).not.toHaveBeenCalled();
    const card=await call(cartBody());expect(card.status).toBe(200);expect(rpc.mock.calls[0][0]).toBe('svc_web_checkout_place_order');expect(pay).toHaveBeenCalledOnce();
  });
  it('ambiguous managed placement never falls back; a used managed token without receipt asks for recovery even when disabled',async()=>{
    eligible();rpc.mockResolvedValueOnce({error:{message:'ambiguous transport'},data:null});
    const first=await call(cartBody({paymentMethod:'bank_transfer'}));expect(first.status).toBeGreaterThanOrEqual(400);expect(rpc).toHaveBeenCalledTimes(1);expect(pay).not.toHaveBeenCalled();
    vi.stubEnv('WAAIIO_WEB_BANK_ENABLED','false');tables.web_checkout_tokens=[{...(tables.web_checkout_tokens[0] as object),used_at:new Date().toISOString(),order_id:ORDER}];
    tables.web_order_tenders=[{order_id:ORDER,business_id:BIZ,customer_user_id:'88888888-8888-4888-8888-888888888888',verified_phone:'+2348011111111',winner_payment_id:null}];
    const repeat=await call(cartBody());expect(repeat.status).toBe(401);expect(await repeat.json()).toMatchObject({code:'RECEIPT_REQUIRED'});expect(pay).not.toHaveBeenCalled();expect(rpc).toHaveBeenCalledTimes(1);
  });
});

describe('the card total the page showed, payment fee included (6e; F15, F17)', () => {
  const withFee = { url: 'https://checkout.paystack.com/abc', reference: 'ref', customerFee: { goods: 3300, fee: 51.5, total: 3351.5 } };

  it('opens the payment page when it charges exactly the total the page showed', async () => {
    pay.mockResolvedValueOnce(withFee);
    const json = await (await call(cartBody({ expectedTotal: 3300, expectedPayTotal: 3351.5 }))).json();
    expect(json).toMatchObject({ orderId: ORDER, paymentUrl: 'https://checkout.paystack.com/abc' });
    expect(json).not.toHaveProperty('totalChanged');
  });

  it('asks again, naming the new total, when the payment would charge a fee the page did not show', async () => {
    pay.mockResolvedValueOnce(withFee);
    const json = await (await call(cartBody({ expectedTotal: 3300 }))).json();
    expect(json).toMatchObject({ orderId: ORDER, totalChanged: true, totalToPay: 3351.5, paymentFee: 51.5 });
  });

  it('asks again when the page showed a fee and the payment now carries none', async () => {
    const json = await (await call(cartBody({ expectedTotal: 3300, expectedPayTotal: 3351.5 }))).json();
    expect(json).toMatchObject({ totalChanged: true, totalToPay: 3300 });
    expect(json).not.toHaveProperty('paymentFee');
  });

  it('changes nothing when there is no fee on either side, which is every checkout today', async () => {
    const json = await (await call(cartBody({ expectedTotal: 3300 }))).json();
    expect(json).not.toHaveProperty('totalChanged');
    expect(json).toMatchObject({ paymentUrl: 'https://checkout.paystack.com/abc' });
  });

});
