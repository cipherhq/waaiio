import { NextResponse, type NextRequest } from 'next/server';
import { authenticateRequest } from '@/lib/api-auth';
import { resolveBusinessRole } from '@/lib/capabilities/resolve-role';
import { usesOwnNumber } from '@/lib/channels/own-number-shop';

/** For the shop's owner and active team: does this shop send from its own number? One yes or no, for words. */
export async function GET(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (auth instanceof NextResponse) return auth;
  const businessId = request.nextUrl.searchParams.get('business_id');
  if (!businessId) return NextResponse.json({ error: 'Missing business_id' }, { status: 400 });
  const role = await resolveBusinessRole(auth.service, businessId, auth.user.id);
  if (!role.ok) return NextResponse.json({ error: 'Business not found' }, { status: 404 });
  return NextResponse.json({ in_use: await usesOwnNumber(auth.service, businessId) }, { headers: { 'Cache-Control': 'no-store' } });
}
