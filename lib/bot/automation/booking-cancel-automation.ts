import type { SupabaseClient } from '@supabase/supabase-js';
import { logger } from '@/lib/logger';
import { fireAutomationEvent } from './fire-event';

/**
 * Rules "Booking Cancelled" + Sequences "After Cancellation" for a customer who
 * cancels an unpaid booking at the payment step in chat (Owner Q3: only a person
 * cancelling fires). `cancelled` must be true only for the request whose guarded
 * update really moved the booking to 'cancelled', so a repeat tap fires nothing.
 * The booking is read scoped to the shop. Never throws.
 */
export async function fireCustomerBookingCancelled(
  supabase: SupabaseClient,
  businessId: string,
  businessName: string,
  bookingId: string,
  cancelled: boolean,
  sendMessage: (to: string, text: string) => Promise<void>,
): Promise<void> {
  if (!cancelled) return;
  try {
    const { data: booking, error } = await supabase.from('bookings')
      .select('id, guest_phone, guest_name, reference_code, date, time, total_amount, services:service_id(name)')
      .eq('id', bookingId).eq('business_id', businessId).maybeSingle();
    if (error || !booking?.guest_phone) return;
    await fireAutomationEvent({
      supabase,
      businessId,
      ruleEvent: 'booking_cancelled',
      sequenceEvent: 'after_cancellation',
      context: {
        customer_phone: booking.guest_phone,
        customer_name: booking.guest_name || '',
        business_name: businessName,
        service_name: (booking.services as unknown as { name: string } | null)?.name || '',
        reference_code: booking.reference_code || '',
        reference_id: booking.id,
        service_type: 'booking',
        date: booking.date || '',
        time: booking.time || '',
        total_amount: booking.total_amount || 0,
      },
      sendMessage,
    });
  } catch (err) {
    logger.error('[AUTOMATION] customer booking cancel automation error (non-critical):', err);
  }
}

/**
 * The customer typed "cancel" and the flow clean-up really cancelled their pending
 * order and/or booking (report from safeFlowCleanup). Fires Order Cancelled /
 * Booking Cancelled + After Cancellation for each, once: the cancel RPCs report
 * cancelled=true to one call only. Never throws.
 */
export async function firePersonCancelAutomation(
  supabase: SupabaseClient,
  businessId: string,
  businessName: string,
  report: { cancelledOrderId?: string; cancelledBookingId?: string },
  sendMessage: (to: string, text: string) => Promise<void>,
): Promise<void> {
  try {
    if (report.cancelledOrderId) {
      const { fireCustomerOrderCancelled } = await import('./order-status-automation');
      await fireCustomerOrderCancelled(supabase, businessId, businessName, report.cancelledOrderId, { cancelled: true }, sendMessage);
    }
    if (report.cancelledBookingId) {
      await fireCustomerBookingCancelled(supabase, businessId, businessName, report.cancelledBookingId, true, sendMessage);
    }
  } catch (err) {
    logger.error('[AUTOMATION] typed-cancel automation error (non-critical):', err);
  }
}
