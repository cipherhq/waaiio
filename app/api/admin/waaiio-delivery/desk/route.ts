/**
 * Waaiio Delivery dispatch desk (M617, PR-5a; requirements r3.1 WD-F25–F45). The desk hands pool jobs out by hand
 * (no pool offers or On duty until PR-7) and decides what the rules leave to a person.
 *
 *   GET                       open desk tasks and live pool jobs (no codes, no phone numbers)
 *   POST { action, jobId, args?, note?, stepUpId? }
 *        every action goes through private.wdj_desk, which locks the job, applies one transition and audits it
 *        (refusals too). confirm_by_phone, courier_booked, picked_up, delivered_phone, cancel, customer_choice,
 *        goods_back, claim_decide and clear_hold need a note and a step-up bound to { action, job_id, note } plus the
 *        arguments the action acts on (lib/waaiio-delivery/desk-step-up.ts). reveal (the job's codes, for a courier or a
 *        rider on the phone) is audited. clear_hold releases held money: admin + finance.
 * Automatic delivery-fee refunds an outcome asks for are sent here at once (and by the per-minute timer otherwise).
 *
 * Switch off (waaiio_delivery_enabled): the desk stays open so live jobs can finish. The database refuses new pool
 * work (platform_off: offer, confirmed by phone, courier booking); pickup, delivery, cancel, the customer's choice,
 * claims, holds and the refunds and rider earnings they record go on (default awaiting the Owner's decision).
 */
import type { NextRequest } from 'next/server';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import type { PlatformAdminRole } from '@/lib/admin-auth';
import { createServiceClient } from '@/lib/supabase/service';
import { adminPreflight, adminResponder, readJsonObject, UUID_RE } from '@/lib/admin-route';
import { stepUpDbError, stepUpPresent } from '@/lib/admin-step-up-db';
import { DESK_ACTIONS, deskNeedsStepUp, type DeskAction } from '@/lib/waaiio-delivery/desk-step-up';
import { trimSpaces } from '@/lib/waaiio-delivery/step-up-params';
import { drainPoolOutbox } from '@/lib/waaiio-delivery/jobs/sender';
import { sendDeliveryRefund } from '@/lib/waaiio-delivery/refunds';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';

export const dynamic = 'force-dynamic';
const METHODS = 'GET, POST, OPTIONS';
const DESK: PlatformAdminRole[] = ['admin', 'operations'];
const MONEY: PlatformAdminRole[] = ['admin', 'finance'];
const VIEW: PlatformAdminRole[] = ['admin', 'operations', 'finance'];

const JOB_COLUMNS = 'id, order_id, business_id, status, rider_name, ready_at, release_at, released_at, accepted_at, picked_up_at, '
  + 'delivered_at, needs_attention, closed_at, close_reason, version, updated_at';

export async function OPTIONS(request: NextRequest) {
  return adminPreflight(request, METHODS);
}

export async function GET(request: NextRequest) {
  const reply = adminResponder(request, METHODS);
  const admin = await requirePlatformAdmin(request, { requiredRole: VIEW });
  if (!admin) return reply({ error: 'Unauthorized' }, 403);
  const service = createServiceClient();
  const [tasks, jobs] = await Promise.all([
    service.from('waaiio_delivery_desk_tasks').select('id, job_id, order_id, business_id, kind, details, status, created_at')
      .eq('status', 'open').order('created_at').limit(300),
    service.from('delivery_jobs').select(JOB_COLUMNS).eq('source', 'pool_order')
      .in('status', ['scheduled', 'searching', 'offered', 'accepted', 'courier_booked', 'picked_up', 'awaiting_code', 'no_rider'])
      .order('updated_at', { ascending: false }).limit(300),
  ]);
  const failed = [tasks, jobs].find(r => r.error);
  if (failed) {
    logger.withContext({ op: 'waaiio_delivery.desk.list', ...safeLogErrorContext(failed.error) }).error('[WAAIIO-DELIVERY] Desk list failed');
    return reply({ error: 'The desk could not be loaded.' }, 500);
  }
  // The column list is a joined string, so supabase-js cannot type the row: read it as a plain record.
  const jobRows = (jobs.data ?? []) as unknown as Array<Record<string, unknown> & { id: string }>;
  const ids = jobRows.map(j => j.id);
  const { data: extra } = ids.length
    ? await service.from('waaiio_delivery_jobs').select('job_id, assignment, choice, outcome, no_rider_at, no_rider_reason, fee_minor, rider_pay_minor')
      .in('job_id', ids)
    : { data: [] };
  const byJob = new Map((extra ?? []).map(e => [e.job_id, e]));
  return reply({ tasks: tasks.data, jobs: jobRows.map(j => ({ ...j, waaiio: byJob.get(j.id) ?? null })) });
}

export async function POST(request: NextRequest) {
  const reply = adminResponder(request, METHODS);
  const body = await readJsonObject(request);
  if (!body || typeof body.action !== 'string' || !(DESK_ACTIONS as readonly string[]).includes(body.action)
    || typeof body.jobId !== 'string' || !UUID_RE.test(body.jobId)
    || (body.args !== undefined && (typeof body.args !== 'object' || body.args === null || Array.isArray(body.args)))
    || (body.note !== undefined && typeof body.note !== 'string')) {
    return reply({ error: 'Invalid request' }, 400);
  }
  const action = body.action as DeskAction;
  const admin = await requirePlatformAdmin(request, { requiredRole: action === 'clear_hold' ? MONEY : DESK });
  if (!admin) return reply({ error: 'Unauthorized' }, 403);
  const note = trimSpaces(typeof body.note === 'string' ? body.note : '');
  if (deskNeedsStepUp(action)) {
    const missing = stepUpPresent(body.stepUpId, admin.sessionId);
    if (missing) return missing;
  }
  const service = createServiceClient();
  const { data, error } = await service.rpc('svc_wdj_desk', {
    p_admin_id: admin.userId, p_session_id: admin.sessionId ?? null, p_step_up_id: deskNeedsStepUp(action) ? body.stepUpId : null,
    p_job_id: body.jobId, p_action: action, p_args: { ...(body.args as Record<string, unknown> | undefined), note },
  });
  if (error) {
    const stepUp = stepUpDbError(error.message);
    if (stepUp) return stepUp;
    logger.withContext({ op: 'waaiio_delivery.desk', action, ...safeLogErrorContext(error) }).error('[WAAIIO-DELIVERY] Desk action failed');
    return reply({ error: 'The action was not saved. Please try again.' }, 500);
  }
  const result = data as { ok?: boolean; reason?: string } | null;
  if (!result?.ok) return reply({ error: result?.reason ?? 'refused', code: result?.reason ?? 'refused' }, 409);
  // Send what the action queued: messages, and the automatic fee refund an outcome asked for.
  try {
    const { data: refunds } = await service.rpc('svc_wdj_pending_refunds', { p_limit: 5 });
    for (const id of (refunds || []) as string[]) await sendDeliveryRefund(service, id);
    await drainPoolOutbox(service, { limit: 20, budgetMs: 8_000 });
  } catch (err) {
    // Saved; the per-minute timer sends what is left.
    logger.withContext({ op: 'waaiio_delivery.desk.after', ...safeLogErrorContext(err) }).warn('[WAAIIO-DELIVERY] Desk follow-up sends left to the timer');
  }
  return reply({ success: true, result });
}
