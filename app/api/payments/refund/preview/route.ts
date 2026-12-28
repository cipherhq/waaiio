import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { requireCapability } from '@/lib/capabilities/api-guard';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { outsideEventOpen, OUTSIDE_EVENT_OPEN_MERCHANT, OUTSIDE_EVENT_CHECK_FAILED } from '@/lib/payments/outside-refund-guard';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * GET /api/payments/refund/preview?paymentId&businessId&amount (refund fix PR 6b)
 *
 * The figures the refund window shows before Confirm (W1, W2, W3, N2), from the
 * database (svc_refund_preview, M580). Read only. The same checks as POST
 * /api/payments/refund: signed in, owns the shop, may manage payments, and the
 * payment is the shop's. The amount follows the send's rule: more than 0 and at
 * most what is left, in whole cents. A sale Waaiio does not hold answers
 * `held: false` (nothing to show).
 */
export async function GET(request: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const params = request.nextUrl.searchParams;
    const paymentId = params.get('paymentId') ?? '';
    const businessId = params.get('businessId') ?? '';
    const amount = Number(params.get('amount'));
    if (!UUID.test(paymentId) || !UUID.test(businessId) || !Number.isFinite(amount) || amount <= 0) {
      return NextResponse.json({ error: 'Missing or invalid fields: paymentId, businessId, amount' }, { status: 400 });
    }

    const { data: business } = await supabase.from('businesses').select('id').eq('id', businessId).eq('owner_id', user.id).single();
    if (!business) return NextResponse.json({ error: 'Business not found or not authorized' }, { status: 403 });

    const service = createServiceClient();
    const guard = await requireCapability(supabase, service, { businessId, userId: user.id, capability: 'payment', action: 'manage_existing' });
    if (!guard.allowed) return NextResponse.json(guard.denial, { status: guard.status });

    const { data: payment } = await supabase.from('payments').select('id, amount, refund_amount')
      .eq('id', paymentId).eq('business_id', businessId).single();
    if (!payment) return NextResponse.json({ error: 'Payment not found for this business' }, { status: 404 });

    // The send's rule (F54): whole cents, at most what is left.
    const remainingMinor = Math.round(Number(payment.amount) * 100) - Math.round(Number(payment.refund_amount ?? 0) * 100);
    const amountMinor = Math.round(amount * 100);
    if (amountMinor <= 0 || amountMinor > remainingMinor) {
      return NextResponse.json({ error: 'Amount is more than the refundable amount' }, { status: 400 });
    }

    // Chargeback pickup F17: the preview refuses as the send would, so it never promises a refund the send refuses.
    const open = await outsideEventOpen(service, paymentId, ['reported']);
    if (open !== 'none') {
      return NextResponse.json({ error: open === 'open' ? OUTSIDE_EVENT_OPEN_MERCHANT : OUTSIDE_EVENT_CHECK_FAILED, code: 'provider_event_open' }, { status: 409 });
    }

    const { data, error } = await service.rpc('svc_refund_preview', { p_payment_id: paymentId, p_business_id: businessId, p_amount: amountMinor / 100 });
    if (error) {
      logger.withContext({ op: 'refund.preview', ...safeLogErrorContext(error) }).error('Refund preview failed');
      return NextResponse.json({ error: 'The refund details could not be worked out.' }, { status: 500 });
    }
    return NextResponse.json(data ?? { held: false });
  } catch (error) {
    logger.withContext({ op: 'refund.preview', ...safeLogErrorContext(error) }).error('Refund preview error');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
