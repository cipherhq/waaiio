/**
 * #1201 step 2 (WS-C5): POST /api/web-shop/cart/stock run for real against the in-memory database
 * used by the shop page tests: variants, business scoping, availability today (business timezone).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { db, seed, product, P1, P2, OTHER_BIZ_PRODUCT } from '../../app/s/[slug]/__tests__/fake-db';

vi.mock('@/lib/supabase/service', async () => {
  const { query } = await import('../../app/s/[slug]/__tests__/fake-db');
  return { createServiceClient: () => ({ from: query }) };
});
const limit = vi.hoisted(() => ({ blocked: false }));
vi.mock('@/lib/rate-limit', () => ({
  getRateLimitKey: () => 'k',
  rateLimitResponseAsync: async () => (limit.blocked ? new Response(JSON.stringify({ error: 'slow down' }), { status: 429 }) : null),
}));

import { POST } from '@/app/api/web-shop/cart/stock/route';

const BIZ = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b';
const V1 = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1';
const V2 = 'a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2';

function req(body: unknown) {
  return new NextRequest('http://localhost/api/web-shop/cart/stock', { method: 'POST', body: JSON.stringify(body) });
}
async function check(items: unknown[]) {
  const res = await POST(req({ businessId: BIZ, items }));
  return { status: res.status, body: await res.json() };
}

beforeEach(() => {
  limit.blocked = false;
  seed({
    products: [
      product({ id: P1, name: 'Jollof', price: 2500, track_inventory: true, stock_quantity: 3 }),
      product({ id: P2, name: 'Shirt', price: 0, has_variants: true }),
    ],
    variants: [
      { id: V1, product_id: P2, label: 'M', price: 5000, stock_quantity: 2, is_active: true },
      { id: V2, product_id: P2, label: 'L', price: 5000, stock_quantity: null, is_active: false },
    ],
  });
  db.tables.businesses = db.tables.businesses.map(b => (b.id === 'biz-1' ? { ...b, id: BIZ } : b));
  db.tables.products = db.tables.products.map(p => (p.business_id === 'biz-1' ? { ...p, business_id: BIZ } : p));
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-15T10:00:00Z')); // Tuesday in Lagos
});
afterEach(() => vi.useRealTimers());

describe('POST /api/web-shop/cart/stock', () => {
  it('in stock → available', async () => {
    const r = await check([{ productId: P1, quantity: 3 }]);
    expect(r.status).toBe(200);
    expect(r.body.available).toBe(true);
  });

  it('more than stock → insufficient with how many are left', async () => {
    const r = await check([{ key: 'k1', productId: P1, quantity: 4 }]);
    expect(r.body.available).toBe(false);
    expect(r.body.items[0]).toMatchObject({ key: 'k1', ok: false, reason: 'insufficient', availableQuantity: 3 });
  });

  it('checks the variant: its stock, active state, and that a variant is given', async () => {
    expect((await check([{ productId: P2, variantId: V1, quantity: 2 }])).body.available).toBe(true);
    expect((await check([{ productId: P2, variantId: V1, quantity: 3 }])).body.items[0].reason).toBe('insufficient');
    expect((await check([{ productId: P2, variantId: V2, quantity: 1 }])).body.items[0].reason).toBe('unavailable');
    expect((await check([{ productId: P2, quantity: 1 }])).body.items[0].reason).toBe('variant_required');
  });

  it("another business's product is refused as not found", async () => {
    const r = await check([{ productId: OTHER_BIZ_PRODUCT, quantity: 1 }]);
    expect(r.body.items[0]).toMatchObject({ ok: false, reason: 'not_found' });
  });

  it('a product not on sale today (business timezone) is refused', async () => {
    db.tables.products = db.tables.products.map(p => (p.id === P1 ? { ...p, available_days: [1] } : p)); // Monday only
    expect((await check([{ productId: P1, quantity: 1 }])).body.items[0].reason).toBe('not_today');
  });

  it('bad input → 400; inactive business → 404; rate limited → 429', async () => {
    expect((await check([{ productId: 'not-a-uuid', quantity: 1 }])).status).toBe(400);
    expect((await check([{ productId: P1, quantity: 0 }])).status).toBe(400);
    expect((await POST(req({ businessId: BIZ, items: [] }))).status).toBe(400);
    db.tables.businesses = db.tables.businesses.map(b => (b.id === BIZ ? { ...b, status: 'suspended' } : b));
    expect((await check([{ productId: P1, quantity: 1 }])).status).toBe(404);
    limit.blocked = true;
    expect((await check([{ productId: P1, quantity: 1 }])).status).toBe(429);
  });
});
