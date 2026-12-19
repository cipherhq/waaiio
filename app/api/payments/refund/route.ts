import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { requireCapability } from '@/lib/capabilities/api-guard';
import { parseTaxRefundSelection, parseTaxRefundRequestId } from '@/lib/tax/refund-selection';
import { managedDirectRefund } from '@/lib/shop/web-bank-service';
import { processRefund } from '@/lib/payments/refund-handler';
import { sendRefundWaitingAlert } from '@/lib/payments/refund-approval-notify';
import type { RefundState } from '@/lib/payments/refund-handler';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';

/** Re-export for consumers that need the domain type. */
export type RefundResponseState = RefundState;

export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json();
    const { paymentId, businessId, amount, reason } = body as {
      paymentId: string;
      businessId: string;
      amount: number;
      reason?: string;
    };

    if (!paymentId || !businessId || typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) {
      return NextResponse.json({ error: 'Missing or invalid fields: paymentId, businessId, amount (must be positive number)' }, { status: 400 });
    }

    let taxSelection; let requestId; let dvaRequestId;
    try {
      taxSelection = parseTaxRefundSelection(body.taxSelection);
      requestId = parseTaxRefundRequestId(body.requestId, taxSelection);
      dvaRequestId = parseTaxRefundRequestId(body.dvaRequestId);
    } catch {
      return NextResponse.json({ error: 'Invalid refund selection or request ID' }, { status: 400 });
    }
    if (amount === 0 && taxSelection?.mode !== 'items') {
      return NextResponse.json({ error: 'Zero-value returns require item quantities' }, { status: 400 });
    }

    // Verify the user owns the business
    const { data: business } = await supabase
      .from('businesses')
      .select('id')
      .eq('id', businessId)
      .eq('owner_id', user.id)
      .single();

    if (!business) {
      return NextResponse.json({ error: 'Business not found or not authorized' }, { status: 403 });
    }

    // ── Capability enforcement: payment/manage_existing ──
    const service = createServiceClient();
    const guard = await requireCapability(supabase, service, {
      businessId, userId: user.id, capability: 'payment', action: 'manage_existing',
    });
    if (!guard.allowed) return NextResponse.json(guard.denial, { status: guard.status });

    // Verify the payment belongs to this business
    const { data: payment } = await supabase
      .from('payments')
      .select('id, business_id')
      .eq('id', paymentId)
      .eq('business_id', businessId)
      .single();

    if (!payment) {
      return NextResponse.json({ error: 'Payment not found for this business' }, { status: 404 });
    }

    if (await managedDirectRefund(service, businessId, paymentId)) {
      return NextResponse.json({ error: 'This bank payment must be resolved with the business directly.', code: 'managed_direct_refund' }, { status: 409 });
    }

    const result = await processRefund({
      supabase,
      paymentId,
      businessId,
      amount,
      reason,
      taxSelection,
      requestId,
      ...(dvaRequestId ? { dvaRequestId } : {}),
      initiatedBy: user.id,
      initiatedByRole: 'business',
    });

    if (!result.success) {
      return NextResponse.json({
        error: result.errorMessage,
        state: result.state,
        refundId: result.refundId,
      returnId: result.returnId,
      zeroValueReturn: result.zeroValueReturn,
      }, { status: 400 });
    }

    // Waiting for Waaiio's approval (it would leave the shop owing): admins get N24
    // once per refund (its email mark), never for a refund that went through.
    if (result.state === 'awaiting_approval' && result.refundId) {
      await sendRefundWaitingAlert(createServiceClient(), result.refundId);
    }

    return NextResponse.json({
      success: true,
      refundId: result.refundId,
      returnId: result.returnId,
      zeroValueReturn: result.zeroValueReturn,
      isDirectSplit: result.isDirectSplit,
      state: result.state,
    });
  } catch (error) {
    logger.withContext({
      op: 'refund',
      ...safeLogErrorContext(error),
    }).error('Refund API error');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
