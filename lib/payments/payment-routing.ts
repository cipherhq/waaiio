/**
 * How a payment was routed, read from what was stored on that payment.
 * V1 payments: `fee_basis.payment_routing`. Legacy: `metadata.payment_origin`,
 * then `metadata.byo` / `metadata.connect`.
 *
 * Shared by process-success (is_direct_transfer on the fee row) and the admin
 * payment panel's "who holds the money" label, so the two can never drift.
 * Never decided from the shop's current payout setting.
 */
export type PaymentRouting = 'platform' | 'byo' | 'connect';

export function derivePaymentRouting(payment: { fee_basis?: unknown; metadata?: unknown }): PaymentRouting | undefined {
  let paymentRouting: PaymentRouting | undefined;
  if (payment.fee_basis) {
    const routing = (payment.fee_basis as { payment_routing?: string }).payment_routing;
    if (routing === 'byo' || routing === 'connect' || routing === 'platform') {
      paymentRouting = routing;
    }
  }
  if (!paymentRouting && payment.metadata) {
    const meta = payment.metadata as Record<string, unknown>;
    const origin = meta.payment_origin as string | undefined;
    if (origin === 'byo' || origin === 'connect') paymentRouting = origin;
    else if (meta.byo === true) paymentRouting = 'byo';
    else if (meta.connect === true) paymentRouting = 'connect';
  }
  return paymentRouting;
}
