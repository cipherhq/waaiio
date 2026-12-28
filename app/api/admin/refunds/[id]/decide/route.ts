import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { createServiceClient } from '@/lib/supabase/service';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { stepUpDbError, stepUpPresent } from '@/lib/admin-step-up-db';
import { dispatchApprovedRefund } from '@/lib/payments/refund-handler';
import { sendRefundDecisionEmail } from '@/lib/payments/refund-approval-notify';
import { rebuildStoppedPayouts } from '@/lib/payouts/rebuild';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { outsideEventOpen, OUTSIDE_EVENT_OPEN_APPROVE } from '@/lib/payments/outside-refund-guard';

export const dynamic = 'force-dynamic';

const REFUSALS: Record<string, number> = { invalid_decision: 400, reason_required: 400, not_found: 404, not_waiting: 409 };
// Owner-approved words (wording card B1-B4, A2; 2026-12-03). An unknown code shows as it is.
const CHOOSE = 'Choose approve or decline.';
const ENTER_REASON = 'Enter a reason (up to 500 characters).';
const REFUSAL_WORDS: Record<string, string> = {
  not_waiting: 'This refund was already decided.',
  not_found: 'Refund not found.',
  reason_required: ENTER_REASON,
  invalid_decision: CHOOSE,
};

/**
 * POST /api/admin/refunds/[id]/decide  { decision: 'approve'|'decline', reason, stepUpId }
 *
 * Approve or decline a shop's refund that is waiting for Waaiio's approval
 * (F64, refund fix PR 5). The database function takes the shop lock, works the
 * debt out again, consumes the step-up (action refund_debt_approve, bound to
 * the decision, the amount for an approval and the spaces-trimmed reason) and
 * writes the audit row. Approve then sends the refund at once (F68); if that
 * fails the refund stays approved and unsent (sent again by the shop's
 * "Refund" or the hourly job). Decline is final; the shop's payouts the gate
 * stopped are rebuilt. The shop owner gets N14 either way.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requirePlatformAdmin(request, { requiredRole: 'admin' });
  if (!admin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  const { id } = await params;

  let body: { decision?: unknown; reason?: unknown; stepUpId?: unknown };
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }); }
  const decision = body.decision;
  if (decision !== 'approve' && decision !== 'decline') {
    return NextResponse.json({ error: CHOOSE, code: 'invalid_decision' }, { status: 400 });
  }
  if (typeof body.reason !== 'string' || !body.reason.trim()) {
    return NextResponse.json({ error: ENTER_REASON, code: 'reason_required' }, { status: 400 });
  }
  const missing = stepUpPresent(body.stepUpId, admin.sessionId);
  if (missing) return missing;

  const service = createServiceClient();
  // Chargeback pickup F17a (Owner Q2 A): no approval while a provider refund or dispute is open
  // on the payment; decline stays the way out. A refund that is not found is left to the database.
  if (decision === 'approve') {
    const { data: waiting, error: readErr } = await service.from('refunds').select('payment_id').eq('id', id).maybeSingle();
    const open = readErr ? 'error' : waiting?.payment_id ? await outsideEventOpen(service, waiting.payment_id as string, ['reported', 'deferred']) : 'none';
    if (open === 'error') return NextResponse.json({ error: 'The decision was not saved. Please try again.' }, { status: 500 });
    if (open === 'open') return NextResponse.json({ error: OUTSIDE_EVENT_OPEN_APPROVE, code: 'refund_provider_event_open' }, { status: 409 });
  }
  const { data, error } = await service.rpc('svc_decide_waiting_refund', {
    p_refund_id: id, p_admin_id: admin.userId, p_session_id: admin.sessionId,
    p_step_up_id: body.stepUpId, p_decision: decision, p_reason: body.reason,
  });
  if (error) {
    const stepUp = stepUpDbError(error.message);
    if (stepUp) return stepUp;
    const refused = /refund_decision_refused: ([a-z_]+)/.exec(error.message || '');
    if (refused) {
      return NextResponse.json({ error: REFUSAL_WORDS[refused[1]] ?? refused[1], code: `refund_${refused[1]}` }, { status: REFUSALS[refused[1]] ?? 409 });
    }
    logger.withContext({ op: 'refund.decide', refundId: id, ...safeLogErrorContext(error) }).error('[REFUND] Decision failed');
    return NextResponse.json({ error: 'The decision was not saved. Please try again.' }, { status: 500 });
  }
  const decided = (data ?? {}) as { status?: string; owing_now?: number };

  if (decision === 'decline') {
    // The gate stopped the shop's open payouts when it held this refund; they are rebuilt now.
    await rebuildStoppedPayouts(service, { refundId: id });
    await sendRefundDecisionEmail(service, id, body.reason);
    return NextResponse.json({ success: true, status: 'declined', owing_now: Number(decided.owing_now ?? 0) });
  }

  // Approved: sent at once. A fault leaves it approved and unsent, never lost.
  let state: string = 'pending';
  let message: string | undefined;
  try {
    const sent = await dispatchApprovedRefund(id);
    state = sent.state;
    // Only the provider's own reason for a failed refund is passed on (B12); the admin
    // screen shows B10/B11 or the state words for everything else, so Waaiio's internal
    // texts never reach it (refund fix PR 6b). The refund stays approved either way.
    if (sent.state === 'failed' && sent.providerReason) message = sent.errorMessage;
    // N14 "approved" goes once, from the send itself, whichever path sends it (refund fix PR 7a).
  } catch (err) {
    Sentry.captureException(err, { tags: { op: 'refund.approve_send' }, extra: { refund_id: id } });
    logger.error('[REFUND] Approved refund not sent yet', { refund_id: id, error: (err as Error).message });
  }
  return NextResponse.json({ success: true, status: 'approved', owing_now: Number(decided.owing_now ?? 0), state, ...(message ? { message } : {}) });
}
