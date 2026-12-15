import type { SupabaseClient } from '@supabase/supabase-js';
import { logger } from '@/lib/logger';
import { fireAutomationEvent } from './fire-event';

/**
 * Sequences "After Payment" for a paid order, once per order.
 *
 * Stage 2 can run more than once for one payment (webhook replay, "I've Paid").
 * apply_customer_spend_once reports already_applied=false to exactly one run
 * (order_spend_applications.order_id is UNIQUE), so only that run enrolls.
 * Enrollment only: the process-sequences cron sends the steps. Never throws.
 */
export async function enrollAfterPaymentOnce(
  supabase: SupabaseClient,
  orderId: string,
  spendResult: { applied?: boolean; already_applied?: boolean } | null | undefined,
): Promise<void> {
  if (spendResult?.applied !== true || spendResult.already_applied !== false) return;
  try {
    const { data: order, error } = await supabase
      .from('orders').select('business_id, delivery_phone, reference_code, total_amount').eq('id', orderId).single();
    if (error || !order?.business_id || !order.delivery_phone) return;
    await fireAutomationEvent({
      supabase,
      businessId: order.business_id,
      sequenceEvent: 'after_payment',
      context: {
        customer_phone: order.delivery_phone,
        reference_code: order.reference_code,
        reference_id: orderId,
        total_amount: order.total_amount || 0,
        service_type: 'order',
      },
    });
  } catch (err) {
    logger.error('[AUTOMATION] after_payment enrollment error (non-critical):', err);
  }
}
