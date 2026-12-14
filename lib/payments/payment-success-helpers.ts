/**
 * Payment Success Helpers — production orchestration used by payment-success page.
 *
 * These helpers own the boundary between the payment-success page and the
 * canonical Payment Authority (reconcilePayment). Tests import these same
 * helpers to prove the production orchestration behavior.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { ReconciliationResult, ReconciliationSource } from './reconcile';
import type { LateReason } from './late-payment-words';
import { returnPageTab, resolvedReturnPage } from './late-payment-words';
import { resolvePaymentFromRef } from './payment-success-resolver';

export interface ReconcileConfirmationResult {
  confirmed: boolean;
  /**
   * F17: set when the payment landed on a closed/under-review order (late payment
   * part 3). Only `late` and `payment_review` change the page; `internal_review`
   * leaves it unchanged, so it is never surfaced here.
   */
  late?: { kind: 'late' | 'payment_review'; reason: LateReason; createdAt: string; resolved?: boolean };
}

/**
 * Reconcile a resolved payment through the canonical Payment Authority and
 * map the lifecycle result to a confirmed/not-confirmed state.
 *
 * This is the single production boundary between the payment-success page
 * and reconcilePayment. It:
 * - calls reconcilePayment exactly once with 'payment_success' source
 * - maps completed/already_completed/not_deliverable → confirmed
 * - never treats payment.status='success' as sufficient authority
 * - all other lifecycle statuses → not confirmed
 */
export async function reconcileAndConfirm(
  supabase: SupabaseClient,
  paymentId: string,
  reconcilePayment: (supabase: SupabaseClient, paymentId: string, source: ReconciliationSource) => Promise<ReconciliationResult>,
): Promise<ReconcileConfirmationResult> {
  const result = await reconcilePayment(supabase, paymentId, 'payment_success');

  let confirmed = false;
  if (result.lifecycle?.status === 'completed' || result.lifecycle?.status === 'already_completed') {
    confirmed = true;
  } else if (result.lifecycle?.status === 'not_deliverable') {
    // Business state is finalized but no delivery channel
    confirmed = true;
  }
  // Do NOT fall back to payment.status='success' as "confirmed"
  // Stage 1 (provider-paid) is not Stage 2/3 (business-finalized + customer-confirmed)

  // F17: a payment that landed on a closed/under-review order shows LW3/LW18 instead
  // of "Payment Received!". internal_review leaves the page unchanged.
  let late: ReconcileConfirmationResult['late'];
  if (!confirmed && result.lifecycle?.status === 'late_payment') {
    const kind = result.lifecycle.latePayment?.kind;
    if (kind === 'late' || kind === 'payment_review') {
      const { data } = await supabase
        .from('late_payments')
        .select('reason, created_at, state')
        .eq('payment_id', paymentId)
        .maybeSingle();
      // L4 (LW3d): a case that was refunded or closed by hand shows "settled".
      if (data) {
        late = {
          kind, reason: data.reason as LateReason, createdAt: data.created_at as string,
          resolved: data.state === 'refunded' || data.state === 'closed_by_hand',
        };
      }
    }
  }

  return { confirmed, ...(late ? { late } : {}) };
}

/**
 * F17: the browser tab title for the return page when the payment is late / under
 * review, or null when the page is unchanged. Read-only; used by generateMetadata,
 * which has only the `ref`. Reads the existing late record (L1/L2 wrote it); never
 * reconciles (no side effects in metadata generation).
 */
export async function lateReturnTab(supabase: SupabaseClient, ref: string): Promise<string | null> {
  try {
    const { payment } = await resolvePaymentFromRef(supabase, ref);
    if (!payment) return null;
    const { data } = await supabase
      .from('late_payments')
      .select('kind, reason, state')
      .eq('payment_id', payment.id)
      .maybeSingle();
    if (!data || (data.kind !== 'late' && data.kind !== 'payment_review')) return null;
    if (data.state === 'refunded' || data.state === 'closed_by_hand') return resolvedReturnPage('').tab;
    return returnPageTab(data.kind as 'late' | 'payment_review', data.reason as LateReason);
  } catch {
    return null;
  }
}

/**
 * Determine the confirmation message for the payment-success page.
 * Entity-neutral: does not mention "booking" for non-booking payments.
 */
export function getConfirmationMessage(confirmed: boolean, isWebChannel: boolean): string {
  if (!confirmed) {
    return isWebChannel
      ? 'Thank you! Your confirmation will arrive in your email shortly.'
      : 'Thank you! Your confirmation will arrive on WhatsApp shortly.';
  } else if (isWebChannel) {
    return 'Your payment is confirmed. Confirmation sent to your email.';
  } else {
    return 'Your payment is confirmed. Check WhatsApp for your confirmation details.';
  }
}
