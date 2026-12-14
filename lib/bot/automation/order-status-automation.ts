import type { SupabaseClient } from '@supabase/supabase-js';
import { ChannelResolver } from '@/lib/channels/channel-resolver';
import { logger } from '@/lib/logger';
import { fireAutomationEvent } from './fire-event';

/** Order status → [Rules trigger, Sequences trigger]. Only these statuses fire automation. */
export const ORDER_STATUS_AUTOMATION: Record<string, { ruleEvent: string; sequenceEvent?: string }> = {
  delivered: { ruleEvent: 'order_delivered' },
  cancelled: { ruleEvent: 'order_cancelled', sequenceEvent: 'after_cancellation' },
};

/**
 * Fire Rules/Sequences for orders the shop just moved to `status` from the
 * dashboard. The caller passes only orders whose status this request really
 * changed. Never throws.
 */
export async function fireOrderStatusAutomation(
  supabase: SupabaseClient,
  businessId: string,
  businessName: string,
  status: string,
  orders: Array<{ id: string; reference_code: string | null; delivery_phone: string | null; total_amount?: number | null }>,
): Promise<void> {
  const events = ORDER_STATUS_AUTOMATION[status];
  if (!events || orders.length === 0) return;
  try {
    const resolved = await new ChannelResolver(supabase).resolveByBusinessId(businessId);
    const sendMessage = resolved?.sender
      ? async (to: string, text: string) => { await resolved.sender.sendText({ to, text }); }
      : undefined;
    for (const order of orders) {
      await fireAutomationEvent({
        supabase,
        businessId,
        ruleEvent: events.ruleEvent,
        sequenceEvent: events.sequenceEvent,
        context: {
          customer_phone: order.delivery_phone || undefined,
          business_name: businessName,
          reference_code: order.reference_code || '',
          reference_id: order.id,
          total_amount: order.total_amount || 0,
          service_type: 'order',
        },
        sendMessage,
      });
    }
  } catch (err) {
    logger.error('[ORDER-STATUS] Automation error:', err);
  }
}

/**
 * Owner decision 2026-12-14 (Q3): "Order Cancelled" and "After Cancellation"
 * fire only when a person cancels. This is the customer's own cancel in chat.
 * Fires only when cancel_order_immediate reports cancelled=true, so a repeat
 * (already cancelled, or paid) fires nothing. Automatic expiry and navigation
 * clean-up never call this. Never throws.
 */
export async function fireCustomerOrderCancelled(
  supabase: SupabaseClient,
  businessId: string,
  businessName: string,
  orderId: string,
  rpcResult: { cancelled?: boolean } | null | undefined,
  sendMessage?: (phone: string, text: string) => Promise<void>,
): Promise<void> {
  if (rpcResult?.cancelled !== true) return;
  try {
    const { data: order, error } = await supabase
      .from('orders').select('id, reference_code, delivery_phone, total_amount')
      .eq('id', orderId).eq('business_id', businessId).maybeSingle();
    if (error || !order) return;
    const events = ORDER_STATUS_AUTOMATION.cancelled;
    await fireAutomationEvent({
      supabase,
      businessId,
      ruleEvent: events.ruleEvent,
      sequenceEvent: events.sequenceEvent,
      context: {
        customer_phone: order.delivery_phone || undefined,
        business_name: businessName,
        reference_code: order.reference_code || '',
        reference_id: order.id,
        total_amount: order.total_amount || 0,
        service_type: 'order',
      },
      sendMessage,
    });
  } catch (err) {
    logger.error('[ORDER-CANCEL] Automation error:', err);
  }
}
