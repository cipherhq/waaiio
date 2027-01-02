import type { SupabaseClient } from '@supabase/supabase-js';
import * as Sentry from '@sentry/nextjs';
import { logger } from '@/lib/logger';

/**
 * #1712 (Owner 2026-12-31, "Fix it"): when a shop confirms a bank-transfer ticket payment and the
 * booking is confirmed, the customer gets the same confirmation as a card payment: tickets
 * created and sent, then the receipt. #1813 (Owner 2027-01-02): the same for every kind with a
 * linked booking, stay, campaign donation or invoice: that kind's card confirmation, in the
 * customer's language, then the next-steps menu. It goes through the shared Stage 3
 * (sendProactiveConfirmation), whose payment-level claim sends it at most once. The caller then
 * sends no notice of its own.
 */
export async function confirmDirectTicketPayment(supabase: SupabaseClient, paymentId: string, logPrefix: string): Promise<string> {
  try {
    const { resumeDirectNonOrderConfirmation } = await import('@/lib/payments/authority');
    const { sendProactiveConfirmation } = await import('@/lib/payments/send-confirmation');
    const lifecycle = await resumeDirectNonOrderConfirmation(supabase, paymentId,
      (sb, pay, opts) => sendProactiveConfirmation(sb, pay, { logPrefix, exactEntityFamily: opts?.exactEntityFamily,
        // Owner 2027-01-02: the shop just confirmed this transfer itself, so no owner alert.
        skipOwnerAlerts: true }));
    if (lifecycle.status !== 'completed' && lifecycle.status !== 'already_completed') {
      logger.error(`${logPrefix} Transfer confirmation for payment ${paymentId} ended ${lifecycle.status}: ${lifecycle.reason}`);
      Sentry.captureException(new Error(`Bank-transfer confirmation ${lifecycle.status}: ${lifecycle.reason}`), {
        tags: { component: 'transfer-tickets', operation: 'stage3' }, extra: { paymentId },
      });
    }
    return lifecycle.status;
  } catch (err) {
    logger.error(`${logPrefix} Transfer confirmation error for payment ${paymentId}:`, err);
    Sentry.captureException(err, { tags: { component: 'transfer-tickets', operation: 'stage3' }, extra: { paymentId } });
    return 'error';
  }
}
