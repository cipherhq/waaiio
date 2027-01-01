import { NextResponse, type NextRequest } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { lookupBusinessWhiteLabel } from '@/lib/whitelabel-lookup';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * GET /api/public/branding?businessId=<uuid> | ?propertyId=<uuid>
 *
 * Tells a public page running in the browser (check-in pages) whether the shop is white-label,
 * so it can hide "Powered by Waaiio" (Owner 2027-01-01). Returns only `{ whiteLabel }`: the same
 * fact the page's own footer already shows. An unknown or invalid id answers false, which keeps
 * today's footer.
 */
export async function GET(request: NextRequest) {
  const limited = await rateLimitResponseAsync(getRateLimitKey(request, 'public-branding'), 60, 60_000);
  if (limited) return limited;

  const businessId = request.nextUrl.searchParams.get('businessId');
  const propertyId = request.nextUrl.searchParams.get('propertyId');
  const by = businessId && UUID_RE.test(businessId)
    ? { businessId }
    : propertyId && UUID_RE.test(propertyId) ? { propertyId } : null;

  const whiteLabel = by ? await lookupBusinessWhiteLabel(createServiceClient(), by) : false;
  return NextResponse.json({ whiteLabel }, { headers: { 'Cache-Control': 'no-store' } });
}
