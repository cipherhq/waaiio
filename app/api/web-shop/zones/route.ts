import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { loadWebCheckoutBusiness } from '@/lib/shop/web-checkout-gate';
import { shopOrderUrl } from '@/lib/shop/public-shop';

/**
 * GET /api/web-shop/zones?slug=<slug> — what the checkout page needs (#1201 step 2, WS-D1):
 * the shop (only when it may take web orders today), its "Order on WhatsApp" link, and its
 * active fixed-price delivery/pickup options, pickup first then by name. Negotiable zones
 * are left out; `hasNegotiable` lets the page show "Ask on WhatsApp" for them.
 */
export async function GET(request: NextRequest) {
  const ipLimit = await rateLimitResponseAsync(getRateLimitKey(request, 'web-zones'), 30, 60_000);
  if (ipLimit) return ipLimit;

  const slug = request.nextUrl.searchParams.get('slug') || '';
  if (!slug || slug.length > 120) return NextResponse.json({ error: 'Shop not found' }, { status: 404 });

  const supabase = createServiceClient();
  const { data: row } = await supabase.from('businesses').select('id').eq('slug', slug).maybeSingle();
  const biz = row ? await loadWebCheckoutBusiness(supabase, row.id as string) : null;
  if (!biz) return NextResponse.json({ error: 'Online ordering is not available for this shop', code: 'NOT_AVAILABLE' }, { status: 404 });

  const { data: zones, error } = await supabase
    .from('delivery_zones')
    .select('id, name, price, estimated_time, is_pickup, is_negotiable')
    .eq('business_id', biz.id)
    .eq('is_active', true)
    .order('is_pickup', { ascending: false })
    .order('name');
  if (error) return NextResponse.json({ error: 'Something went wrong, please try again' }, { status: 500 });

  const all = zones || [];
  const available = all.filter(z => !z.is_negotiable);
  return NextResponse.json({
    business: {
      id: biz.id,
      name: biz.name,
      currency: biz.currency,
      countryCode: biz.country_code,
      orderUrl: shopOrderUrl({ id: biz.id, bot_code: biz.bot_code }),
    },
    zones: available.map(z => ({
      id: z.id, name: z.name, price: z.price, estimatedTime: z.estimated_time, isPickup: z.is_pickup,
    })),
    hasNegotiable: available.length < all.length,
    allNegotiable: all.length > 0 && available.length === 0,
  });
}
