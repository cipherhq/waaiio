import { NextRequest, NextResponse } from 'next/server';
import { managedAccess } from '@/lib/shop/web-bank-service';
import { createServiceClient } from '@/lib/supabase/service';
import { logger } from '@/lib/logger';
import { getRateLimitKey, rateLimitResponseAsync } from '@/lib/rate-limit';
import { loadPublicShop, type ShopBusiness } from '@/lib/shop/public-shop';
import { loadWebShopConfig } from '@/lib/shop/web-shop-config';
import type { WebCartItem } from '@/lib/shop/web-shop-types';
import { isOrderId, refillLine, type StoredLine } from '../order-view';

/**
 * GET /api/web-shop/order/[id]/reorder
 *
 * "Order again" (WS-OP3): the server builds the refill list from today's shop, the same reader as
 * the shop page, so the browser never sets a name or price. The page writes `items` into the cart
 * and lists `unavailable` by name.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  if (!isOrderId(id)) return NextResponse.json({ error: 'Order not found' }, { status: 404 });
  const limited = await rateLimitResponseAsync(getRateLimitKey(request, 'web-order-reorder'), 20, 60_000);
  if (limited) return limited;

  try {
    const service = createServiceClient();
    const access = await managedAccess(service, request, id);
    if (access.kind === 'denied') return NextResponse.json({ error: 'Order not found' }, { status: 404, headers: { 'Cache-Control': 'private, no-store' } });

    const { data: order, error } = await service
      .from('orders')
      .select('id, business_id, order_items(product_id, variant_id, quantity, addons, products(name))')
      .eq('id', id)
      .eq('channel', 'web')
      .maybeSingle();
    if (error) return NextResponse.json({ error: 'Try again' }, { status: 503 });
    if (!order) return NextResponse.json({ error: 'Order not found' }, { status: 404 });

    const { data: biz } = await service
      .from('businesses')
      .select('id, name, slug, bot_code, country_code')
      .eq('id', order.business_id)
      .maybeSingle();
    if (!biz?.slug) return NextResponse.json({ error: 'Shop not available' }, { status: 404 });
    const business = biz as ShopBusiness;

    const shop = await loadPublicShop(service, business);
    if (shop.kind !== 'ok') return NextResponse.json({ businessId: business.id, slug: business.slug, webEligible: false, items: [], unavailable: [] });
    const config = await loadWebShopConfig(service, business, business.slug, shop.orderUrl);
    if (!config?.webEligible) {
      return NextResponse.json({ businessId: business.id, slug: business.slug, webEligible: false, items: [], unavailable: [] });
    }

    const products = new Map(shop.sections.flatMap(s => s.products).map(p => [p.id, p]));
    const items: WebCartItem[] = [];
    const unavailable: string[] = [];
    for (const line of (order.order_items as unknown as StoredLine[]) || []) {
      const item = refillLine(line, line.product_id ? products.get(line.product_id) : undefined);
      if (item) items.push(item);
      else unavailable.push(line.products?.name || 'An item');
    }

    return NextResponse.json(
      { businessId: business.id, slug: business.slug, webEligible: true, items, unavailable },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (err) {
    logger.error('[WEB-SHOP] reorder error', { orderId: id, error: (err as Error).message });
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}
