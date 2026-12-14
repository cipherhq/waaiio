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
