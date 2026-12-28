/**
 * The admin "Provider refunds & disputes" screen's server side (chargeback pickup
 * F10–F16, S4). The routes call the existing M572/M609 decision functions; this
 * file holds the approved refusal words and the F13 possible-double rule.
 */

/** Approved refusal words (chargeback pickup r8, wording table). An unknown code shows as it is. */
export const OUTSIDE_REFUND_REFUSAL_WORDS: Record<string, string> = {
  not_reported: 'This event was already decided.',
  not_open: 'This event was already decided.',
  taxed: "Taxed sale: resolved by the Owner's taxed-refund process.",
  provider_not_succeeded: 'Wait until the provider shows the refund or chargeback as final.',
  provider_id_mismatch: "The provider's record does not match this event. Check the provider dashboard.",
  amount_mismatch: "The provider's record does not match this event. Check the provider dashboard.",
  in_app_refund_active: 'A refund made in Waaiio is still running on this payment. Try again when it finishes.',
  over_remaining: "This would refund more than the shop's part of the payment. Check the provider record.",
  reason_required: 'Give a reason (up to 500 characters).',
  outside_refund_not_found: 'Event not found.',
};

export const OUTSIDE_EVENT_STATES = ['reported', 'deferred', 'matched', 'recorded', 'closed'] as const;

/** Refund rows in these states never count toward the F13(b) warning. */
const ENDED_REFUND_STATES = new Set(['failed', 'declined']);

type EventLite = { id: string; state: string; matched_refund_id: string | null; recorded_refund_id: string | null };
type RefundLite = { id: string; status: string };

/**
 * F13 (fee pass-on S21/S28 item 3): warn when the payment has (a) two or more events
 * not closed, or (b) one not-closed event plus a refund row, not failed or declined,
 * that is not an event's own matched or recorded refund.
 */
export function possibleDouble(events: EventLite[], refunds: RefundLite[]): boolean {
  const open = events.filter(e => e.state !== 'closed');
  if (open.length >= 2) return true;
  if (open.length === 0) return false;
  const own = new Set(events.flatMap(e => [e.matched_refund_id, e.recorded_refund_id]).filter((x): x is string => !!x));
  return refunds.some(r => !ENDED_REFUND_STATES.has(r.status) && !own.has(r.id));
}
