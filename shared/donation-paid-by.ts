/**
 * How a donation was paid, for the shop and admin donation lists
 * (Owner 2026-12-06, option A): "Bank transfer" or "Online payment".
 * A donation with no linked payment shows "—".
 *
 * Read from the donation's linked payment's gateway: a merchant-confirmed bank
 * transfer is recorded with gateway 'direct'; any other recorded gateway
 * (Paystack, Stripe, ...) is an online payment. payment_method is not used:
 * gateways store their own channel there, which can also be 'bank_transfer'.
 */
export const PAID_BY_COLUMN_TITLE = 'Paid by';

export type PaidByLabel = 'Bank transfer' | 'Online payment' | '—';

export function paidByLabel(payment: { gateway?: string | null } | null | undefined): PaidByLabel {
  if (!payment?.gateway) return '—';
  return payment.gateway === 'direct' ? 'Bank transfer' : 'Online payment';
}
