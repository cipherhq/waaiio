/**
 * Refunds started or approved while a provider refund or dispute is open on the
 * same payment (chargeback pickup F17 / F17a, Owner B/F 2026-12-28).
 *
 * The table is service_role only, so it is always read with the service client,
 * whoever started the refund. A failed read refuses: a refund never goes out
 * because the check could not run.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

/** F17, admin caller. */
export const OUTSIDE_EVENT_OPEN_ADMIN = 'A provider refund or dispute is already open on this payment. Resolve it in Provider refunds & disputes first.';
/** F17, merchant caller (refund and its preview). */
export const OUTSIDE_EVENT_OPEN_MERCHANT = 'Waaiio is reviewing a bank dispute or provider refund on this payment. Contact support before refunding.';
/** F17a, approving a waiting refund. */
export const OUTSIDE_EVENT_OPEN_APPROVE = "Can't approve: a provider refund or dispute arrived on this payment. Decline this refund. The shop can ask again once the dispute is resolved.";
/** The check itself could not run: nothing was sent. */
export const OUTSIDE_EVENT_CHECK_FAILED = 'The refund could not be checked right now. Please try again.';

/**
 * 'open' when the payment has an outside event in one of the given states,
 * 'none' when it has not, 'error' when the read failed (the caller refuses).
 * F17 passes ['reported'] only: a `deferred` event may be the active refund's own
 * early webhook, and blocking it would refuse that refund's retry. F17a passes
 * ['reported', 'deferred']: a waiting refund has sent nothing, so no event is its own.
 */
export async function outsideEventOpen(service: SupabaseClient, paymentId: string, states: readonly string[]): Promise<'open' | 'none' | 'error'> {
  try {
    const { data, error } = await service.from('outside_refund_events').select('id')
      .eq('payment_id', paymentId).in('state', [...states]).limit(1);
    if (error || !Array.isArray(data)) return 'error';
    return data.length > 0 ? 'open' : 'none';
  } catch {
    return 'error';
  }
}
