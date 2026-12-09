/**
 * Pay on delivery, stage 1 (M606, requirements r3.1 PS4 item 4).
 *
 * An order the customer chose to pay at the door (orders.payment_due set) stays
 * `pending` until it is paid. Its status moves only through the payment authority
 * and the delivery actions, never through the generic status buttons, bulk status,
 * Request balance or a tracking number. The database refuses those writes too
 * (orders_pod_status_guard_606); these route checks give the shop a clear answer
 * before anything is written.
 */
export const POD_STATUS_REFUSED_MESSAGE = 'Use the payment and delivery buttons in the order panel.';

export type PayOnDeliveryFields = { status?: string | null; payment_due?: string | null };

/** True for a pay-at-the-door order that has not been paid yet. */
export function isUnpaidPayOnDelivery(order: PayOnDeliveryFields | null | undefined): boolean {
  return !!order && order.payment_due != null && order.status === 'pending';
}
