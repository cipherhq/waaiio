/**
 * Rider dispatch step 1, slice B: the shop's delivery settings (F7, F77, F79). Owner only.
 * svc_delivery_settings_set re-checks ownership and refuses switching dispatch on without the plan (F6, S18).
 */
import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest } from '@/lib/api-auth';
import { riderDispatchOn } from '@/lib/rider-dispatch/server';

type Row = Record<string, unknown>;

function minutes(v: unknown): number | null | undefined {
  if (v === null || v === '' || v === undefined) return null;
  const n = Number(v);
  return Number.isInteger(n) ? n : undefined;
}

export async function PUT(request: NextRequest) {
  let body: Row;
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid request' }, { status: 400 }); }
  const auth = await authenticateRequest(request, { requireBusinessOwnership: true, body });
  if (auth instanceof NextResponse) return auth;
  const { service, businessId, user } = auth;

  if (!(await riderDispatchOn(service))) return NextResponse.json({ ok: false, reason: 'unavailable' }, { status: 403 });

  const prep = minutes(body.prepMinutes);
  const lead = minutes(body.leadMinutes ?? 10);
  if (prep === undefined) return NextResponse.json({ ok: false, reason: 'invalid_prep' }, { status: 400 });
  if (lead === undefined || lead === null) return NextResponse.json({ ok: false, reason: 'invalid_lead' }, { status: 400 });

  // Offer mode is not a shop choice in step 1 (Q3 = all at once); an existing value is kept.
  const { data: current } = await service.from('delivery_settings').select('offer_mode')
    .eq('business_id', businessId as string).maybeSingle();

  const { data, error } = await service.rpc('svc_delivery_settings_set', {
    p_business_id: businessId, p_actor_user_id: user.id, p_dispatch_enabled: body.dispatchEnabled === true,
    p_prep_minutes: prep, p_lead_minutes: lead, p_offer_mode: (current as Row | null)?.offer_mode ?? 'all',
  });
  if (error || !data) return NextResponse.json({ ok: false, reason: 'error' }, { status: 500 });
  const r = data as Row;
  if (!r.ok) return NextResponse.json({ ok: false, reason: r.reason }, { status: r.reason === 'plan' ? 403 : 400 });
  return NextResponse.json({ ok: true });
}
