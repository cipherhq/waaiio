import { NextResponse, type NextRequest } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { createClient } from '@/lib/supabase/server';
import { requireCapability } from '@/lib/capabilities/api-guard';
import { ChannelResolver } from '@/lib/channels/channel-resolver';
import { authenticateRequest } from '@/lib/api-auth';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';
import { isUnpaidPayOnDelivery, POD_STATUS_REFUSED_MESSAGE } from '@/lib/orders/pay-on-delivery';
import { reopenRefusal } from '@/lib/payments/late-payment-words';
import { WDJ_COPY, isWaaiioDeliveryRefusal } from '@/lib/waaiio-delivery/jobs/copy';

export async function POST(request: NextRequest) {
  try {
    const rateLimit = await rateLimitResponseAsync(getRateLimitKey(request, 'order-tracking'), 30, 60_000);
    if (rateLimit) return rateLimit;

    const body = await request.json();
    const auth = await authenticateRequest(request, { requireBusinessOwnership: true, body });
    if (auth instanceof NextResponse) return auth;

    const { orderId, businessId, shippingCarrier, trackingNumber } = body;

    if (!orderId || !businessId) {
      return NextResponse.json({ error: 'orderId and businessId required' }, { status: 400 });
    }

    // ── Capability enforcement: ordering/manage_existing ──
    const authSupabase = await createClient();
    const serviceGuard = createServiceClient();
    const guard = await requireCapability(authSupabase, serviceGuard, {
      businessId, userId: auth.user.id, capability: 'ordering', action: 'manage_existing',
    });
    if (!guard.allowed) return NextResponse.json(guard.denial, { status: guard.status });

    const supabase = createServiceClient();

    // Validate order belongs to business
    const { data: order, error: orderError } = await supabase
      .from('orders')
      .select('id, reference_code, delivery_phone, business_id, status, payment_due')
      .eq('id', orderId)
      .eq('business_id', businessId)
      .single();

    if (orderError || !order) {
      return NextResponse.json({ error: 'Order not found' }, { status: 404 });
    }

    // Pay on delivery (M606): an unpaid pay-at-the-door order moves only through its delivery actions.
    if (isUnpaidPayOnDelivery(order)) {
      return NextResponse.json({ error: POD_STATUS_REFUSED_MESSAGE, code: 'pay_on_delivery' }, { status: 409 });
    }

    // Update order with tracking info and set status to shipped
    const { error: updateError } = await supabase
      .from('orders')
      .update({
        shipping_carrier: shippingCarrier || null,
        tracking_number: trackingNumber || null,
        status: 'shipped',
        shipped_at: new Date().toISOString(),
      })
      .eq('id', orderId)
      .eq('business_id', businessId);

    // Nothing is sent unless the order was actually marked shipped. The database guard
    // (orders_pod_status_guard_606) also refuses an order that became pay-on-delivery in between.
    if (updateError) {
      if (isWaaiioDeliveryRefusal(updateError)) {
        return NextResponse.json({ error: WDJ_COPY.deliveredByWaaiio, code: 'waaiio_delivery' }, { status: 409 });
      }
      if (updateError.message?.includes('pod_status_locked')) {
        return NextResponse.json({ error: POD_STATUS_REFUSED_MESSAGE, code: 'pay_on_delivery' }, { status: 409 });
      }
      // L4 (S25/F23): a cancelled order with an unresolved late payment is not reopened.
      const lateRefused = reopenRefusal(updateError);
      if (lateRefused) return NextResponse.json({ error: lateRefused, code: 'late_payment' }, { status: 409 });
      logger.error('[TRACKING] Order update failed:', updateError);
      return NextResponse.json({ error: 'Could not update the order' }, { status: 500 });
    }

    // Fetch business name
    const { data: biz } = await supabase
      .from('businesses')
      .select('name')
      .eq('id', businessId)
      .single();
    const bizName = biz?.name || 'your store';

    // Send WhatsApp notification to customer
    if (order.delivery_phone) {
      try {
        const resolver = new ChannelResolver(supabase);
        const resolved = await resolver.resolveByBusinessId(businessId);
        if (!resolved?.sender) {
          logger.warn('[TRACKING] No messaging channel configured for business', businessId);
          return NextResponse.json({ success: true });
        }
        const sender = resolved.sender;

        const phone = order.delivery_phone.startsWith('+')
          ? order.delivery_phone.slice(1)
          : order.delivery_phone;

        let message = `Your order *${order.reference_code}* from *${bizName}* has been shipped!`;
        if (shippingCarrier) {
          message += `\n\nCarrier: ${shippingCarrier}`;
        }
        if (trackingNumber) {
          message += `\nTracking: ${trackingNumber}`;
        }

        // Try template first (works outside 24h)
        let sent = false;
        if (sender.sendTemplate) {
          try {
            const tmplResult = await sender.sendTemplate({ to: phone, templateName: 'order_status_update', templateParams: [order.reference_code, 'shipped'] });
            sent = tmplResult.success !== false;
          } catch { /* template failed */ }
        }
        if (!sent) await sender.sendText({ to: phone, text: message });
      } catch (err) {
        logger.error('[TRACKING] WhatsApp notification error:', err);
      }
    }

    return NextResponse.json({ success: true });
  } catch (error) {
    logger.error('[TRACKING] Error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
