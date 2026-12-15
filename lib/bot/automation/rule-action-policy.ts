/**
 * Owner decision 2026-12-14: the "Update Status" rule action is blocked on triggers
 * whose event already set the record's final status (a payment failure, a
 * cancellation, a no-show, a delivery). A rule must not silently rewrite it.
 * The rules engine skips the action at runtime (logged as skipped) and the rule
 * builder greys it out. Shared here so the two can never disagree.
 */
export const UPDATE_STATUS_BLOCKED_TRIGGERS: readonly string[] = [
  'payment_failed',
  'order_cancelled',
  'booking_cancelled',
  'booking_no_show',
  'order_delivered',
];

export const UPDATE_STATUS_BLOCKED_REASON =
  'Not available for this trigger: the status was just set by the event itself.';

export function isUpdateStatusBlocked(triggerEvent: string | null | undefined): boolean {
  return !!triggerEvent && UPDATE_STATUS_BLOCKED_TRIGGERS.includes(triggerEvent);
}
