import { NextResponse, type NextRequest } from 'next/server';
import { authenticateRequest } from '@/lib/api-auth';
import { rateLimitResponseAsync } from '@/lib/rate-limit';
import { missingForms } from '@/lib/channels/own-number-forms';
import { nativeFormsEnabled } from '@/lib/whatsapp-forms/release-gate';

export const dynamic = 'force-dynamic';
const NO_STORE = { 'Cache-Control': 'no-store' };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * GET /api/whatsapp/forms-missing?businessId=… (#1336 S14)
 *
 * For the owner's banner: whether any WhatsApp form is still not set up again after a Reconnect moved the shop's
 * own number to a new Meta account (the S10a rule, worked out now). Only `{ missing }`: no ids, names or counts.
 */
export async function GET(request: NextRequest) {
  if (!UUID.test(request.nextUrl.searchParams.get('businessId') ?? '')) {
    return NextResponse.json({ error: 'Invalid request' }, { status: 400, headers: NO_STORE });
  }
  // An unknown shop and someone else's shop get the same 403.
  const auth = await authenticateRequest(request, { requireBusinessOwnership: true, businessIdKey: 'businessId' });
  if (auth instanceof NextResponse) { auth.headers.set('Cache-Control', 'no-store'); return auth; }
  const limited = await rateLimitResponseAsync(`forms-missing:${auth.user.id}`, 60, 60_000);
  if (limited) { limited.headers.set('Cache-Control', 'no-store'); return limited; }
  // While native forms are switched off there is nothing for the banner to report.
  if (!nativeFormsEnabled()) return NextResponse.json({ missing: false }, { headers: NO_STORE });
  try {
    // Every read is filtered by the business id the ownership check returned, never the raw query (B9-1).
    const { forms } = await missingForms(auth.service, auth.businessId!);
    return NextResponse.json({ missing: forms.length > 0 }, { headers: NO_STORE });
  } catch {
    return NextResponse.json({ error: 'Unavailable' }, { status: 503, headers: NO_STORE });
  }
}
