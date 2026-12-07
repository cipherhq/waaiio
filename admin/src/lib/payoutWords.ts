/**
 * Approved words for the admin payout screens (refund fix PR 5c).
 *
 * W17 list reasons: N7's words (Owner, 2026-12-01) and the seven added by the
 * Owner on 2026-12-03 ("Approve the words"); a reason that matches none of
 * them shows its plain code.
 * W15 marks: the four approved marks.
 */

const N7: Record<string, string> = {
  currency_review: 'currency needs review',
  old_records: 'old records need checking',
  accounting_hold: 'accounting hold',
  no_active_bank_account: 'no active bank account',
  shop_owes_money: 'shop owes money',
  below_minimum: 'below the minimum',
  deferred_refunds: 'deferred refunds need checking',
};

/** Owner-approved 2026-12-03 for the reasons N7 does not cover (admin-only list). */
const W17_EXTRA: Record<string, string> = {
  refund_unfinished: 'refund still finishing',
  week_exists: 'this week already has a payout',
  invalid_timezone: 'shop time zone needs fixing',
  account_read_failed: 'bank account could not be read',
  error: 'error, see logs',
  held_payouts_read_failed: 'held payouts could not be read',
};

export function w17Reason(code: string): string {
  if (N7[code]) return N7[code];
  if (W17_EXTRA[code]) return W17_EXTRA[code];
  // The database kept a payout held when releasing it (release_<status>[:reason]).
  if (code.startsWith('release_')) return 'kept on hold by the database';
  return code;
}

export interface MarkedPayout {
  hold_reason?: string | null;
  stopped?: boolean;
  replaces_stopped?: boolean;
}

/** W15 marks, in a fixed order. */
export function payoutMarks(p: MarkedPayout): string[] {
  const marks: string[] = [];
  if (p.stopped) marks.push('Stopped by refund');
  if (p.replaces_stopped) marks.push('Replaces a stopped payout');
  if (p.hold_reason === 'payout_did_not_go_through') marks.push('Includes money from a payout that did not go through');
  if (p.hold_reason === 'first_payout_new_sum') marks.push('First payout under the new sum');
  return marks;
}

/** Spaces-only trim, the same as SQL btrim(text): a step-up hashed in the database matches. */
export function btrimSpaces(value: string): string {
  return value.replace(/^ +| +$/g, '');
}

/** W4, W5, N1 (approved words): a refund the provider has not finished, or not yet recorded here. */
export const REFUND_STATE_WORDS: Record<string, string> = {
  provider_pending: 'Your payment provider has accepted the refund. We check it every hour. The amount is kept back from your payouts until it is finished.',
  provider_ambiguous: 'We could not confirm this refund. Please do not refund again. Our team will check it.',
  provider_success_unfinalized: 'Your payment provider has confirmed the refund. We are finishing it on our side within the hour.',
};

/** N22 (approved words). */
export const WAITING_FOR_APPROVAL = 'Waiting for approval';

export type RefundOutcome = { kind: 'success' } | { kind: 'note'; text: string } | { kind: 'error'; text: string };

/**
 * What a refund answer means for the admin screen (refund fix PR 5c): only a
 * finished refund (state "success", or a 200 with no state from a main app
 * before #1250) is a success; a refund waiting for approval
 * (N22) or not finished at the provider (W4, W5, N1) is a note; anything else is
 * an error with the server's words. Only a success may mark a request approved.
 */
export function refundOutcome(ok: boolean, data: { state?: unknown; code?: unknown; error?: unknown }): RefundOutcome {
  const state = typeof data.state === 'string' ? data.state : '';
  // A 200 with no state comes from a main app without #1250 (the admin app can go live
  // first, or the main app can be rolled back alone): there a 200 meant success.
  if (ok && (state === 'success' || data.state === undefined)) return { kind: 'success' };
  if (state === 'awaiting_approval' || data.code === 'refund_waiting_for_approval') return { kind: 'note', text: WAITING_FOR_APPROVAL };
  if (REFUND_STATE_WORDS[state]) return { kind: 'note', text: REFUND_STATE_WORDS[state] };
  return { kind: 'error', text: typeof data.error === 'string' && data.error ? data.error : 'Refund failed' };
}

/**
 * Admin-only words the Owner approved on 2026-12-03 ("Approve all", the PR 5
 * wording card A2-A4, B1-B11). Shops never see these.
 */
export const DECISION_NOT_SAVED = 'The decision was not saved. Please try again.';
export const ANSWER_NOT_SAVED = 'The answer was not saved. Please try again.';
export const MONEY_NOT_RELEASED = 'The money was not released. Please try again.';
export const SPLIT_BALANCES_UNREAD = 'Split shop balances could not be read.';
export const OWED_NOW_UNREAD = 'Owed now could not be read.';
/** B10, B11: an approved refund that was not finished and came with no reason. */
export const APPROVED_STATE_WORDS: Record<string, string> = {
  pending: 'Approved, not sent yet.',
  failed: 'Approved, but the refund failed.',
};

const ENTER_REASON = 'Enter a reason (up to 500 characters).';
/** B1-B7: the refusal codes the admin routes send, by code. */
const REFUSAL_WORDS: Record<string, string> = {
  refund_not_waiting: 'This refund was already decided.',
  refund_not_found: 'Refund not found.',
  refund_reason_required: ENTER_REASON,
  refund_invalid_decision: 'Choose approve or decline.',
  invalid_decision: 'Choose approve or decline.',
  reason_required: ENTER_REASON,
  release_not_withheld: 'This payout is no longer withheld.',
  release_not_found: 'Payout not found.',
  attestation_required: 'Tick the box to confirm.',
  transfer_reference_required: 'Enter the transfer reference (up to 100 characters).',
  payout_not_found: 'Payout not found.',
  payout_not_approved_bank: 'This payout has changed. Reload the page.',
  merchant_accounting_held: 'This shop is on accounting hold.',
  payout_confirm_would_pass: 'No refund changed this payout. Use Confirm Settlement.',
};

/**
 * What an admin route's refusal says: the approved words for a known code;
 * otherwise the route's own text (step-up messages, or the plain code the
 * route sends for an unknown refusal); then the plain code; then the fallback.
 */
export function adminRefusal(data: { code?: unknown; error?: unknown }, fallback: string): string {
  const code = typeof data.code === 'string' ? data.code : '';
  if (REFUSAL_WORDS[code]) return REFUSAL_WORDS[code];
  if (typeof data.error === 'string' && data.error) return data.error;
  return code || fallback;
}
