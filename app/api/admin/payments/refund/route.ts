import { NextRequest, NextResponse } from 'next/server';
import { randomUUID } from 'node:crypto';
import { createClient as createSupabaseClient } from '@supabase/supabase-js';
import { parseTaxRefundSelection, parseTaxRefundRequestId } from '@/lib/tax/refund-selection';
import { managedDirectRefund } from '@/lib/shop/web-bank-service';
import { processRefund } from '@/lib/payments/refund-handler';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { consumeStepUp, StepUpError } from '@/lib/admin-step-up';
import { logger } from '@/lib/logger';
import { logAdminAudit } from '@/lib/admin-audit';
import { createServiceClient } from '@/lib/supabase/service';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Owner 2026-12-07 (D2): staff-facing answer while another admin's refund holds the request.
// Refund outcomes where no money moved for this admin refund.
const NOT_PAID_STATES: string[] = ['failed', 'declined', 'awaiting_approval'];
const REQUEST_PROCESSING = () => NextResponse.json({ error: 'This refund request is already being refunded.', code: 'refund_request_processing' }, { status: 409 });

export async function POST(request: NextRequest) {
  try {
    const admin = await requirePlatformAdmin(request, { requiredRole: 'admin' });
    if (!admin) {
      return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
    }

    // Create a Supabase client with the admin's auth context for RLS-aware operations
    const authHeader = request.headers.get('authorization');
    const token = authHeader?.replace('Bearer ', '');
    const supabase = createSupabaseClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
      {
        global: { headers: { Authorization: `Bearer ${token}` } },
        auth: { autoRefreshToken: false, persistSession: false },
      },
    );

    const body = await request.json();
    const { paymentId, businessId, amount, reason, stepUpId } = body as {
      paymentId: string;
      businessId: string;
      amount: number;
      reason?: string;
      stepUpId?: string;
    };

    if (!paymentId || !businessId || typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) {
      return NextResponse.json({ error: 'Missing required fields: paymentId, businessId, amount' }, { status: 400 });
    }

    let taxSelection; let requestId;
    try {
      taxSelection = parseTaxRefundSelection(body.taxSelection);
      requestId = parseTaxRefundRequestId(body.requestId, taxSelection);
    } catch {
      return NextResponse.json({ error: 'Invalid refund selection or request ID' }, { status: 400 });
    }

    // A customer's refund request this refund approves (M588 follow-up): it must
    // be pending and for this payment and shop, and is bound into the step-up
    // below. It is claimed ('processing') before any money moves, so a reject
    // cannot land meanwhile; it is approved after the refund succeeds and goes
    // back to pending otherwise (Owner 2026-12-07, D1–D3).
    const refundRequestId = body.refundRequestId;
    if (refundRequestId !== undefined && (typeof refundRequestId !== 'string' || !UUID.test(refundRequestId))) {
      return NextResponse.json({ error: 'Invalid refund request' }, { status: 400 });
    }
    const service = refundRequestId ? createServiceClient() : null;
    if (service && refundRequestId) {
      const found = await service.from('refund_requests').select('id,status,payment_id,business_id').eq('id', refundRequestId).maybeSingle();
      if (found.error) return NextResponse.json({ error: 'Refund request could not be read. Please retry.' }, { status: 500 });
      if (!found.data || found.data.payment_id !== paymentId || found.data.business_id !== businessId) {
        return NextResponse.json({ error: 'Refund request does not match this payment', code: 'refund_request_mismatch' }, { status: 409 });
      }
      if (found.data.status === 'processing') return REQUEST_PROCESSING();
      if (found.data.status !== 'pending') {
        return NextResponse.json({ error: 'This refund request was already decided.', code: 'refund_request_not_pending' }, { status: 409 });
      }
    }
    if (amount === 0 && taxSelection?.mode !== 'items') {
      return NextResponse.json({ error: 'Zero-value returns require item quantities' }, { status: 400 });
    }

    if (await managedDirectRefund(createServiceClient(), businessId, paymentId)) {
      return NextResponse.json({ error: 'This bank payment must be resolved with the business directly.', code: 'managed_direct_refund' }, { status: 409 });
    }

    // SEC-005 Layer 4: Consume operation-bound step-up authorization
    // Binds all submitted operation fields: businessId, amount, and reason.
    try {
      await consumeStepUp(admin, stepUpId!, 'refund', paymentId, {
        businessId,
        amount,
        reason: reason ?? null,
        ...(taxSelection ? { taxSelection } : {}),
        ...(requestId ? { requestId } : {}),
        ...(refundRequestId ? { refundRequestId } : {}),
      });
    } catch (err) {
      const msg = err instanceof StepUpError ? err.message : 'Step-up authorization required';
      return NextResponse.json({ error: msg, code: 'step_up_required' }, { status: 403 });
    }

    // Claim the request before paying: only one decision can hold it. Every later
    // write by this approval is bound to its claim token, so a stale write can never
    // touch a newer approval's hold.
    const claimToken = randomUUID();
    if (service && refundRequestId) {
      const claimed = await service.from('refund_requests')
        .update({ status: 'processing', reviewed_at: new Date().toISOString(), reviewed_by: admin.userId, claim_token: claimToken })
        .eq('id', refundRequestId).eq('payment_id', paymentId).eq('business_id', businessId).eq('status', 'pending')
        .select('id');
      if (claimed.error) {
        logger.withContext({ op: 'refund_request.claim', requestId: refundRequestId, paymentId }).error('[REFUND REQUEST] Claim failed');
        return NextResponse.json({ error: 'The decision was not saved. Please try again.' }, { status: 500 });
      }
      if (!claimed.data || claimed.data.length === 0) {
        const now = await service.from('refund_requests').select('status').eq('id', refundRequestId).maybeSingle();
        if (now.data?.status === 'processing') return REQUEST_PROCESSING();
        return NextResponse.json({ error: 'This refund request was already decided.', code: 'refund_request_not_pending' }, { status: 409 });
      }
    }
    // A refund known not to have been paid returns the claimed request to pending
    // (Owner D2). A refund the provider accepted but has not finished keeps it
    // 'processing' ("Refund in progress"), linked to the refund: M591 moves it to
    // approved or back to pending when the refund settles (Owner D4). A truly
    // unknown outcome is fixed by hand (Owner D3). Money may have moved meanwhile,
    // so the request cannot be rejected.
    const release = async (refundId: string | undefined, state: string) => {
      if (!service || !refundRequestId) return;
      const released = await service.from('refund_requests')
        .update({ status: 'pending', reviewed_at: null, reviewed_by: null, refund_id: null, claim_token: null })
        .eq('id', refundRequestId).eq('claim_token', claimToken).eq('status', 'processing')
        .select('id');
      if (released.error || !released.data || released.data.length === 0) {
        logger.withContext({ op: 'refund_request.release', requestId: refundRequestId, paymentId }).error('[REFUND REQUEST] Claimed request not returned to pending');
        return;
      }
      await logAdminAudit({
        actorId: admin.id,
        action: 'refund_request_released',
        entityType: 'refund_request',
        entityId: refundRequestId,
        details: { payment_id: paymentId, business_id: businessId, amount, refund_id: refundId ?? null, refund_state: state, source: 'refund_route' },
      });
    };
    // The refund finished at once: mark this approval's claimed request approved and audit it.
    const approve = async (refundId: string | undefined): Promise<'approved' | 'not_updated'> => {
      const marked = await service!.from('refund_requests')
        .update({ status: 'approved', reviewed_at: new Date().toISOString(), reviewed_by: admin.userId })
        .eq('id', refundRequestId!).eq('claim_token', claimToken).eq('payment_id', paymentId).eq('status', 'processing')
        .select('id');
      if (marked.error || !marked.data || marked.data.length === 0) {
        logger.withContext({ op: 'refund_request.approve_mark', requestId: refundRequestId, paymentId }).error('[REFUND REQUEST] Refund made; request not marked approved');
        return 'not_updated';
      }
      await logAdminAudit({
        actorId: admin.id,
        action: 'refund_request_approved',
        entityType: 'refund_request',
        entityId: refundRequestId!,
        details: { payment_id: paymentId, business_id: businessId, amount, refund_id: refundId ?? null },
      });
      return 'approved';
    };
    // An accepted but unfinished refund: one locked database call (M591) links the
    // request to it, only if this approval made that refund, and applies the refund's
    // current status, so a status written at the same moment is never missed.
    const follow = async (refundId: string | undefined, state: string) => {
      if (!service || !refundRequestId) return;
      const ids = { requestId: refundRequestId, paymentId, refundId: refundId ?? null, state };
      if (!refundId) {
        logger.withContext({ op: 'refund_request.processing_kept', ...ids }).error('[REFUND REQUEST] Refund not finished; request kept in progress');
        return;
      }
      const followed = await service.rpc('refund_request_link_refund_591', {
        p_request_id: refundRequestId, p_claim_token: claimToken, p_refund_id: refundId, p_admin_id: admin.id,
      });
      const outcome = followed.error ? 'error' : String(followed.data);
      if (outcome === 'not_ours') {
        logger.withContext({ op: 'refund_request.manual', ...ids }).error('[REFUND REQUEST] Refund was not made by this approval; request kept in progress for a manual decision');
      } else if (outcome === 'linked' || outcome === 'error' || outcome === 'not_held') {
        logger.withContext({ op: 'refund_request.processing_kept', ...ids, outcome }).error('[REFUND REQUEST] Refund not finished; request kept in progress');
      }
    };

    const result = await processRefund({
      supabase,
      paymentId,
      businessId,
      amount,
      reason,
      taxSelection,
      requestId,
      initiatedBy: admin.id,
      initiatedByRole: 'admin',
    });
    if (NOT_PAID_STATES.includes(result.state)) await release(result.refundId, result.state);
    else if (!result.success) await follow(result.refundId, result.state);

    // A shop refund of this payment is already waiting for Waaiio's approval: the
    // admin's refund was not made (the open refund blocks a second one). Not a
    // success, no "refund approved" audit; the waiting refund is decided in the queue.
    if (result.state === 'awaiting_approval') {
      return NextResponse.json({ error: 'Waiting for approval', code: 'refund_waiting_for_approval', state: result.state, refundId: result.refundId }, { status: 409 });
    }

    if (!result.success) {
      // The state lets the admin screen say what happened (W4, W5, N1), not only that it failed.
      return NextResponse.json({ error: result.errorMessage, state: result.state, refundId: result.refundId }, { status: 400 });
    }

    // Audit log for refund approval
    await logAdminAudit({
      actorId: admin.id,
      action: 'refund_approved',
      entityType: 'payment',
      entityId: paymentId,
      details: {
        business_id: businessId,
        amount,
        reason: reason || null,
        refund_id: result.refundId,
        is_direct_split: result.isDirectSplit,
      },
    });

    // The refund succeeded: mark the claimed request approved.
    const refundRequest = service && refundRequestId ? await approve(result.refundId) : undefined;

    return NextResponse.json({
      ...(refundRequest ? { refundRequest } : {}),
      success: true,
      refundId: result.refundId,
      returnId: result.returnId,
      zeroValueReturn: result.zeroValueReturn,
      isDirectSplit: result.isDirectSplit,
      state: result.state,
    });
  } catch (error) {
    logger.error('Admin refund API error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
