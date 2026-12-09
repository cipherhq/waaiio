/**
 * Rider dispatch step 1, slice B (F98): where a signed-in user lands. A team member who owns no shop but may
 * hand over orders for one goes to /handover instead of /dashboard (which sends non-owners to /get-started).
 * Server-side because the grant table is deny-all for browsers. Anything unclear answers /dashboard (today's path).
 */
import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest } from '@/lib/api-auth';
import { riderDispatchOn } from '@/lib/rider-dispatch/server';

export async function GET(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (auth instanceof NextResponse) return auth;
  const { service, user } = auth;
  try {
    if (!(await riderDispatchOn(service))) return NextResponse.json({ path: '/dashboard' });
    const { count, error } = await service.from('businesses').select('id', { count: 'exact', head: true }).eq('owner_id', user.id);
    if (error || (count ?? 0) > 0) return NextResponse.json({ path: '/dashboard' });
    const { data: shops, error: shopErr } = await service.rpc('svc_handover_shops', { p_actor_user_id: user.id });
    if (shopErr) return NextResponse.json({ path: '/dashboard' });
    return NextResponse.json({ path: (shops || []).length > 0 ? '/handover' : '/dashboard' });
  } catch {
    return NextResponse.json({ path: '/dashboard' });
  }
}
