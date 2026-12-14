import type { SupabaseClient } from '@supabase/supabase-js';
import { logger } from '@/lib/logger';
import { fireAutomationEvent } from './fire-event';
import { proactiveRuleSender } from './proactive-sender';

/**
 * Rules "Payment Failed" (Owner decision 2026-12-14, Q2).
 *
 * The caller invokes this only on the payment's FIRST transition into
 * 'failed' (its own guarded update returned the row), for a declined, denied
 * or expired customer payment. Never for an amount mismatch, and never for a
 * Waaiio subscription invoice. Only an order or booking payment fires; any
 * other payment (subscriptions, invoices, giving, reservations) is ignored.
 *
 * A stale attempt never fires: the order or booking must still be awaiting payment
 * (status 'pending') and must have no successful payment (e.g. the customer used a
 * new link and paid, then the old Stripe session expired a day later).
 *
 * Messages use the proactive sender (STOP opt-out + 24-hour window, both fail
 * closed) and the rules engine's suspension block. Never throws, so it can never
 * change the webhook's result.
 */
export async function firePaymentFailedAutomation(
  supabase: SupabaseClient,
  paymentId: string,
  reason: string,
): Promise<void> {
  try {
    const { data: payment, error } = await supabase
      .from('payments')
      .select('id, business_id, order_id, booking_id, amount')
      .eq('id', paymentId)
      .maybeSingle();
    if (error || !payment?.business_id) return;

    let customerPhone: string | null = null;
    let referenceCode = '';
    let serviceType: 'order' | 'booking';
    let referenceId: string;
    if (payment.order_id) {
      const { data: order } = await supabase.from('orders')
        .select('id, status, reference_code, delivery_phone').eq('id', payment.order_id).eq('business_id', payment.business_id).maybeSingle();
      if (!order || order.status !== 'pending') return;
      customerPhone = order.delivery_phone;
      referenceCode = order.reference_code || '';
      serviceType = 'order';
      referenceId = order.id;
    } else if (payment.booking_id) {
      const { data: booking } = await supabase.from('bookings')
        .select('id, status, reference_code, guest_phone').eq('id', payment.booking_id).eq('business_id', payment.business_id).maybeSingle();
      if (!booking || booking.status !== 'pending') return;
      customerPhone = booking.guest_phone;
      referenceCode = booking.reference_code || '';
      serviceType = 'booking';
      referenceId = booking.id;
    } else {
      return; // not a customer order or booking payment
    }
    if (!customerPhone) return;
    // Paid through another attempt? Fail closed: on a read error, nothing fires.
    const { data: paid, error: paidErr } = await supabase.from('payments').select('id')
      .eq(serviceType === 'order' ? 'order_id' : 'booking_id', referenceId)
      .eq('status', 'success').limit(1);
    if (paidErr || !paid || paid.length > 0) return;

    await fireAutomationEvent({
      supabase,
      businessId: payment.business_id,
      ruleEvent: 'payment_failed',
      context: {
        customer_phone: customerPhone,
        reference_code: referenceCode,
        reference_id: referenceId,
        service_type: serviceType,
        total_amount: payment.amount || 0,
        failure_reason: reason,
      },
      sendMessage: proactiveRuleSender(supabase, payment.business_id),
    });
  } catch (err) {
    logger.error('[AUTOMATION] payment_failed automation error (non-critical):', err);
  }
}

/**
 * Fire "Payment Failed" for each payment id the caller's guarded update just moved
 * into 'failed'. Never throws (each id is handled by firePaymentFailedAutomation).
 */
export async function firePaymentFailedOnce(
  supabase: SupabaseClient,
  paymentIds: string[],
  reason: string,
): Promise<void> {
  for (const id of paymentIds) await firePaymentFailedAutomation(supabase, id, reason);
}

/**
 * For webhooks whose existing failure update is unconditional (Stripe expired,
 * PayPal denied, Square FAILED): run a guarded twin of that update FIRST, which
 * moves only rows not yet 'failed' and reports them. The caller's existing update
 * then runs unchanged, so the rows end exactly as before; the twin only tells us
 * which rows entered 'failed' for the first time. Throws nothing; on a read or
 * write error it returns [] (no automation, payment processing untouched).
 */
export async function markFirstFailed(
  build: () => PromiseLike<{ data: Array<{ id: string }> | null; error: unknown }>,
): Promise<string[]> {
  try {
    const { data, error } = await build();
    if (error || !data) return [];
    return data.map(r => r.id);
  } catch {
    return [];
  }
}
