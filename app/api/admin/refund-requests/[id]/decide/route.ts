import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { consumeStepUp, StepUpError } from '@/lib/admin-step-up';
import { logAdminAudit } from '@/lib/admin-audit';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REASON_MAX = 500;
const REQUEST_PROCESSING = () => NextResponse.json({ error: 'This refund request is already being refunded.', code: 'refund_request_processing' }, { status: 409 });

/**
 * POST /api/admin/refund-requests/[id]/decide  { decision: 'reject', reason, stepUpId }
 *
 * Reject a customer's refund request (admin redesign step 6 prerequisite,
 * Owner decision 2026-12-04; M588). Full admins only. The step-up is
 * single-use and bound to this request and the decision (action
 * refund_request_decide, SEC-005); the request changes only while it is still
 * pending, and the decision is audited.
 *
 * Approving a request is not done here: the admin refund route makes the refund
 * and, only after it succeeds, marks the request approved (see
 * app/api/admin/payments/refund/route.ts, refundRequestId).
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requirePlatformAdmin(request, { requiredRole: 'admin' });
  if (!admin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  const { id } = await params;
  if (!UUID.test(id)) return NextResponse.json({ error: 'Invalid refund request' }, { status: 400 });

  let body: { decision?: unknown; reason?: unknown; stepUpId?: unknown };
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }); }
  if (body.decision !== 'reject') return NextResponse.json({ error: 'Only reject is decided here', code: 'invalid_decision' }, { status: 400 });
  if (body.reason !== undefined && body.reason !== null && typeof body.reason !== 'string') {
    return NextResponse.json({ error: 'Invalid reason' }, { status: 400 });
  }
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  // A reject needs a reason (Owner 2026-12-06). It stays internal: admin_notes and the audit only.
  if (!reason) return NextResponse.json({ error: 'Rejection reason is required', code: 'reason_required' }, { status: 400 });
  if (reason.length > REASON_MAX) return NextResponse.json({ error: `Reason too long (max ${REASON_MAX} characters)` }, { status: 400 });
  if (typeof body.stepUpId !== 'string' || !body.stepUpId) {
    return NextResponse.json({ error: 'Step-up authorization required', code: 'step_up_required' }, { status: 403 });
  }

  const service = createServiceClient();
  // Refuse a request that is missing or already decided before the step-up is used up.
  const current = await service.from('refund_requests').select('id,status,payment_id,business_id,amount').eq('id', id).maybeSingle();
  if (current.error) {
    logger.withContext({ op: 'refund_request.decide', step: 'read' }).error('[REFUND REQUEST] Read failed');
    return NextResponse.json({ error: 'The decision was not saved. Please try again.' }, { status: 500 });
  }
  if (!current.data) return NextResponse.json({ error: 'Refund request not found', code: 'not_found' }, { status: 404 });
  // An admin's refund holds it (Owner 2026-12-07, D2): refused before the step-up is used up.
  if (current.data.status === 'processing') return REQUEST_PROCESSING();
  if (current.data.status !== 'pending') return NextResponse.json({ error: 'This refund request was already decided.', code: 'not_pending' }, { status: 409 });

  try {
    await consumeStepUp(admin, body.stepUpId, 'refund_request_decide', id, { decision: 'reject', reason });
  } catch (err) {
    const message = err instanceof StepUpError ? err.message : 'Step-up authorization required';
    return NextResponse.json({ error: message, code: 'step_up_required' }, { status: 403 });
  }

  // Only a request still pending changes (a decision made meanwhile is never overwritten).
  const updated = await service.from('refund_requests')
    .update({ status: 'rejected', reviewed_at: new Date().toISOString(), reviewed_by: admin.userId, admin_notes: reason })
    .eq('id', id).eq('status', 'pending')
    .select('id');
  if (updated.error) {
    logger.withContext({ op: 'refund_request.decide', step: 'update' }).error('[REFUND REQUEST] Update failed');
    return NextResponse.json({ error: 'The decision was not saved. Please try again.' }, { status: 500 });
  }
  if (!updated.data || updated.data.length === 0) {
    const now = await service.from('refund_requests').select('status').eq('id', id).maybeSingle();
    if (now.data?.status === 'processing') return REQUEST_PROCESSING();
    return NextResponse.json({ error: 'This refund request was already decided.', code: 'not_pending' }, { status: 409 });
  }

  await logAdminAudit({
    actorId: admin.userId,
    action: 'refund_request_rejected',
    entityType: 'refund_request',
    entityId: id,
    details: { payment_id: current.data.payment_id, business_id: current.data.business_id, amount: current.data.amount, reason },
  });
  return NextResponse.json({ success: true, status: 'rejected' });
}
