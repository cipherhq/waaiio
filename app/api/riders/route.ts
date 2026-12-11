/**
 * Rider dispatch step 1, slice B: the shop's own delivery riders (F1–F5, F59, F63–F64, S2, S25).
 *
 * Owner only. Every write goes through an M599 svc_ wrapper, which re-checks ownership, the plan and the invite
 * limits under its own locks; this route adds the session check, the platform switch, the plan check (S18) and
 * the number check. Nothing here reads another shop's link: every read is scoped by this business_id, and the
 * rider's other shops, names and jobs are never joined (F64, S25).
 */
import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest } from '@/lib/api-auth';
import { logger } from '@/lib/logger';
import {
  hashInviteCode, hashRiderPhone, newInviteCode, normaliseRiderPhone, riderDispatchOn, canonicalRiderPhone, shopBotCode, riderInviteLink, riderPlanOk,
} from '@/lib/rider-dispatch/server';

type Row = Record<string, unknown>;
const LIVE_JOB = ['accepted', 'picked_up', 'awaiting_code'];

export async function GET(request: NextRequest) {
  const auth = await authenticateRequest(request, { requireBusinessOwnership: true });
  if (auth instanceof NextResponse) return auth;
  const { service, businessId } = auth;
  const id = businessId as string;

  const enabled = await riderDispatchOn(service);
  if (!enabled) return NextResponse.json({ enabled: false });
  const planOk = await riderPlanOk(service, id);

  const [links, shifts, jobs, invites, settings] = await Promise.all([
    service.from('business_staff')
      .select('id, name, rider_phone, rider_status, rider_status_at, created_at')
      .eq('business_id', id).eq('is_rider', true).neq('rider_status', 'removed').order('created_at'),
    service.from('rider_shifts').select('staff_id, started_at').eq('business_id', id).is('ended_at', null),
    service.from('delivery_jobs').select('rider_staff_id, order_id, status').eq('business_id', id).in('status', LIVE_JOB).order('accepted_at'),
    service.from('rider_invites').select('staff_id, created_at, expires_at, used_at, delivery_failed_at')
      .eq('business_id', id).order('created_at', { ascending: false }),
    service.from('delivery_settings').select('dispatch_enabled, prep_minutes, lead_minutes').eq('business_id', id).maybeSingle(),
  ]);
  const failed = [links, shifts, jobs, invites, settings].find(r => r.error);
  if (failed) {
    logger.error('[RIDERS] list read failed', { businessId: id });
    return NextResponse.json({ error: 'Could not load riders' }, { status: 500 });
  }

  const jobRows = (jobs.data || []) as Row[];
  const orderIds = jobRows.map(j => j.order_id as string);
  const refs = new Map<string, string>();
  if (orderIds.length > 0) {
    const { data: orders, error } = await service.from('orders').select('id, reference_code')
      .eq('business_id', id).in('id', orderIds);
    if (error) return NextResponse.json({ error: 'Could not load riders' }, { status: 500 });
    for (const o of (orders || []) as Row[]) refs.set(o.id as string, o.reference_code as string);
  }
  const shiftBy = new Map(((shifts.data || []) as Row[]).map(s => [s.staff_id as string, s.started_at as string]));
  // F26: every live job of this shop's rider for this shop (never another shop's: every read is scoped by id).
  const jobBy = new Map<string, string[]>();
  for (const j of jobRows) {
    const ref = refs.get(j.order_id as string);
    if (!ref) continue;
    const staff = j.rider_staff_id as string;
    jobBy.set(staff, [...(jobBy.get(staff) ?? []), ref]);
  }
  const inviteBy = new Map<string, Row>();
  for (const i of (invites.data || []) as Row[]) if (!inviteBy.has(i.staff_id as string)) inviteBy.set(i.staff_id as string, i);

  const now = Date.now();
  const riders = ((links.data || []) as Row[]).map(l => {
    const staffId = l.id as string;
    const invite = inviteBy.get(staffId);
    const status = l.rider_status as string;
    return {
      id: staffId,
      name: l.name,
      phone: `+${l.rider_phone}`,
      status,
      since: l.rider_status_at ?? l.created_at,
      invitedAt: invite?.created_at ?? null,
      inviteExpired: status === 'invited' && (!invite || new Date(invite.expires_at as string).getTime() <= now),
      inviteFailed: status === 'invited' && !!invite?.delivery_failed_at,
      onDutySince: status === 'active' ? shiftBy.get(staffId) ?? null : null,
      jobRef: jobBy.get(staffId)?.[0] ?? null,
      jobRefs: jobBy.get(staffId) ?? [],
    };
  });

  return NextResponse.json({
    enabled: true,
    planOk,
    settings: settings.data ?? { dispatch_enabled: false, prep_minutes: null, lead_minutes: 10 },
    riders,
  });
}

export async function POST(request: NextRequest) {
  let body: Row;
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid request' }, { status: 400 }); }
  const auth = await authenticateRequest(request, { requireBusinessOwnership: true, body });
  if (auth instanceof NextResponse) return auth;
  const { service, businessId, user } = auth;
  const id = businessId as string;

  if (!(await riderDispatchOn(service))) return NextResponse.json({ ok: false, reason: 'unavailable' }, { status: 403 });
  if (!(await riderPlanOk(service, id))) return NextResponse.json({ ok: false, reason: 'plan' }, { status: 403 });

  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (name.length < 1 || name.length > 60) return NextResponse.json({ ok: false, reason: 'invalid_name' }, { status: 400 });
  const typed = normaliseRiderPhone(body.phone);
  const phone = typed ? canonicalRiderPhone(typed) : null;
  if (!phone) return NextResponse.json({ ok: false, reason: 'invalid_phone' }, { status: 400 });

  const code = newInviteCode();
  const { data, error } = await service.rpc('svc_rider_link_create', {
    p_business_id: id, p_actor_user_id: user.id, p_name: name, p_phone: phone, p_via: 'dashboard',
    p_code_hash: hashInviteCode(code), p_phone_hash: hashRiderPhone(phone),
  });
  if (error || !data) {
    logger.error('[RIDERS] add failed', { businessId: id });
    return NextResponse.json({ ok: false, reason: 'error' }, { status: 500 });
  }
  const r = data as Row;
  if (!r.ok) return NextResponse.json({ ok: false, reason: r.reason }, { status: 409 });
  // The plain code leaves the server only inside the shop's own invite link (S-W3/S-W44).
  return NextResponse.json({ ok: true, staffId: r.staff_id, inviteLink: riderInviteLink(id, code, await shopBotCode(service, id)) });
}

const ACTIONS = new Set(['pause', 'resume', 'remove', 'reinvite', 'link']);

export async function PATCH(request: NextRequest) {
  let body: Row;
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid request' }, { status: 400 }); }
  const auth = await authenticateRequest(request, { requireBusinessOwnership: true, body });
  if (auth instanceof NextResponse) return auth;
  const { service, businessId, user } = auth;
  const id = businessId as string;
  const action = String(body.action ?? '');
  const staffId = typeof body.staffId === 'string' ? body.staffId : '';
  if (!ACTIONS.has(action) || !staffId) return NextResponse.json({ ok: false, reason: 'invalid' }, { status: 400 });

  if (!(await riderDispatchOn(service))) return NextResponse.json({ ok: false, reason: 'unavailable' }, { status: 403 });

  // The link's number, read for this shop only: it feeds the consent hash, never the response.
  const { data: link, error: linkErr } = await service.from('business_staff').select('id, name, rider_phone')
    .eq('id', staffId).eq('business_id', id).eq('is_rider', true).maybeSingle();
  if (linkErr) return NextResponse.json({ ok: false, reason: 'error' }, { status: 500 });
  if (!link) return NextResponse.json({ ok: false, reason: 'not_found' }, { status: 404 });
  const phoneHash = hashRiderPhone((link as Row).rider_phone as string);

  if (action === 'pause' || action === 'resume' || action === 'remove') {
    const { data, error } = await service.rpc('svc_rider_link_set', {
      p_business_id: id, p_actor_user_id: user.id, p_staff_id: staffId, p_action: action, p_phone_hash: phoneHash,
    });
    if (error || !data) return NextResponse.json({ ok: false, reason: 'error' }, { status: 500 });
    const r = data as Row;
    return NextResponse.json(r.ok ? { ok: true, status: r.status } : { ok: false, reason: r.reason }, { status: r.ok ? 200 : 409 });
  }

  // Re-invite sends a new template (plan needed, F6); a link is free, so it works for Declined/Left too (S-W4f).
  if (action === 'reinvite' && !(await riderPlanOk(service, id))) {
    return NextResponse.json({ ok: false, reason: 'plan' }, { status: 403 });
  }
  const code = newInviteCode();
  const { data, error } = action === 'reinvite'
    ? await service.rpc('svc_rider_reinvite', {
      p_business_id: id, p_actor_user_id: user.id, p_staff_id: staffId, p_code_hash: hashInviteCode(code), p_phone_hash: phoneHash,
    })
    : await service.rpc('svc_rider_link_code', {
      p_business_id: id, p_actor_user_id: user.id, p_staff_id: staffId, p_code_hash: hashInviteCode(code),
    });
  if (error || !data) return NextResponse.json({ ok: false, reason: 'error' }, { status: 500 });
  const r = data as Row;
  if (!r.ok) return NextResponse.json({ ok: false, reason: r.reason }, { status: 409 });
  return NextResponse.json({
    ok: true,
    inviteLink: riderInviteLink(id, code, await shopBotCode(service, id)),
    ...(action === 'reinvite' ? { reinvitesLeft: r.reinvites_left } : {}),
  });
}
