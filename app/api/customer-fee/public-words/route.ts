import { NextResponse, type NextRequest } from 'next/server';
import { customerFeePublicFrom } from '@/lib/payments/customerFeePublic';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';

export const dynamic = 'force-dynamic';

/**
 * Public: the date the payment fee words went live on the public pages, or null while they are off
 * (fee pass-on F40). For words only, read by client pages (pricing, dashboard help).
 */
const HEADERS = { 'Cache-Control': 'no-store' };

export async function GET(request: NextRequest) {
  const limited = await rateLimitResponseAsync(getRateLimitKey(request, 'customer-fee-public-words'), 120, 60_000);
  if (limited) return limited;
  return NextResponse.json({ from: customerFeePublicFrom() }, { headers: HEADERS });
}
