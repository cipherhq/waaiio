/**
 * Read-only paid summaries for the admin panel (admin redesign S12a).
 *
 * The admin browser cannot read `payments` for support/operations (RLS is
 * admin-only), so a booking's "Paid" would come back as 0 for them. This
 * module computes the same figure the bot and receipts use
 * (`lib/payments/entity-balance.ts`, #381/#889) on the server, in batches:
 *
 *   net paid = Σ max(0, amount − refund_amount) over linked payments with
 *              status 'success', per currency.
 *
 * Fully refunded payments (status 'refunded') never add to Paid; they are
 * returned so the admin can show a "Refunded" tag instead of "Unpaid".
 * A payment with no currency is kept apart (unknown_currency_paid), never
 * added to a currency total. Invalid negative amounts or refunds count as 0
 * (entity-balance.ts would add a negative refund; such rows are not valid data).
 * Nothing here writes or locks anything.
 */

export type PaidEntityKind = 'bookings' | 'reservations' | 'orders';

/** The payment fields the summary needs and the panel may show. Never metadata. */
export const PAID_SUMMARY_PAYMENT_FIELDS =
  'id,booking_id,reservation_id,order_id,amount,refund_amount,currency,status,gateway,payment_method,created_at';

export const PAID_SUMMARY_STATUSES = ['success', 'refunded'] as const;

export const ENTITY_PAYMENT_COLUMN: Record<PaidEntityKind, 'booking_id' | 'reservation_id' | 'order_id'> = {
  bookings: 'booking_id',
  reservations: 'reservation_id',
  orders: 'order_id',
};

export interface PaidSummaryPaymentRow {
  id: string;
  booking_id: string | null;
  reservation_id: string | null;
  order_id: string | null;
  amount: number | string | null;
  refund_amount: number | string | null;
  currency: string | null;
  status: string;
  gateway: string | null;
  payment_method: string | null;
  created_at: string;
}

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
  /** Net paid per currency (canonical rule). Empty when nothing was paid. */
  net_paid: Record<string, number>;
  /** Net paid on payments with no currency recorded (never mixed into net_paid). */
  unknown_currency_paid: number;
  /** Money returned per currency, across success and refunded payments. */
  refunded: Record<string, number>;
  /** At least one linked payment was fully refunded (status 'refunded'). */
  has_refunded_payment: boolean;
  /** At least one linked payment has no currency recorded. */
  has_unknown_currency: boolean;
  /**
   * A package session covers this booking (an active `package_redemptions`
   * row). Such a booking keeps its price and has no payment of its own; the
   * package was paid for when it was bought. Owner decision 2026-12-04: the
   * admin shows "Covered by package" with nothing still to pay.
   */
  package_covered: boolean;
  /** Linked success/refunded payments, oldest first. */
  payments: PaidSummaryPayment[];
}

const toCents = (value: number | string | null | undefined): number => {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
};


/** Build one summary per requested id from already-filtered payment rows. */
export function buildPaidSummaries(
  kind: PaidEntityKind,
  ids: readonly string[],
  rows: readonly PaidSummaryPaymentRow[],
  packageCovered: ReadonlySet<string> = new Set(),
): Record<string, PaidSummary> {
  const column = ENTITY_PAYMENT_COLUMN[kind];
  const cents = new Map<string, { net: Map<string, number>; unknownNet: number; refunded: Map<string, number>; payments: PaidSummaryPayment[]; hasRefunded: boolean; unknown: boolean }>();
  for (const id of ids) cents.set(id, { net: new Map(), unknownNet: 0, refunded: new Map(), payments: [], hasRefunded: false, unknown: false });

  const seen = new Set<string>();
  for (const row of rows) {
    const entityId = row[column];
    if (!entityId || !cents.has(entityId)) continue;
    if (seen.has(row.id)) continue; // count each payment once
    seen.add(row.id);
    if (row.status !== 'success' && row.status !== 'refunded') continue;

    const acc = cents.get(entityId)!;
    const currency = row.currency ? row.currency.toUpperCase() : null;
    if (!currency) acc.unknown = true;
    const amount = Math.max(0, toCents(row.amount));
    const refund = Math.max(0, toCents(row.refund_amount));

    if (row.status === 'success') {
      const net = Math.max(0, amount - refund);
      if (currency) acc.net.set(currency, (acc.net.get(currency) ?? 0) + net);
      else acc.unknownNet += net;
      if (refund > 0 && currency) acc.refunded.set(currency, (acc.refunded.get(currency) ?? 0) + Math.min(refund, amount));
    } else {
      acc.hasRefunded = true;
      // A fully refunded payment returned its amount; older rows may lack refund_amount.
      const returned = refund > 0 ? Math.min(refund, amount) : amount;
      if (currency) acc.refunded.set(currency, (acc.refunded.get(currency) ?? 0) + returned);
    }
    acc.payments.push({
      id: row.id,
      amount: amount / 100,
      refund_amount: refund / 100,
      currency,
      status: row.status,
      gateway: row.gateway,
      payment_method: row.payment_method,
      created_at: row.created_at,
    });
  }

  const out: Record<string, PaidSummary> = {};
  for (const [id, acc] of cents) {
    const fromCents = (m: Map<string, number>) => Object.fromEntries([...m].filter(([, v]) => v > 0).map(([c, v]) => [c, v / 100]));
    out[id] = {
      net_paid: fromCents(acc.net),
      unknown_currency_paid: acc.unknownNet / 100,
      refunded: fromCents(acc.refunded),
      has_refunded_payment: acc.hasRefunded,
      has_unknown_currency: acc.unknown,
      package_covered: kind === 'bookings' && packageCovered.has(id),
      payments: acc.payments.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id)),
    };
  }
  return out;
}

/** Split a list into chunks so `.in()` filters stay short (S5: ≤100 ids). */
/** The package redemption fields read to tell a package-covered booking. */
export const PACKAGE_REDEMPTION_FIELDS = 'booking_id,status';

export function chunk<T>(items: readonly T[], size = 100): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
