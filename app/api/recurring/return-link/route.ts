import { NextResponse, type NextRequest } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { RETURN_LINK_COLUMNS, shopReturnLink } from '@/lib/merchants/return-link';

export const dynamic = 'force-dynamic';

/** `businesses.slug` is at most 200 characters (001). */
const SLUG_MAX = 200;

/**
 * Public: the "Return to WhatsApp" link for the repeat-payment page (Owner Q1 B, interpretation I4).
 * Answers only `{ link }`: the shop's waaiio.com/m/CODE link, or null when the shop does not take repeat
 * payments, is not active, has messaging paused or has no usable code. Never an id, a number or a reason.
 */
export async function GET(request: NextRequest) {
  const limited = await rateLimitResponseAsync(getRateLimitKey(request, 'recurring-return-link'), 30, 60_000);
  if (limited) return limited;
  const headers = { 'Cache-Control': 'no-store' };
  const slug = request.nextUrl.searchParams.get('slug') ?? '';
  if (!slug || slug.length > SLUG_MAX) return NextResponse.json({ link: null }, { headers });
  try {
    const { data, error } = await createServiceClient().from('businesses')
      .select(`recurring_enabled, ${RETURN_LINK_COLUMNS}`).eq('slug', slug).maybeSingle();
    const link = !error && data?.recurring_enabled === true ? shopReturnLink(data) : null;
    return NextResponse.json({ link }, { headers });
  } catch {
    return NextResponse.json({ link: null }, { headers });
  }
}
