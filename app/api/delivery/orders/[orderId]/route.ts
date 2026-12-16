/**
 * Rider dispatch step 1, slice B: the order panel's delivery part (F31, F43, F81, F90–F93, F99, S-W6).
 *
 * Owner only. GET returns this order's latest job, its hand-over events and, once picked up, the customer's
 * delivery code (F43: always shown to the shop; never for a Waaiio Delivery pool job). The pickup code is never read here (S27). POST runs one shop
 * action through svc_dispatch_shop_action, which locks the order, then the job, and re-checks everything.
 */
import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest } from '@/lib/api-auth';
import { ChannelResolver } from '@/lib/channels/channel-resolver';
import { logger } from '@/lib/logger';
import { riderDispatchOn, riderPlanOk } from '@/lib/rider-dispatch/server';
import { drainDispatchOutbox } from '@/lib/rider-dispatch/outbox';

type Row = Record<string, unknown>;
interface Ctx { params: Promise<{ orderId: string }> }

const JOB_COLS = 'id, status, rider_staff_id, rider_name, ready_at, release_at, released_at, accepted_at, arrived_at, '
  + 'picked_up_at, delivered_at, wait_minutes, needs_attention, running_late, extensions, version, closed_at, close_reason, created_at, source';

/** Give refusals that say something about the rider (F25): sent to the browser as 'give_refused'. */
const GIVE_REFUSALS = new Set(['rider_busy', 'rider_unavailable', 'no_channel', 'not_eligible']);

export async function GET(request: NextRequest, ctx: Ctx) {
  const auth = await authenticateRequest(request, { requireBusinessOwnership: true });
  if (auth instanceof NextResponse) return auth;
  const { service, businessId } = auth;
  const id = businessId as string;
  const { orderId } = await ctx.params;

  if (!(await riderDispatchOn(service))) return NextResponse.json({ enabled: false });

  const { data: order, error: orderErr } = await service.from('orders').select('id, status, reference_code')
    .eq('id', orderId).eq('business_id', id).maybeSingle();
  if (orderErr) return NextResponse.json({ error: 'Could not load delivery' }, { status: 500 });
  if (!order) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  const { data: jobs, error: jobErr } = await service.from('delivery_jobs').select(JOB_COLS)
    .eq('order_id', orderId).eq('business_id', id).order('created_at', { ascending: false }).limit(1);
  if (jobErr) return NextResponse.json({ error: 'Could not load delivery' }, { status: 500 });
  const job = ((jobs || []) as unknown as Row[])[0] ?? null;

  const { data: riders, error: riderErr } = await service.from('business_staff').select('id, name')
    .eq('business_id', id).eq('is_rider', true).eq('rider_status', 'active').eq('is_active', true).order('name');
  if (riderErr) return NextResponse.json({ error: 'Could not load delivery' }, { status: 500 });

  if (!job) return NextResponse.json({ enabled: true, orderStatus: (order as Row).status, referenceCode: (order as Row).reference_code ?? null, job: null, events: [], riders: riders || [] });

  const [events, secrets] = await Promise.all([
    service.from('delivery_job_events').select('kind, actor_role, actor_label, created_at')
      .eq('business_id', id).eq('job_id', job.id as string).order('created_at'),
    // Only the attempt count, the lock and (after pickup) the customer's code. Never pickup_code.
    service.from('delivery_job_secrets').select('pickup_attempts, pickup_locked_at, delivery_code')
      .eq('job_id', job.id as string).maybeSingle(),
  ]);
  if (events.error || secrets.error) return NextResponse.json({ error: 'Could not load delivery' }, { status: 500 });
  const s = (secrets.data ?? {}) as Row;
  const pickedUp = job.status === 'picked_up' || job.status === 'awaiting_code';

  return NextResponse.json({
    enabled: true,
    orderStatus: (order as Row).status,
    referenceCode: (order as Row).reference_code ?? null,
    job: {
      ...job,
      pickupLocked: !!s.pickup_locked_at,
      pickupTriesLeft: Math.max(0, 5 - Number(s.pickup_attempts ?? 0)),
      // A Waaiio Delivery (pool) job's proof of delivery stays with the customer: never shown here (M617).
      deliveryCode: pickedUp && job.source !== 'pool_order' ? (s.delivery_code ?? null) : null,
    },
    events: (events.data || []).filter(e => ['handover_ok', 'wrong_person', 'give_to'].includes((e as Row).kind as string)),
    riders: riders || [],
  });
}

const ACTIONS = new Set(['resend', 'give_to', 'mark_delivered', 'stop', 'wrong_person', 'new_code', 'ready', 'extend']);
// New dispatch needs the plan (F6: a downgrade stops new dispatch, live jobs finish).
const NEEDS_PLAN = new Set(['resend', 'give_to']);

export async function POST(request: NextRequest, ctx: Ctx) {
  let body: Row;
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid request' }, { status: 400 }); }
  const auth = await authenticateRequest(request, { requireBusinessOwnership: true, body });
  if (auth instanceof NextResponse) return auth;
  const { service, businessId, user } = auth;
  const id = businessId as string;
  const { orderId } = await ctx.params;
  const action = String(body.action ?? '');
  if (!ACTIONS.has(action)) return NextResponse.json({ ok: false, reason: 'invalid' }, { status: 400 });

  if (!(await riderDispatchOn(service))) return NextResponse.json({ ok: false, reason: 'unavailable' }, { status: 403 });
  if (NEEDS_PLAN.has(action) && !(await riderPlanOk(service, id))) {
    return NextResponse.json({ ok: false, reason: 'plan' }, { status: 403 });
  }

  const jobId = typeof body.jobId === 'string' ? body.jobId : null;
  const version = body.version == null ? null : Number(body.version);
  if ((jobId && version === null) || (version !== null && !Number.isInteger(version))) {
    return NextResponse.json({ ok: false, reason: 'invalid' }, { status: 400 });
  }
  const staffId = action === 'give_to' && typeof body.staffId === 'string' ? body.staffId : null;
  const mins = action === 'extend' ? Number(body.minutes) : null;
  if (action === 'give_to' && !staffId) return NextResponse.json({ ok: false, reason: 'invalid' }, { status: 400 });
  if (action === 'extend' && !Number.isInteger(mins)) return NextResponse.json({ ok: false, reason: 'invalid_minutes' }, { status: 400 });

  // Give to: the channel the shop's messages go from now (S12), for a rider with no open shift here.
  let channelId: string | null = null;
  if (action === 'give_to') {
    const resolved = await new ChannelResolver(service).resolveByBusinessId(id);
    channelId = resolved?.channel?.id ?? null;
  }

  // Stale panel: the job moved on (a rider accepted, a give-to, a new send) since the panel loaded it. M599's
  // shop action takes no version, so the route compares first; the database still re-checks the job's state.
  if (jobId) {
    const { data: cur, error: curErr } = await service.from('delivery_jobs').select('version')
      .eq('id', jobId).eq('business_id', id).eq('order_id', orderId).maybeSingle();
    if (curErr) return NextResponse.json({ ok: false, reason: 'error' }, { status: 500 });
    if (!cur || Number((cur as Row).version) !== version) return NextResponse.json({ ok: false, reason: 'job_changed' }, { status: 409 });
  }

  const { data, error } = await service.rpc('svc_dispatch_shop_action', {
    p_job_id: jobId, p_order_id: orderId, p_business_id: id, p_actor_user_id: user.id, p_action: action,
    p_staff_id: staffId, p_minutes: mins, p_channel_id: channelId,
  });
  if (error || !data) {
    logger.error('[DELIVERY] shop action failed', { businessId: id, action });
    return NextResponse.json({ ok: false, reason: 'error' }, { status: 500 });
  }
  const r = data as Row;
  // F25: every Give refusal reaches the browser as one generic reason. Why a rider can't take a job (at their max
  // across shops, unavailable, no number) is never told to the shop (F64, B5). On-screen text is unchanged.
  if (action === 'give_to' && !r.ok && GIVE_REFUSALS.has(String(r.reason))) {
    return NextResponse.json({ ok: false, reason: 'give_refused' }, { status: 409 });
  }
  // Slice C: the rider and customer messages this action queued go out now (the per-minute timer is the backstop).
  if (r.ok) await drainDispatchOutbox(service, { limit: 20, budgetMs: 8_000 });
  return NextResponse.json(r, { status: r.ok ? 200 : 409 });
}
