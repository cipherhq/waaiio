/**
 * How a donation was paid, for the shop and admin donation lists
 * (Owner 2026-12-06, option A): "Bank transfer" or "Online payment".
 * A donation with no linked payment shows "—".
 *
 * Read from the donation's linked payment: a merchant-confirmed bank transfer
 * is recorded with payment_method 'bank_transfer' and gateway 'direct'; any
 * other recorded gateway (Paystack, Stripe, ...) is an online payment.
 */
export const PAID_BY_COLUMN_TITLE = 'Paid by';

export type PaidByLabel = 'Bank transfer' | 'Online payment' | '—';

export function paidByLabel(payment: { payment_method?: string | null; gateway?: string | null } | null | undefined): PaidByLabel {
  if (!payment) return '—';
  if (payment.payment_method === 'bank_transfer' || payment.gateway === 'direct') return 'Bank transfer';
  if (payment.gateway) return 'Online payment';
  return '—';
}
