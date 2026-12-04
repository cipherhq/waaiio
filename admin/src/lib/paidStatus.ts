/**
 * Part-payment display (admin redesign F15–F19, F21).
 *
 * The server works out what was paid (POST /api/admin/paid-summaries, the
 * canonical entity-balance rule). This module only turns that summary into
 * what a row shows: Paid, Still to pay, and one plain tag. A part payment
 * (a deposit) must never look like full payment, and a failed read must never
 * look like "Unpaid" or 0.
 */

export type PaidKind = 'bookings' | 'reservations' | 'orders';

export interface PaidSummaryPayment {
  id: string;
  amount: number;
  refund_amount: number;
  currency: string | null;
  status: string;
  gateway: string | null;
  payment_method: string | null;
  created_at: string;
}

export interface PaidSummary {
  net_paid: Record<string, number>;
  unknown_currency_paid: number;
  refunded: Record<string, number>;
  has_refunded_payment: boolean;
  has_unknown_currency: boolean;
  /** An active package session covers this booking (Owner decision 2026-12-04). */
  package_covered?: boolean;
  payments: PaidSummaryPayment[];
}

export type PaidTag = 'no_charge' | 'refunded' | 'cancelled' | 'package' | 'fully_paid' | 'part_paid' | 'unpaid' | 'check_currency';

export interface PaidView {
  tag: PaidTag;
  /** Paid per currency (never mixed). Empty when nothing was paid. */
  paid: Record<string, number>;
  /** Still to pay in the record's currency; null shows "—". */
  due: number | null;
}

export const PAID_TAG_LABEL: Record<PaidTag, string> = {
  no_charge: 'No charge',
  refunded: 'Refunded',
  cancelled: 'Cancelled',
  package: 'Covered by package',
  fully_paid: 'Fully paid',
  part_paid: 'Part paid',
  unpaid: 'Unpaid',
  check_currency: 'Check — different currency',
};

export const PAID_TAG_STYLE: Record<PaidTag, string> = {
  no_charge: 'bg-gray-100 text-gray-600',
  refunded: 'bg-red-100 text-red-700',
  cancelled: 'bg-gray-100 text-gray-600',
  package: 'bg-blue-100 text-blue-700',
  fully_paid: 'bg-green-100 text-green-700',
  part_paid: 'bg-yellow-100 text-yellow-800',
  unpaid: 'bg-gray-100 text-gray-700',
  check_currency: 'bg-orange-100 text-orange-800',
};

const CANCELLED = new Set(['cancelled', 'canceled']);
const cents = (n: number) => Math.round(n * 100);

/**
 * F15–F18. `currency` is the record's currency (the shop country's), or null
 * when unknown. The first matching tag wins:
 * No charge > Refunded > Cancelled > Covered by package > Fully paid > Part paid > Unpaid.
 */
export function paidView(total: number | null, currency: string | null, status: string, summary: PaidSummary): PaidView {
  // total_amount defaults to 0 in the schema; a missing total is read as 0.
  const totalCents = cents(Number(total ?? 0));
  const paid = summary.net_paid;
  const paidCurrencies = Object.keys(paid);
  const anyPaid = paidCurrencies.length > 0 || summary.unknown_currency_paid > 0;
  const refundedSomething = Object.values(summary.refunded).some(v => v > 0) || summary.has_refunded_payment
    || summary.payments.some(p => p.refund_amount > 0);

  if (totalCents === 0 && summary.payments.length === 0) return { tag: 'no_charge', paid, due: null };
  if (summary.payments.length > 0 && !anyPaid && refundedSomething) return { tag: 'refunded', paid, due: null };
  if (CANCELLED.has((status || '').toLowerCase())) return { tag: 'cancelled', paid, due: null };
  // A package session pays for the booking; nothing is still to pay (Owner decision 2026-12-04).
  if (summary.package_covered) return { tag: 'package', paid, due: null };

  // F18: a payment in another currency, or no currency, means no sum is safe.
  const mismatch = summary.has_unknown_currency || summary.unknown_currency_paid > 0
    || !currency || paidCurrencies.some(c => c !== currency.toUpperCase());
  if (anyPaid && mismatch) return { tag: 'check_currency', paid, due: null };

  const paidCents = currency ? cents(paid[currency.toUpperCase()] ?? 0) : 0;
  const dueCents = totalCents - paidCents;
  if (paidCents > 0 && dueCents <= 0) return { tag: 'fully_paid', paid, due: null };
  if (paidCents > 0) return { tag: 'part_paid', paid, due: dueCents / 100 };
  return { tag: 'unpaid', paid, due: totalCents > 0 ? totalCents / 100 : null };
}

/**
 * F19: name payments "Deposit" / "Balance" only when the record has a real
 * deposit (more than 0 and less than the total — some flows store the full
 * price as the deposit) and at most two successful payments. Otherwise the
 * successful payments are numbered "Payment 1, 2…". A fully refunded payment
 * is never called a deposit or a balance.
 */
export function paymentLabels(payments: PaidSummaryPayment[], depositAmount: number | null | undefined, total: number | null | undefined): string[] {
  const deposit = Number(depositAmount ?? 0);
  const successful = payments.filter(p => p.status === 'success').length;
  const named = deposit > 0 && deposit < Number(total ?? 0) && successful <= 2;
  let n = 0;
  return payments.map(p => {
    if (p.status !== 'success') return 'Refunded payment';
    n += 1;
    return named ? (n === 1 ? 'Deposit' : 'Balance') : `Payment ${n}`;
  });
}
