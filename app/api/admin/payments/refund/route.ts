import { NextRequest, NextResponse } from 'next/server';
import { createClient as createSupabaseClient } from '@supabase/supabase-js';
import { parseTaxRefundSelection, parseTaxRefundRequestId } from '@/lib/tax/refund-selection';
import { processRefund } from '@/lib/payments/refund-handler';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { consumeStepUp, StepUpError } from '@/lib/admin-step-up';
import { logger } from '@/lib/logger';
import { logAdminAudit } from '@/lib/admin-audit';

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
    if (amount === 0 && taxSelection?.mode !== 'items') {
      return NextResponse.json({ error: 'Zero-value returns require item quantities' }, { status: 400 });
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
      });
    } catch (err) {
      const msg = err instanceof StepUpError ? err.message : 'Step-up authorization required';
      return NextResponse.json({ error: msg, code: 'step_up_required' }, { status: 403 });
    }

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

    return NextResponse.json({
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
