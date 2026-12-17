/**
 * #1201 step 2, WS-OP3: GET /api/web-shop/order/[id]/reorder builds the refill list from today's
 * shop (server-side names and prices), lists what is gone, and carries no promo.
 */
import { describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { createOrderDb, type Read } from './helpers/web-shop-order-db';

const H = vi.hoisted(() => ({ db: null as unknown, shop: null as unknown, config: null as unknown }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => H.db }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/rate-limit', () => ({ getRateLimitKey: () => 'k', rateLimitResponseAsync: async () => null }));
vi.mock('@/lib/shop/public-shop', () => ({ loadPublicShop: async () => H.shop }));
vi.mock('@/lib/shop/web-shop-config', () => ({ loadWebShopConfig: async () => H.config }));

const ORDER = '7a1c2b3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const BIZ = '11111111-1111-4111-8111-111111111111';

function setup() {
  const db = createOrderDb((read: Read) => {
    if (read.table === 'orders') return { data: {
      id: ORDER, business_id: BIZ,
      order_items: [
        { product_id: 'p1', variant_id: null, quantity: 2, addons: null, products: { name: 'Jollof rice' } },
        { product_id: 'p2', variant_id: null, quantity: 1, addons: null, products: { name: 'Zobo' } },
      ],
    } };
    if (read.table === 'businesses') return { data: { id: BIZ, name: 'Mama Put', slug: 'mama-put', bot_code: 'MAMAPUT', country_code: 'NG' } };
    return { data: null };
  });
  H.db = db.client;
  H.shop = { kind: 'ok', orderUrl: 'https://waaiio.com/m/MAMAPUT/order', whiteLabel: false, sections: [{ title: 'Food', todaysMenu: false, products: [{
    id: 'p1', name: 'Jollof rice', images: [], cart: { mode: 'quick', basePrice: 3000, minOrderQty: 1, variants: [], addons: [] },
  }] }] };
  H.config = { webEligible: true };
}

async function get() {
  const { GET } = await import('@/app/api/web-shop/order/[id]/reorder/route');
  const res = await GET(new NextRequest(`http://localhost/api/web-shop/order/${ORDER}/reorder`), { params: Promise.resolve({ id: ORDER }) });
  return { status: res.status, body: await res.json() };
}

describe('Order again', () => {
  it("refills at today's price and names what is no longer available", async () => {
    setup();
    const { status, body } = await get();
    expect(status).toBe(200);
    expect(body.slug).toBe('mama-put');
    expect(body.items).toEqual([expect.objectContaining({ product_id: 'p1', price: 3000, quantity: 2 })]);
    expect(body.unavailable).toEqual(['Zobo']);
    expect(JSON.stringify(body)).not.toMatch(/promo/i);
  });

  it('a shop that cannot take online orders gets no refill list', async () => {
    setup();
    H.config = null;
    const { body } = await get();
    expect(body).toMatchObject({ webEligible: false, items: [], slug: 'mama-put' });
  });
});
