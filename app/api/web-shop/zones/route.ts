import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';

/**
 * GET /api/web-shop/zones?businessId=...&slug=...
 *
 * Get delivery zones for a business, filtered for web (WS-D1).
 * Excludes negotiable zones — those show "Ask on WhatsApp" on the UI.
 *
 * When businessId is __DISCOVER__ and slug is given, resolves the business
 * by slug and returns both business metadata and zones (checkout page uses this).
 */
export async function GET(request: NextRequest) {
  const ipLimit = await rateLimitResponseAsync(getRateLimitKey(request, 'web-zones'), 30, 60_000);
  if (ipLimit) return ipLimit;

  let businessId = request.nextUrl.searchParams.get('businessId');
  const slug = request.nextUrl.searchParams.get('slug');

  const supabase = createServiceClient();

  let businessMeta: { id: string; currency: string; countryCode: string; phone: string | null } | null = null;

  if (businessId === '__DISCOVER__' && slug) {
    const { data: biz } = await supabase
      .from('businesses')
      .select('id, country_code, phone')
      .eq('slug', slug)
      .eq('status', 'active')
      .maybeSingle();
    if (!biz) {
      return NextResponse.json({ error: 'Business not found' }, { status: 404 });
    }
    businessId = biz.id;

    const { data: country } = await supabase
      .from('countries')
      .select('currency_code')
      .eq('code', biz.country_code)
      .eq('is_active', true)
      .maybeSingle();

    businessMeta = {
      id: biz.id,
      currency: country?.currency_code || 'NGN',
      countryCode: biz.country_code || 'NG',
      phone: biz.phone,
    };
  }

  if (!businessId) {
    return NextResponse.json({ error: 'Business ID required' }, { status: 400 });
  }

  const { data: zones } = await supabase
    .from('delivery_zones')
    .select('id, name, price, estimated_time, is_pickup, is_negotiable')
    .eq('business_id', businessId)
    .order('name');

  if (!zones) {
    return NextResponse.json({ ...(businessMeta ? { business: businessMeta } : {}), zones: [], allNegotiable: false });
  }

  const available = zones.filter(z => !z.is_negotiable);
  const allNegotiable = zones.length > 0 && available.length === 0;

  return NextResponse.json({
    ...(businessMeta ? { business: businessMeta } : {}),
    zones: available.map(z => ({
      id: z.id,
      name: z.name,
      price: z.price,
      estimatedTime: z.estimated_time,
      isPickup: z.is_pickup,
    })),
    allNegotiable,
  });
}
