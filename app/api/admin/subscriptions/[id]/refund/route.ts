import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { consumeStepUp, StepUpError } from '@/lib/admin-step-up';
import { logAdminAudit } from '@/lib/admin-audit';
import { getPaymentGatewayByName } from '@/lib/payments/factory';
import type { PaymentGatewayName } from '@/lib/constants';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REASON_MAX = 500;
// F5: a subscription refund returns the money to its original charge through the ORIGINAL provider.
// Subscription charges are recurring on Waaiio's own platform account (stripe-recurring / paystack-recurring),
// so the refund is a platform-account provider refund — never a bank transfer, never a connected-account split.
const REFUNDABLE_GATEWAYS = new Set<PaymentGatewayName>(['paystack', 'stripe', 'flutterwave', 'square', 'paypal']);

/**
 * POST /api/admin/subscriptions/[id]/refund  { stepUpId, reason? }
 *
 * Approve and execute a pending subscription cancel-refund request (F18/S12 slice 6, #1602 r4, F4/F5).
 * Full admins only. The step-up is single-use and bound to this request (action subscription_cancel_refund).
 * The provider refund runs first against the original charge; only after it succeeds is the request marked
 * refunded (mirroring app/api/admin/payments/refund/route.ts's approve order). A provider failure leaves the
 * request pending for retry with a fresh step-up. Inert today: no quarter/year term can be purchased yet,
 * so no request exists for an admin to act on.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requirePlatformAdmin(request, { requiredRole: 'admin' });
  if (!admin) return NextResponse.json({ error: 'Admin access required' }, { status: 403 });
  const { id } = await params;
  if (!UUID.test(id)) return NextResponse.json({ error: 'Invalid refund request' }, { status: 400 });

  let body: { stepUpId?: unknown; reason?: unknown };
  try { body = await request.json(); } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }); }
  if (body.reason !== undefined && body.reason !== null && typeof body.reason !== 'string') {
    return NextResponse.json({ error: 'Invalid reason' }, { status: 400 });
  }
  const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, REASON_MAX) : '';
  if (typeof body.stepUpId !== 'string' || !body.stepUpId) {
    return NextResponse.json({ error: 'Step-up authorization required', code: 'step_up_required' }, { status: 403 });
  }

  const service = createServiceClient();
  // Refuse a missing or already-decided request before the step-up is used up.
  const current = await service.from('subscription_refunds')
    .select('id,status,business_id,original_payment_id,amount,currency,gateway')
    .eq('id', id).maybeSingle();
  if (current.error) {
    logger.withContext({ op: 'subscription_refund.approve', step: 'read' }).error('[SUB-REFUND] Read failed');
    return NextResponse.json({ error: 'The refund was not saved. Please try again.' }, { status: 500 });
  }
  if (!current.data) return NextResponse.json({ error: 'Refund request not found', code: 'not_found' }, { status: 404 });
  if (current.data.status !== 'pending') {
    return NextResponse.json({ error: 'This refund request was already decided.', code: 'not_pending' }, { status: 409 });
  }
  const req = current.data;
  if (!REFUNDABLE_GATEWAYS.has(req.gateway as PaymentGatewayName)) {
    return NextResponse.json({ error: 'This charge cannot be refunded automatically.', code: 'gateway_not_refundable' }, { status: 409 });
  }

  // The original charge supplies the provider payment reference to refund against.
  const charge = await service.from('subscription_payments')
    .select('id,gateway,gateway_reference').eq('id', req.original_payment_id).maybeSingle();
  if (charge.error || !charge.data?.gateway_reference) {
    return NextResponse.json({ error: 'Original charge reference is unavailable.', code: 'charge_unreadable' }, { status: 409 });
  }

  try {
    await consumeStepUp(admin, body.stepUpId, 'subscription_cancel_refund', id,
      { business_id: req.business_id, amount: req.amount, original_payment_id: req.original_payment_id });
  } catch (err) {
    const message = err instanceof StepUpError ? err.message : 'Step-up authorization required';
    return NextResponse.json({ error: message, code: 'step_up_required' }, { status: 403 });
  }

  // Provider refund on the platform account, against the original charge. idempotencyKey = request id.
  let refund;
  try {
    refund = await getPaymentGatewayByName(req.gateway as PaymentGatewayName).refundPayment({
      gatewayReference: charge.data.gateway_reference,
      amount: Number(req.amount),
      currency: req.currency as string,
      reason: reason || 'Subscription cancellation refund',
      idempotencyKey: id,
    });
  } catch {
    logger.withContext({ op: 'subscription_refund.approve', step: 'provider' }).error('[SUB-REFUND] Provider refund threw');
    return NextResponse.json({ error: 'The provider refund did not complete. Try again.', code: 'provider_error' }, { status: 502 });
  }

  if (!refund.success) {
    // Leave the request pending for a retry with a fresh step-up (do not mark terminal on a transient failure).
    await logAdminAudit({
      actorId: admin.userId, action: 'subscription_refund_failed', entityType: 'subscription_refund', entityId: id,
      details: { business_id: req.business_id, amount: req.amount, outcome: refund.outcome, provider_status: refund.providerStatus },
    });
    return NextResponse.json({ error: 'The provider did not refund the payment.', code: 'provider_declined', outcome: refund.outcome }, { status: 502 });
  }

  const { data: result, error: completeError } = await service.rpc('complete_subscription_cancel_refund', {
    p_request_id: id, p_actor_id: admin.userId, p_step_up_id: body.stepUpId,
    p_provider_refund_reference: refund.providerRefundId ?? refund.gatewayRefundReference ?? null,
    p_provider_status: refund.providerStatus ?? refund.outcome, p_succeeded: true,
  });
  if (completeError) {
    // The money is already refunded at the provider; the record write failed. Surface loudly for reconciliation.
    logger.withContext({ op: 'subscription_refund.approve', step: 'complete' }).error('[SUB-REFUND] Refunded at provider but record write failed');
    await logAdminAudit({
      actorId: admin.userId, action: 'subscription_refund_record_failed', entityType: 'subscription_refund', entityId: id,
      details: { business_id: req.business_id, amount: req.amount, provider_refund_id: refund.providerRefundId },
    });
    return NextResponse.json({ error: 'Refunded at the provider, but the record did not save. Reconcile before retrying.', code: 'record_write_failed' }, { status: 500 });
  }

  await logAdminAudit({
    actorId: admin.userId, action: 'subscription_refund_approved', entityType: 'subscription_refund', entityId: id,
    details: { business_id: req.business_id, amount: req.amount, currency: req.currency,
      provider_refund_id: refund.providerRefundId, provider_status: refund.providerStatus },
  });
  return NextResponse.json({ success: true, status: result?.status ?? 'success' });
}
