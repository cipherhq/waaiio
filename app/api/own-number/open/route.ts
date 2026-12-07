import { NextResponse, type NextRequest } from 'next/server';
import { ownNumberOpenToEveryone } from '@/lib/channels/own-number-open';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';

export const dynamic = 'force-dynamic';

/** Public: one yes or no, for words only. The admin panel reads it from another address, so any may read it. */
const HEADERS = { 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' };

export async function GET(request: NextRequest) {
  const limited = await rateLimitResponseAsync(getRateLimitKey(request, 'own-number-open'), 120, 60_000);
  if (limited) return limited;
  return NextResponse.json({ open: await ownNumberOpenToEveryone() }, { headers: HEADERS });
}
