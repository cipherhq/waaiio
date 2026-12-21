import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { requireCapability } from '@/lib/capabilities/api-guard';
import { prepareOrderStatusNotice, revalidateOrderStatusNotice, tryOrderStatusTemplate, canSendOrderStatusText } from '@/lib/channels/order-status-template';
import { authenticateRequest } from '@/lib/api-auth';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';
import { sendOrEmail, findCustomerEmail } from '@/lib/channels/send-or-email';
import { businessNotificationEmail } from '@/lib/email/templates';
import { isUnpaidPayOnDelivery, POD_STATUS_REFUSED_MESSAGE } from '@/lib/orders/pay-on-delivery';
import { dispatchAfterReady } from '@/lib/rider-dispatch/ready';
import { reopenRefusal } from '@/lib/payments/late-payment-words';
import { isWaaiioDeliveryRefusal, waaiioDeliveryRefusalMessage } from '@/lib/waaiio-delivery/jobs/copy';
import { fireOrderStatusAutomation } from '@/lib/bot/automation/order-status-automation';

const STATUS_MESSAGES: Record<string, string> = {
  processing: 'Your order *{ref}* from *{biz}* is now being prepared.',
  shipped: 'Your order *{ref}* from *{biz}* has been shipped! It\'s on its way.',
  ready: 'Your order *{ref}* from *{biz}* is ready for pickup!',
  delivered: 'Your order *{ref}* from *{biz}* has been delivered. Thank you for your purchase!',
  cancelled: 'Your order *{ref}* from *{biz}* has been cancelled. If you have questions, please reach out.',
};

export async function POST(request: NextRequest) {
  try {
    const rateLimit = await rateLimitResponseAsync(getRateLimitKey(request, 'order-status'), 30, 60_000);
    if (rateLimit) return rateLimit;

    const body = await request.json();
    const auth = await authenticateRequest(request, { requireBusinessOwnership: true, body });
    if (auth instanceof NextResponse) return auth;

    const { orderId, businessId, status } = body;

    if (!orderId || !businessId || !status) {
      return NextResponse.json({ error: 'orderId, businessId, and status required' }, { status: 400 });
    }

    const validStatuses = ['pending', 'confirmed', 'processing', 'ready', 'shipped', 'delivered', 'cancelled'];
    if (!validStatuses.includes(status)) {
      return NextResponse.json({ error: `Invalid status. Must be one of: ${validStatuses.join(', ')}` }, { status: 400 });
    }

    // ── Capability enforcement: ordering/manage_existing ──
    const authSupabase = await createClient();
    const supabase = createServiceClient();
    const guard = await requireCapability(authSupabase, supabase, {
      businessId, userId: auth.user.id, capability: 'ordering', action: 'manage_existing',
    });
    if (!guard.allowed) {
      return NextResponse.json(guard.denial, { status: guard.status });
    }

    // Validate order belongs to business
    const { data: order, error: orderError } = await supabase
      .from('orders')
      .select('id, reference_code, delivery_phone, business_id, status, payment_due, total_amount')
      .eq('id', orderId)
      .eq('business_id', businessId)
      .single();

    if (orderError || !order) {
      return NextResponse.json({ error: 'Order not found' }, { status: 404 });
    }

    // Pay on delivery (M606): an unpaid pay-at-the-door order moves only through its delivery actions.
    if (isUnpaidPayOnDelivery(order) && order.status !== status) {
      return NextResponse.json({ error: POD_STATUS_REFUSED_MESSAGE, code: 'pay_on_delivery' }, { status: 409 });
    }

    // Don't update if same status
    if (order.status === status) {
      return NextResponse.json({ success: true, notified: false });
    }

    // Update order status. The status guard returns the row only to the request
    // that really changed it, so automation below fires once per change.
    const { data: changedRows, error: updateError } = await supabase
      .from('orders')
      .update({ status })
      .eq('id', orderId)
      .neq('status', status)
      .select('id');
    // W-D24 (M617): Waaiio delivers this order; the shop can't mark it shipped or delivered, or cancel it after pickup.
    if (isWaaiioDeliveryRefusal(updateError)) {
      return NextResponse.json({ error: waaiioDeliveryRefusalMessage(updateError), code: 'waaiio_delivery' }, { status: 409 });
    }
    // L4 (S25/F23): a cancelled order with an unresolved late payment cannot be reopened
    // (M622 trigger); the shop gets LW13 / LW13r and the customer gets no message.
    if (updateError) {
      const refused = reopenRefusal(updateError);
      if (refused) return NextResponse.json({ error: refused, code: 'late_payment' }, { status: 409 });
      logger.error('[ORDER-STATUS] Status update failed', { orderId, code: updateError.code });
      return NextResponse.json({ error: 'Could not update the order. Please try again.' }, { status: 500 });
    }

    // A concurrent same-status transition won the write. Only the request that
    // changed the row may notify the customer or dispatch status automation.
    if (!changedRows?.length) return NextResponse.json({ success: true, notified: false });

    // Fetch business name for notification
    const { data: biz } = await supabase
      .from('businesses')
      .select('name')
      .eq('id', businessId)
      .single();
    const bizName = biz?.name || 'your store';

    // Rules "Order Delivered" / "Order Cancelled" + Sequences "After Cancellation",
    // only for the request that really changed the status. Runs after the customer's
    // own status text, so a rule message never arrives before it.
    const respond = async (body: { success: true; notified: boolean }) => {
      if (changedRows && changedRows.length > 0) {
        await fireOrderStatusAutomation(supabase, businessId, bizName, status, [order]);
      }
      return NextResponse.json(body);
    };

    // Rider dispatch (F39): Ready releases the delivery job; an order with a live job gets no "ready for pickup" text.
    if (status === 'ready' && (await dispatchAfterReady(supabase, businessId, [orderId])).has(orderId)) {
      return respond({ success: true, notified: false });
    }

    // Send WhatsApp notification to customer
    let notified = false;
    const messageTemplate = STATUS_MESSAGES[status];
    if (order.delivery_phone && messageTemplate) {
      try {
        const prepared = await prepareOrderStatusNotice(supabase, { businessId, orderId, status,
          expectedPhone: order.delivery_phone, expectedReference: order.reference_code });
        if (!prepared) {
          logger.warn('[ORDER-STATUS] No messaging channel configured for business', businessId);
          return respond({ success: true, notified: false });
        }
        const { sender, phone } = prepared;

        const message = messageTemplate.replace('{ref}', order.reference_code).replace('{biz}', prepared.businessName);
        const templateOutcome = await tryOrderStatusTemplate(prepared);
        notified = templateOutcome === 'accepted';
        if (!notified) {
          const customerEmail = await findCustomerEmail(supabase, phone, businessId);
          let emailOpt: { address: string; subject: string; html: string } | null = null;
          if (customerEmail) {
            const tmpl = businessNotificationEmail({
              businessName: bizName,
              title: 'Order Status Update',
              message,
              details: { 'Order Reference': order.reference_code, Status: status },
            });
            emailOpt = { address: customerEmail, subject: tmpl.subject, html: tmpl.html };
          }

          const allowText = templateOutcome === 'text_allowed' && await canSendOrderStatusText(supabase, prepared);
          const fallback = await sendOrEmail({
            supabase,
            sender,
            to: phone,
            text: message,
            email: emailOpt,
            businessName: bizName,
            alwaysEmail: true,
            messageCategory: 'service',
            strictAcceptance: {
              sendWhatsApp: allowText,
              beforeEmail: async () => !!customerEmail && await findCustomerEmail(supabase, phone, businessId) === customerEmail
                && await revalidateOrderStatusNotice(supabase, prepared),
            },
          });
          notified = fallback.whatsapp === 'sent' || fallback.email === 'sent';
        }
      } catch (err) {
        logger.error('[ORDER-STATUS] WhatsApp notification error:', err);
      }
    }

    return respond({ success: true, notified });
  } catch (error) {
    logger.error('[ORDER-STATUS] Error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
