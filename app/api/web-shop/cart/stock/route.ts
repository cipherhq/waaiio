import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { availabilityTimezone, localDayIn } from '@/lib/products/availability-today';
import { isAvailableOn } from '@/lib/products/availability';
import { checkCartLines, type StockLineInput, type StockProductRow, type StockVariantRow } from '@/lib/shop/cart-stock-rules';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * POST /api/web-shop/cart/stock (#1201 step 2, WS-C5)
 *
 * Batch availability for cart lines, with the bot's rules: the product belongs to this business,
 * is active and not deleted, is on sale today in the business timezone (M555), and has enough
 * stock; a variant must belong to the product, be active and have enough stock. Quantities of the
 * same product/variant across lines are added up. Body: { businessId, items: [{ key?, productId,
 * variantId?, quantity }] } (snake_case product_id / variant_id also accepted).
 * Returns { available, items: StockLineResult[] }.
 */
export async function POST(request: NextRequest) {
  const ipLimit = await rateLimitResponseAsync(getRateLimitKey(request, 'web-stock'), 20, 60_000);
  if (ipLimit) return ipLimit;

  let body: { businessId?: unknown; items?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  }
  const businessId = typeof body?.businessId === 'string' ? body.businessId : '';
  const raw = Array.isArray(body?.items) ? body.items : [];
  if (!UUID_RE.test(businessId) || raw.length === 0) {
    return NextResponse.json({ error: 'Business ID and items required' }, { status: 400 });
  }
  if (raw.length > 50) {
    return NextResponse.json({ error: 'Too many items' }, { status: 400 });
  }

  const lines: StockLineInput[] = [];
  for (const r of raw as Array<Record<string, unknown>>) {
    const productId = String(r?.productId ?? r?.product_id ?? '');
    const variantRaw = r?.variantId ?? r?.variant_id;
    const variantId = variantRaw ? String(variantRaw) : undefined;
    const quantity = Number(r?.quantity);
    if (!UUID_RE.test(productId) || (variantId && !UUID_RE.test(variantId)) || !Number.isInteger(quantity) || quantity < 1 || quantity > 9999) {
      return NextResponse.json({ error: 'Invalid item' }, { status: 400 });
    }
    lines.push({ key: typeof r?.key === 'string' ? r.key.slice(0, 500) : undefined, productId, variantId, quantity });
  }

  try {
    const supabase = createServiceClient();
    const { data: biz } = await supabase
      .from('businesses')
      .select('id, status, timezone, country_code')
      .eq('id', businessId)
      .maybeSingle();
    if (!biz || (biz as { status: string }).status !== 'active') {
      return NextResponse.json({ error: 'Shop not available' }, { status: 404 });
    }

    const productIds = [...new Set(lines.map(l => l.productId))];
    const variantIds = [...new Set(lines.map(l => l.variantId).filter((v): v is string => !!v))];
    const [pRes, vRes] = await Promise.all([
      supabase
        .from('products')
        .select('id, has_variants, track_inventory, stock_quantity, is_active, deleted_at, available_days, available_from, available_until')
        .eq('business_id', businessId)
        .in('id', productIds),
      variantIds.length > 0
        ? supabase.from('product_variants').select('id, product_id, stock_quantity, is_active').in('id', variantIds)
        : Promise.resolve({ data: [] as StockVariantRow[], error: null }),
    ]);
    if (pRes.error || vRes.error) {
      return NextResponse.json({ error: 'Internal error' }, { status: 500 });
    }

    const b = biz as { timezone: string | null; country_code: string | null };
    const today = localDayIn(availabilityTimezone(b.timezone, b.country_code));
    const items = checkCartLines(
      lines,
      (pRes.data || []) as unknown as StockProductRow[],
      (vRes.data || []) as unknown as StockVariantRow[],
      p => isAvailableOn(p, today),
    );
    return NextResponse.json({ available: items.every(r => r.ok), items });
  } catch {
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}
