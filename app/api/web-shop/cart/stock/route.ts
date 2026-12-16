import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';

/**
 * POST /api/web-shop/cart/stock
 *
 * Check stock availability for cart items before checkout (WS-C4).
 * Returns items that are out of stock or have insufficient quantity.
 */
export async function POST(request: NextRequest) {
  const ipLimit = await rateLimitResponseAsync(getRateLimitKey(request, 'web-stock'), 20, 60_000);
  if (ipLimit) return ipLimit;

  try {
    const { businessId, items } = await request.json() as {
      businessId: string;
      items: Array<{ product_id: string; quantity: number }>;
    };

    if (!businessId || !items?.length) {
      return NextResponse.json({ error: 'Business ID and items required' }, { status: 400 });
    }

    if (items.length > 50) {
      return NextResponse.json({ error: 'Too many items' }, { status: 400 });
    }

    const supabase = createServiceClient();

    const productIds = items.map(i => i.product_id);
    const { data: products } = await supabase
      .from('products')
      .select('id, name, track_inventory, stock_quantity, is_active')
      .eq('business_id', businessId)
      .in('id', productIds);

    if (!products) {
      return NextResponse.json({ available: true, issues: [] });
    }

    const productMap = new Map(products.map(p => [p.id, p]));
    const issues: Array<{ product_id: string; name: string; reason: string; available: number }> = [];

    for (const item of items) {
      const product = productMap.get(item.product_id);
      if (!product) {
        issues.push({
          product_id: item.product_id,
          name: 'Unknown product',
          reason: 'not_found',
          available: 0,
        });
        continue;
      }
      if (!product.is_active) {
        issues.push({
          product_id: item.product_id,
          name: product.name,
          reason: 'unavailable',
          available: 0,
        });
        continue;
      }
      if (product.track_inventory && product.stock_quantity !== null) {
        if (product.stock_quantity < item.quantity) {
          issues.push({
            product_id: item.product_id,
            name: product.name,
            reason: product.stock_quantity === 0 ? 'out_of_stock' : 'insufficient',
            available: product.stock_quantity,
          });
        }
      }
    }

    return NextResponse.json({
      available: issues.length === 0,
      issues,
    });
  } catch {
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}
