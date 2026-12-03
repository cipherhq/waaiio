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
