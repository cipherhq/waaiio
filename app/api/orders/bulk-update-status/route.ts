import { NextResponse, after, type NextRequest } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { createClient } from '@/lib/supabase/server';
import { requireCapability } from '@/lib/capabilities/api-guard';
import { ChannelResolver } from '@/lib/channels/channel-resolver';
import { authenticateRequest } from '@/lib/api-auth';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';
import { isUnpaidPayOnDelivery, POD_STATUS_REFUSED_MESSAGE } from '@/lib/orders/pay-on-delivery';
import { dispatchAfterReady } from '@/lib/rider-dispatch/ready';
import { reopenRefusal, reopenRefusedText } from '@/lib/payments/late-payment-words';
import { isWaaiioDeliveryRefusal, waaiioDeliveryRefusalMessage } from '@/lib/waaiio-delivery/jobs/copy';
import { fireOrderStatusAutomation } from '@/lib/bot/automation/order-status-automation';

const STATUS_MESSAGES: Record<string, string> = {
  processing: 'Your order *{ref}* from *{biz}* is now being prepared.',
  shipped: 'Your order *{ref}* from *{biz}* has been shipped! It\'s on its way.',
  ready: 'Your order *{ref}* from *{biz}* is ready for pickup!',
  delivered: 'Your order *{ref}* from *{biz}* has been delivered. Thank you for your purchase!',
  cancelled: 'Your order *{ref}* from *{biz}* has been cancelled. If you have questions, please reach out.',
};

export const maxDuration = 60;
/** Rule automation must finish inside maxDuration, with room to log what it did not reach. */
const AUTOMATION_BUDGET_MS = 50_000;

export async function POST(request: NextRequest) {
  const startedAt = Date.now();
  try {
    const rateLimit = await rateLimitResponseAsync(getRateLimitKey(request, 'order-bulk-status'), 10, 60_000);
    if (rateLimit) return rateLimit;

    const body = await request.json();
    const auth = await authenticateRequest(request, { requireBusinessOwnership: true, body });
    if (auth instanceof NextResponse) return auth;

    const { orderIds, businessId, status } = body;

    if (!Array.isArray(orderIds) || orderIds.length === 0 || orderIds.length > 50) {
      return NextResponse.json({ error: 'orderIds must be an array of 1-50 IDs' }, { status: 400 });
    }
    if (!businessId || !status) {
      return NextResponse.json({ error: 'businessId and status required' }, { status: 400 });
    }

    const validStatuses = ['pending', 'confirmed', 'processing', 'ready', 'shipped', 'delivered', 'cancelled'];
    if (!validStatuses.includes(status)) {
      return NextResponse.json({ error: `Invalid status. Must be one of: ${validStatuses.join(', ')}` }, { status: 400 });
    }

    // ── Capability enforcement: ordering/manage_existing ──
    const authSupabase = await createClient();
    const serviceGuard = createServiceClient();
    const guard = await requireCapability(authSupabase, serviceGuard, {
      businessId, userId: auth.user.id, capability: 'ordering', action: 'manage_existing',
    });
    if (!guard.allowed) return NextResponse.json(guard.denial, { status: guard.status });

    const supabase = createServiceClient();

    // Fetch all orders in one query — validate they belong to this business
    const { data: orders, error: fetchError } = await supabase
      .from('orders')
      .select('id, reference_code, delivery_phone, status, payment_due, total_amount')
      .in('id', orderIds)
      .eq('business_id', businessId);

    if (fetchError || !orders) {
      return NextResponse.json({ error: 'Failed to fetch orders' }, { status: 500 });
    }

    // Filter out orders already in target status
    let toUpdate = orders.filter(o => o.status !== status);
    // L4 (S25/F23): a cancelled order with an unresolved late payment is not reopened.
    // Those orders are skipped and listed (LW13 / LW13r); the M622 trigger is the backstop.
    const refused: { id: string; reference_code: string; message: string }[] = [];
    const cancelledIds = toUpdate.filter(o => o.status === 'cancelled').map(o => o.id);
    if (cancelledIds.length > 0) {
      const { data: held, error: heldError } = await supabase
        .from('late_payments')
        .select('order_id, kind')
        .in('order_id', cancelledIds)
        .in('kind', ['late', 'payment_review'])
        .in('state', ['open', 'refund_started']);
      if (heldError) {
        logger.error('[ORDER-BULK-STATUS] Late payment check failed:', heldError);
        return NextResponse.json({ error: 'Failed to update orders' }, { status: 500 });
      }
      const kindByOrder = new Map<string, string>();
      for (const r of (held ?? []) as { order_id: string; kind: string }[]) {
        if (kindByOrder.get(r.order_id) !== 'late') kindByOrder.set(r.order_id, r.kind);
      }
      for (const o of toUpdate) {
        const kind = kindByOrder.get(o.id);
        if (kind) refused.push({ id: o.id, reference_code: o.reference_code, message: reopenRefusedText(kind === 'payment_review' ? 'payment_review' : 'late') });
      }
      toUpdate = toUpdate.filter(o => !kindByOrder.has(o.id));
    }
    // Pay on delivery (M606): refuse the whole batch before writing if it holds an unpaid pay-at-the-door order.
    if (toUpdate.some(o => isUnpaidPayOnDelivery(o))) {
      return NextResponse.json({ error: POD_STATUS_REFUSED_MESSAGE, code: 'pay_on_delivery' }, { status: 409 });
    }
    if (toUpdate.length === 0) {
      return NextResponse.json({ success: true, updated: 0, notified: 0, refused });
    }

    // Bulk update all orders in one query (business_id filter for defense-in-depth)
    const updateIds = toUpdate.map(o => o.id);
    // The status guard returns only the rows this request really changed, so
    // automation below fires once per order change.
    const { data: changedRows, error: updateError } = await supabase.from('orders').update({ status })
      .in('id', updateIds).eq('business_id', businessId).neq('status', status).select('id');
    if (isWaaiioDeliveryRefusal(updateError)) {
      // W-D24 (M617): one order of the batch is delivered by Waaiio; nothing in the batch was changed.
      return NextResponse.json({ error: waaiioDeliveryRefusalMessage(updateError), code: 'waaiio_delivery' }, { status: 409 });
    }
    if (updateError) {
      const blocked = reopenRefusal(updateError);
      if (blocked) return NextResponse.json({ error: blocked, code: 'late_payment' }, { status: 409 });
      logger.error('[ORDER-BULK-STATUS] Update failed:', updateError);
      return NextResponse.json({ error: 'Failed to update orders' }, { status: 500 });
    }

    // Send notifications in parallel (best-effort)
    const { data: biz } = await supabase
      .from('businesses').select('name').eq('id', businessId).single();
    const bizName = biz?.name || 'your store';
    const messageTemplate = STATUS_MESSAGES[status];

    // Rules "Order Delivered" / "Order Cancelled" + Sequences "After Cancellation",
    // once per order this request changed. Runs after the customers' status texts,
    // so those go out first and a slow rule never delays them.
    const changedIds = new Set((changedRows || []).map(r => r.id));
    // Bulk can be many orders: the automation runs after the response (after()), so a slow
    // run never delays or fails the request, with a time limit inside maxDuration that logs
    // any orders not reached instead of losing them silently.
    const respond = async (body: { success: true; updated: number; notified: number; refused: typeof refused }) => {
      const work = fireOrderStatusAutomation(supabase, businessId, bizName, status,
        toUpdate.filter(o => changedIds.has(o.id)), startedAt + AUTOMATION_BUDGET_MS);
      try { after(work); } catch { await work; /* outside a request (tests, scripts) */ }
      return NextResponse.json(body);
    };

    // Rider dispatch (F39): Ready releases the delivery jobs; orders with a live job get no "ready for pickup" text.
    const dispatched = status === 'ready' ? await dispatchAfterReady(supabase, businessId, updateIds) : new Set<string>();

    let notified = 0;
    if (messageTemplate) {
      const resolver = new ChannelResolver(supabase);
      const resolved = await resolver.resolveByBusinessId(businessId);
      if (!resolved?.sender) {
        logger.warn('[ORDER-BULK-STATUS] No messaging channel configured for business', businessId);
        return respond({ success: true, updated: toUpdate.length, notified: 0, refused });
      }
      const sender = resolved.sender;

      const notifications = toUpdate
        .filter(o => o.delivery_phone && !dispatched.has(o.id))
        .map(async (order) => {
          const phone = order.delivery_phone!.startsWith('+')
            ? order.delivery_phone!.slice(1)
            : order.delivery_phone!;
          const message = messageTemplate.replace('{ref}', order.reference_code).replace('{biz}', bizName);
          await sender.sendText({ messageCategory: 'service', to: phone, text: message });
        });

      const results = await Promise.allSettled(notifications);
      notified = results.filter(r => r.status === 'fulfilled').length;
    }

    return respond({ success: true, updated: toUpdate.length, notified, refused });
  } catch (error) {
    logger.error('[ORDER-BULK-STATUS] Error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
