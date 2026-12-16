/**
 * Waaiio Delivery rider payouts and the payout float (M624, PR-6; requirements r3.1 WD-F54, WD-F55, WD-M12).
 *
 *   GET   the float and today's total against the daily cap, payouts needing a person (waiting for a check, failed,
 *         unknown, waiting for the float or the cap), recent payouts, top-ups and adjustments of pay already sent.
 *         Never a full account number (last 4 only).
 *   POST { action: 'check' | 'reopen' | 'release_cap', payoutId, note, stepUpId }
 *         check: a desk check (a new rider's first jobs, the rider's daily automatic limit, a correction, a reversal);
 *         reopen: one new attempt after the third failure;
 *         release_cap: send a payout parked at the daily cap for all riders; it may go over the cap (Owner Q1 = B).
 *         A different admin from the job's, and from whoever created or adjusted the earning (two-person rule).
 *   POST { action: 'top_up_record', amountMinor, bankReference, note, stepUpId }
 *   POST { action: 'top_up_approve' | 'top_up_reject', topUpId, note, stepUpId }   a different admin from the recorder.
 * Every POST needs a fresh step-up ('delivery_desk_action', lib/waaiio-delivery/payouts/step-up.ts) and admin or
 * finance. Every action is audited in the database.
 */
import type { NextRequest } from 'next/server';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import type { PlatformAdminRole } from '@/lib/admin-auth';
import { createServiceClient } from '@/lib/supabase/service';
import { adminPreflight, adminResponder, readJsonObject, UUID_RE } from '@/lib/admin-route';
import { stepUpDbError, stepUpPresent } from '@/lib/admin-step-up-db';
import { trimSpaces } from '@/lib/waaiio-delivery/step-up-params';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';

export const dynamic = 'force-dynamic';
const METHODS = 'GET, POST, OPTIONS';
const MONEY: PlatformAdminRole[] = ['admin', 'finance'];
const VIEW: PlatformAdminRole[] = ['admin', 'operations', 'finance'];
const ATTENTION = ['waiting_check', 'waiting_float', 'waiting_cap', 'unknown', 'retry_wait', 'failed_final', 'reversed'];
const PAYOUT_COLUMNS = 'id, rider_id, job_id, kind, amount_minor, currency, status, wait_reason, failed_attempts, next_attempt_at, '
  + 'waiting_since, checked_by, checked_at, paid_at, earned_at, updated_at';

export async function OPTIONS(request: NextRequest) {
  return adminPreflight(request, METHODS);
}

export async function GET(request: NextRequest) {
  const reply = adminResponder(request, METHODS);
  const admin = await requirePlatformAdmin(request, { requiredRole: VIEW });
  if (!admin) return reply({ error: 'Unauthorized' }, 403);
  const db = createServiceClient();
  const [summary, attention, recent, topUps] = await Promise.all([
    db.rpc('svc_wdp_summary'),
    db.from('rider_payouts').select(PAYOUT_COLUMNS).in('status', ATTENTION).order('earned_at').limit(300),
    db.from('rider_payouts').select(PAYOUT_COLUMNS).order('updated_at', { ascending: false }).limit(100),
    db.from('delivery_float_top_ups').select('id, amount_minor, bank_reference, note, status, recorded_by, recorded_at, decided_by, decided_at')
      .order('recorded_at', { ascending: false }).limit(50),
  ]);
  const failed = [summary, attention, recent, topUps].find(r => r.error);
  if (failed) {
    logger.withContext({ op: 'waaiio_delivery.payouts.list', ...safeLogErrorContext(failed.error) }).error('[WAAIIO-DELIVERY] Payouts list failed');
    return reply({ error: 'Payouts could not be loaded.' }, 500);
  }
  const rows = [...(attention.data ?? []), ...(recent.data ?? [])] as unknown as Array<{ id: string; rider_id: string; job_id: string }>;
  const payoutIds = [...new Set(rows.map(r => r.id))];
  const riderIds = [...new Set(rows.map(r => r.rider_id))];
  const [attempts, names] = await Promise.all([
    payoutIds.length
      ? db.from('rider_payout_attempts').select('payout_id, attempt_no, reference, status, sent_at, result_at, failure_reason')
        .in('payout_id', payoutIds).order('attempt_no')
      : Promise.resolve({ data: [], error: null }),
    riderIds.length
      ? db.from('rider_applications').select('rider_id, full_name').in('rider_id', riderIds).eq('status', 'approved')
      : Promise.resolve({ data: [], error: null }),
  ]);
  const byPayout = new Map<string, unknown[]>();
  for (const a of (attempts.data ?? []) as Array<{ payout_id: string }>) {
    byPayout.set(a.payout_id, [...(byPayout.get(a.payout_id) ?? []), a]);
  }
  const nameOf = new Map(((names.data ?? []) as Array<{ rider_id: string; full_name: string | null }>).map(n => [n.rider_id, n.full_name]));
  const shape = (list: unknown) => ((list ?? []) as Array<{ id: string; rider_id: string }>)
    .map(p => ({ ...p, rider_name: nameOf.get(p.rider_id) ?? null, attempts: byPayout.get(p.id) ?? [] }));
  return reply({ summary: summary.data, attention: shape(attention.data), recent: shape(recent.data), topUps: topUps.data });
}

export async function POST(request: NextRequest) {
  const reply = adminResponder(request, METHODS);
  const body = await readJsonObject(request);
  const action = typeof body?.action === 'string' ? body.action : '';
  const note = trimSpaces(typeof body?.note === 'string' ? body.note : '');
  if (!body || !['check', 'reopen', 'release_cap', 'top_up_record', 'top_up_approve', 'top_up_reject'].includes(action)
    || note.length < 3 || note.length > 300) {
    return reply({ error: 'Invalid request' }, 400);
  }
  const admin = await requirePlatformAdmin(request, { requiredRole: MONEY });
  if (!admin) return reply({ error: 'Unauthorized' }, 403);
  const missing = stepUpPresent(body.stepUpId, admin.sessionId);
  if (missing) return missing;
  const db = createServiceClient();

  let call;
  if (action === 'check' || action === 'reopen' || action === 'release_cap') {
    if (typeof body.payoutId !== 'string' || !UUID_RE.test(body.payoutId)) return reply({ error: 'Invalid request' }, 400);
    call = db.rpc('svc_wdp_admin', { p_admin_id: admin.userId, p_session_id: admin.sessionId ?? null, p_step_up_id: body.stepUpId,
      p_payout_id: body.payoutId, p_action: action, p_note: note });
  } else if (action === 'top_up_record') {
    const amount = Number(body.amountMinor);
    const ref = trimSpaces(typeof body.bankReference === 'string' ? body.bankReference : '');
    if (!Number.isSafeInteger(amount) || amount <= 0 || !/^[A-Za-z0-9/_.:-]{4,80}$/.test(ref)) return reply({ error: 'Invalid request' }, 400);
    call = db.rpc('svc_wdp_top_up', { p_admin_id: admin.userId, p_session_id: admin.sessionId ?? null, p_step_up_id: body.stepUpId,
      p_action: 'record', p_top_up_id: null, p_amount_minor: amount, p_bank_reference: ref, p_note: note });
  } else {
    if (typeof body.topUpId !== 'string' || !UUID_RE.test(body.topUpId)) return reply({ error: 'Invalid request' }, 400);
    call = db.rpc('svc_wdp_top_up', { p_admin_id: admin.userId, p_session_id: admin.sessionId ?? null, p_step_up_id: body.stepUpId,
      p_action: action === 'top_up_approve' ? 'approve' : 'reject', p_top_up_id: body.topUpId, p_amount_minor: null,
      p_bank_reference: null, p_note: note });
  }
  const { data, error } = await call;
  if (error) {
    const stepUp = stepUpDbError(error.message);
    if (stepUp) return stepUp;
    logger.withContext({ op: 'waaiio_delivery.payouts.admin', action, ...safeLogErrorContext(error) }).error('[WAAIIO-DELIVERY] Payout action failed');
    return reply({ error: 'The action was not saved. Please try again.' }, 500);
  }
  const result = data as { ok?: boolean; reason?: string } | null;
  if (!result?.ok) return reply({ error: result?.reason ?? 'refused', code: result?.reason ?? 'refused' }, 409);
  return reply({ success: true, result });
}
