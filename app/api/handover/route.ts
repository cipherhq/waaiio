/**
 * Rider dispatch step 1, slice B: hand an order to its rider by the rider's pickup code (F90–F91, F98, S27, S28).
 *
 * Any signed-in user may call it; who is allowed is decided by M599 (owner, or an active member with a live grant
 * whose verified email matches the member row), inside dispatch_hand_over under the order lock. GET lists only
 * the F98 fields (ref, rider name, items, ready time); no customer data, codes or prices. The typed code is never
 * logged or echoed.
 *
 * Waaiio Delivery pool jobs (M617) are handed over here too, by the same pickup code. A pool rider is no shop's staff,
 * so the job has no riderStaffId (sent as null; a shop job still needs its UUID, and M599 refuses a mismatch). Pool jobs
 * that exist finish whatever the shop-rider switch says: while it is off only pool jobs are listed and accepted.
 */
import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest } from '@/lib/api-auth';
import { checkRateLimitAsync } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';
import type { SupabaseClient } from '@supabase/supabase-js';
import { riderDispatchOn } from '@/lib/rider-dispatch/server';
import { maskEmail } from '@/lib/redact';
import { drainDispatchOutbox } from '@/lib/rider-dispatch/outbox';
import { drainPoolOutbox } from '@/lib/waaiio-delivery/jobs/sender';

type Row = Record<string, unknown>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The shop must be active (S27). No plan check: a downgrade stops new dispatch, but jobs already accepted must
 * still be handed over and finish (F6), and dispatch_hand_over itself has no plan check.
 */
async function shopActive(service: SupabaseClient, businessId: string): Promise<boolean> {
  const { data } = await service.from('businesses').select('status').eq('id', businessId).maybeSingle();
  return (data as Row | null)?.status === 'active';
}

/** True when a pool job of one of these shops waits for its pickup (the page opens for it with the shop-rider switch off). */
async function poolPickupWaiting(service: SupabaseClient, businessIds: unknown[]): Promise<boolean> {
  if (businessIds.length === 0) return false;
  const { data } = await service.from('delivery_jobs').select('id').eq('source', 'pool_order').eq('status', 'accepted')
    .in('business_id', businessIds as string[]).limit(1);
  return (data || []).length > 0;
}

/** True when the job is this shop's Waaiio Delivery pool job. */
async function isPoolJob(service: SupabaseClient, jobId: string, businessId: string): Promise<boolean> {
  const { data } = await service.from('delivery_jobs').select('id').eq('id', jobId).eq('business_id', businessId)
    .eq('source', 'pool_order').maybeSingle();
  return !!data;
}

/**
 * Shops where this user is an active team member but cannot hand over (S-W79, S-W79b). With a live grant the
 * right is not active because the signed-in email is not the invited one (or not confirmed): S-W79b, with the
 * masked invited email. Without a grant: S-W79. Only active shops; only the shop name and a masked email return.
 */
async function memberBlocks(service: SupabaseClient, userId: string, allowedIds: Set<unknown>) {
  const none = { wrongEmail: [] as { shop: string; email: string }[], noRight: [] as { shop: string }[] };
  const { data: rows } = await service.from('business_members').select('id, business_id, email')
    .eq('user_id', userId).eq('status', 'active');
  const members = ((rows || []) as Row[]).filter(r => !allowedIds.has(r.business_id));
  if (members.length === 0) return none;
  const { data: grants } = await service.from('order_handover_grants').select('member_id')
    .in('member_id', members.map(r => r.id as string)).is('revoked_at', null);
  const granted = new Set(((grants || []) as Row[]).map(g => g.member_id));
  const { data: shops } = await service.from('businesses').select('id, name, status')
    .in('id', members.map(r => r.business_id as string));
  const byId = new Map(((shops || []) as Row[]).filter(s => s.status === 'active').map(s => [s.id, s.name as string]));
  const live = members.filter(r => byId.has(r.business_id));
  return {
    wrongEmail: live.filter(r => granted.has(r.id))
      .map(r => ({ shop: byId.get(r.business_id) as string, email: maskEmail(r.email as string) })),
    noRight: live.filter(r => !granted.has(r.id)).map(r => ({ shop: byId.get(r.business_id) as string })),
  };
}

export async function GET(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (auth instanceof NextResponse) return auth;
  const { service, user } = auth;
  const dispatchOn = await riderDispatchOn(service);

  const { data: shops, error } = await service.rpc('svc_handover_shops', { p_actor_user_id: user.id });
  if (error) return NextResponse.json({ error: 'Could not load' }, { status: 500 });
  const list = ((shops || []) as Row[]).map(s => ({ id: s.business_id, name: s.business_name, role: s.role }));
  // Switch off: closed, unless one of this user's shops has a Waaiio Delivery pickup waiting (those jobs finish).
  if (!dispatchOn && !(await poolPickupWaiting(service, list.map(s => s.id)))) return NextResponse.json({ enabled: false, shops: [] });

  const businessId = request.nextUrl.searchParams.get('businessId');
  if (!businessId) {
    const { wrongEmail, noRight } = await memberBlocks(service, user.id, new Set(list.map(s => s.id)));
    return NextResponse.json({
      enabled: true, shops: list, ...(wrongEmail.length ? { wrongEmail } : {}), ...(noRight.length ? { noRight } : {}),
    });
  }
  if (!UUID.test(businessId) || !list.some(s => s.id === businessId)) {
    return NextResponse.json({ enabled: true, shops: list, allowed: false, jobs: [] });
  }
  if (!(await shopActive(service, businessId))) return NextResponse.json({ enabled: true, shops: list, allowed: false, jobs: [] });

  const { data: jobs, error: jobsErr } = await service.rpc('svc_handover_jobs', { p_business_id: businessId, p_actor_user_id: user.id });
  if (jobsErr) return NextResponse.json({ error: 'Could not load' }, { status: 500 });
  let listed = (jobs || []) as Row[];
  if (!dispatchOn && listed.length) {
    // Switch off: only the pool jobs (they finish); the shop's own jobs stay closed as before.
    const { data: pool } = await service.from('delivery_jobs').select('id').eq('source', 'pool_order')
      .in('id', listed.map(j => j.job_id as string));
    const poolIds = new Set(((pool || []) as Row[]).map(p => p.id));
    listed = listed.filter(j => poolIds.has(j.job_id));
  }
  return NextResponse.json({
    enabled: true,
    shops: list,
    allowed: true,
    jobs: listed.map(j => ({
      jobId: j.job_id, ref: j.reference_code, riderStaffId: j.rider_staff_id, riderName: j.rider_name,
      itemCount: Number(j.item_count ?? 0), readyAt: j.ready_at, version: j.version,
      pickupLocked: j.pickup_locked, triesLeft: j.tries_left,
    })),
  });
}

export async function POST(request: NextRequest) {
  let body: Row;
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid request' }, { status: 400 }); }
  const auth = await authenticateRequest(request);
  if (auth instanceof NextResponse) return auth;
  const { service, user } = auth;

  const businessId = String(body.businessId ?? '');
  const jobId = String(body.jobId ?? '');
  // A pool job has no shop staff rider: null (or absent). Anything else must be a UUID.
  const riderStaffId = body.riderStaffId === null || body.riderStaffId === undefined || body.riderStaffId === ''
    ? null : String(body.riderStaffId);
  const version = Number(body.version);
  const code = typeof body.code === 'string' ? body.code : '';
  if (!UUID.test(businessId) || !UUID.test(jobId) || (riderStaffId !== null && !UUID.test(riderStaffId)) || !Number.isInteger(version)) {
    return NextResponse.json({ ok: false, reason: 'invalid' }, { status: 400 });
  }
  if (!/^[0-9]{4}$/.test(code)) return NextResponse.json({ ok: false, reason: 'invalid_code' }, { status: 400 });

  // Per user and per job (S28). The five-try lock in the database is the real limit on guessing.
  const [perUser, perJob] = await Promise.all([
    checkRateLimitAsync(`handover:user:${user.id}`, 30, 60_000),
    checkRateLimitAsync(`handover:job:${jobId}`, 10, 60_000),
  ]);
  if (!perUser.allowed || !perJob.allowed) return NextResponse.json({ ok: false, reason: 'rate_limited' }, { status: 429 });

  const dispatchOn = await riderDispatchOn(service);
  const pool = await isPoolJob(service, jobId, businessId);
  if (!dispatchOn && !pool) return NextResponse.json({ ok: false, reason: 'unavailable' }, { status: 403 });
  // Permission first, so a signed-in outsider learns nothing about another shop's plan or jobs.
  const { data: shops, error: shopsErr } = await service.rpc('svc_handover_shops', { p_actor_user_id: user.id });
  if (shopsErr) return NextResponse.json({ ok: false, reason: 'error' }, { status: 500 });
  if (!((shops || []) as Row[]).some(s => s.business_id === businessId)) {
    // A team member of this shop without the right (or with the wrong sign-in email): let dispatch_hand_over
    // refuse it, so the attempt is written to the audit as handover_denied (S28/F99). Anyone else is refused
    // here and learns nothing about the shop.
    const { data: member, error: memberErr } = await service.from('business_members').select('id')
      .eq('business_id', businessId).eq('user_id', user.id).limit(1).maybeSingle();
    if (memberErr) return NextResponse.json({ ok: false, reason: 'error' }, { status: 500 });
    if (!member) return NextResponse.json({ ok: false, reason: 'not_allowed' }, { status: 403 });
  }
  if (!(await shopActive(service, businessId))) return NextResponse.json({ ok: false, reason: 'not_allowed' }, { status: 403 });

  const { data, error } = await service.rpc('svc_dispatch_hand_over', {
    p_job_id: jobId, p_business_id: businessId, p_actor_user_id: user.id,
    p_shown_rider_staff_id: riderStaffId, p_version: version, p_code: code,
  });
  if (error || !data) {
    logger.error('[HANDOVER] call failed', { businessId, jobId });
    return NextResponse.json({ ok: false, reason: 'error' }, { status: 500 });
  }
  const r = data as Row;
  // Slice C: "Picked up" to the rider and "on the way" to the customer go out now (the timer is the backstop). A pool
  // job's messages go through the pool sender (step 1's never claims them).
  if (r.ok) {
    if (pool) await drainPoolOutbox(service, { limit: 20, budgetMs: 8_000 });
    else await drainDispatchOutbox(service, { limit: 20, budgetMs: 8_000 });
  }
  const status = r.ok ? 200 : r.reason === 'not_allowed' ? 403 : r.reason === 'not_found' ? 404 : 409;
  return NextResponse.json(r, { status });
}
