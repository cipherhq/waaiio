import type { SupabaseClient } from '@supabase/supabase-js';
import { logger } from '@/lib/logger';
import { fireAutomationEvent } from './fire-event';

/**
 * Same "returning customer" definition the welcome-back greeting uses
 * (getCustomerHistory in lib/bot/customer-intelligence.ts): at least one
 * confirmed/completed booking or one confirmed/ready/delivered order at this shop.
 *
 * Unlike getCustomerHistory this fails closed: a read error returns null, so a
 * returning customer is never mistaken for a first visit.
 */
export async function customerHasPastOrdersOrBookings(
  supabase: SupabaseClient,
  phone: string,
  businessId: string,
): Promise<boolean | null> {
  const digits = phone.replace(/^\+/, '');
  const variants = [digits, `+${digits}`];
  const [bookings, orders] = await Promise.all([
    supabase.from('bookings').select('id').eq('business_id', businessId)
      .in('guest_phone', variants).in('status', ['completed', 'confirmed']).limit(1),
    supabase.from('orders').select('id').eq('business_id', businessId)
      .in('delivery_phone', variants).in('status', ['confirmed', 'delivered', 'ready']).limit(1),
  ]);
  if (bookings.error || orders.error) return null;
  return (bookings.data?.length ?? 0) > 0 || (orders.data?.length ?? 0) > 0;
}

/**
 * Rules "Customer First Visit" / "Customer Return Visit" and Sequences
 * "After Signup" (Owner decision 2026-12-14, Q1). The bot calls this once,
 * when a customer starts a new conversation with a shop (a new bot session).
 *   - no past orders or bookings -> customer_first_visit + after_signup
 *   - past orders or bookings    -> customer_return_visit
 * Never throws.
 */
export async function fireVisitAutomation(params: {
  supabase: SupabaseClient;
  businessId: string;
  businessName: string;
  customerPhone: string;
  sendMessage: (phone: string, text: string) => Promise<void>;
}): Promise<void> {
  const { supabase, businessId, businessName, customerPhone, sendMessage } = params;
  try {
    const returning = await customerHasPastOrdersOrBookings(supabase, customerPhone, businessId);
    if (returning === null) {
      logger.warn('[AUTOMATION] Visit automation skipped: history read failed', { businessId });
      return;
    }
    await fireAutomationEvent({
      supabase,
      businessId,
      ruleEvent: returning ? 'customer_return_visit' : 'customer_first_visit',
      sequenceEvent: returning ? undefined : 'after_signup',
      context: { customer_phone: customerPhone, business_name: businessName },
      sendMessage,
    });
  } catch (err) {
    logger.error('[AUTOMATION] Visit automation error (non-critical):', err);
  }
}
