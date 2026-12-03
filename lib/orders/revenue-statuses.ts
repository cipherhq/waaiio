/**
 * Order statuses that count as a paid sale in revenue: an order becomes
 * 'confirmed' only on payment (M393/M394 set paid_at), and the merchant then
 * moves it through processing, shipped, ready and delivered. The same five as
 * get_business_revenue_totals (M529) and the Financials, Customers and
 * Products screens. draft, pending, paid_pending_approval and cancelled do not
 * count.
 */
export const REVENUE_ORDER_STATUSES = ['confirmed', 'processing', 'shipped', 'ready', 'delivered'] as const;

/**
 * Whether a successful refund comes off revenue: always, except a refund of an
 * order that revenue does not count (for example a refunded order later
 * cancelled), whose sale was never added in the first place.
 *
 * An order that comes back empty (not readable, or missing) cannot be shown to
 * be uncounted, so its refund still comes off, as before this rule: the total
 * can only be too low, never too high.
 */
export function refundComesOffOrderRevenue(order: { status?: string | null } | null | undefined, orderId: string | null | undefined): boolean {
  if (!orderId || !order) return true;
  return (REVENUE_ORDER_STATUSES as readonly string[]).includes(order.status ?? '');
}
