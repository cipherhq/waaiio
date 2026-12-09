/**
 * Rider dispatch step 1, slice B: "Can hand over orders to riders" on the Team page (F97, S28, S-W78).
 *
 * Owner only (not admins or managers). The grant table is deny-all for browsers, so the Team page reads and
 * writes it here. svc_handover_grant_set re-checks ownership, that the member belongs to this shop and is active,
 * and writes the audit row (F99).
 */
import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest } from '@/lib/api-auth';
import { riderDispatchOn } from '@/lib/rider-dispatch/server';

type Row = Record<string, unknown>;

export async function GET(request: NextRequest) {
  const auth = await authenticateRequest(request, { requireBusinessOwnership: true });
  if (auth instanceof NextResponse) return auth;
  const { service, businessId } = auth;
  if (!(await riderDispatchOn(service))) return NextResponse.json({ enabled: false, grants: [] });

  const { data: grants, error } = await service.from('order_handover_grants').select('member_id')
    .eq('business_id', businessId as string).is('revoked_at', null);
  if (error) return NextResponse.json({ error: 'Could not load' }, { status: 500 });
  const ids = ((grants || []) as Row[]).map(g => g.member_id as string);
  // "Not active yet" (Team note): the member has never signed in to accept, so no account carries that email.
  let notJoined: string[] = [];
  if (ids.length > 0) {
    const { data: members, error: mErr } = await service.from('business_members').select('id, user_id')
      .eq('business_id', businessId as string).in('id', ids);
    if (mErr) return NextResponse.json({ error: 'Could not load' }, { status: 500 });
    notJoined = ((members || []) as Row[]).filter(m => !m.user_id).map(m => m.id as string);
  }
  return NextResponse.json({ enabled: true, grants: ids, notJoined });
}

export async function POST(request: NextRequest) {
  let body: Row;
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid request' }, { status: 400 }); }
  const auth = await authenticateRequest(request, { requireBusinessOwnership: true, body });
  if (auth instanceof NextResponse) return auth;
  const { service, businessId, user } = auth;
  const memberId = typeof body.memberId === 'string' ? body.memberId : '';
  if (!memberId || typeof body.on !== 'boolean') return NextResponse.json({ ok: false, reason: 'invalid' }, { status: 400 });
  // Turning a grant off always works; turning one on needs the feature to be live.
  if (body.on && !(await riderDispatchOn(service))) return NextResponse.json({ ok: false, reason: 'unavailable' }, { status: 403 });

  const { data, error } = await service.rpc('svc_handover_grant_set', {
    p_business_id: businessId, p_actor_user_id: user.id, p_member_id: memberId, p_on: body.on,
  });
  if (error || !data) return NextResponse.json({ ok: false, reason: 'error' }, { status: 500 });
  const r = data as Row;
  return NextResponse.json(r, { status: r.ok ? 200 : r.reason === 'not_found' ? 404 : 409 });
}
