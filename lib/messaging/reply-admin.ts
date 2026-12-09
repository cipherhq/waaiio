/**
 * Admin side of fair-use replies (M598/M602): plain words for the refusals of the admin database functions and
 * for the config-fault alerts. Admin screens only; shops never see these.
 */
import { NextResponse } from 'next/server';
import { stepUpDbError } from '@/lib/admin-step-up-db';

/**
 * Who may view and change a shop's free replies and extra-reply price (R-P6, SEC-005): admin only, with aal2.
 * The controls live in the Businesses side panel, which only admin can open, so finance is not given a route it
 * has no page for.
 */
export const REPLY_ADMIN_ROLES = ['admin'] as const;

const REFUSAL_WORDS: Record<string, string> = {
  replies_1_to_600: 'Enter between 1 and 600 free replies.',
  reason_required: 'Enter a reason of 10 to 500 characters.',
  not_found: 'Not found.',
  invalid_rate: 'Enter a price of 0 or more.',
  end_required: 'Enter an end date.',
  start_out_of_range: 'The start must be now or within the next 31 days.',
  end_before_start: 'The end must be after the start and in the future.',
  free_ends_by_month_end: 'A free (0) price must end by the end of this month.',
  ends_within_3_months: 'The price can last at most 3 months.',
  currency_mismatch: "The currency is not this shop's billing currency.",
  no_country_price: "This shop's country has no extra-reply price yet. Set it in Countries first.",
  above_country_price: "A shop price can't be higher than the country price.",
  try_again: 'Someone changed this price at the same time. Reload and try again.',
  already_removed: 'This price was already removed.',
};

export const REPLY_ALERT_WORDS: Record<string, string> = {
  config_missing: 'Fair-use settings are missing. Every reply is counted as free.',
  config_malformed: 'Fair-use settings are broken. Every reply is counted as free.',
  missing_service_over_limit: 'This country has no extra-reply price. Extra replies are counted but not charged.',
  config_fault: "A reply was refused because of a billing set-up problem, not credit. Check this country's pricing and spend cap.",
};

/**
 * Maps an error from svc_add_business_reply_topup, svc_set_business_reply_rate or svc_remove_business_reply_rate.
 * Null when it is none of the known refusals (the caller answers 500).
 */
export function replyAdminDbError(message: string | undefined): NextResponse | null {
  const stepUp = stepUpDbError(message);
  if (stepUp) return stepUp;
  const refused = /reply_(topup|rate)_refused: ([a-z0-9_]+)/.exec(message ?? '');
  if (!refused) return null;
  const code = refused[2];
  const status = code === 'not_found' ? 404 : code === 'try_again' || code === 'already_removed' ? 409 : 400;
  return NextResponse.json({ error: REFUSAL_WORDS[code] ?? code, code: `reply_${refused[1]}_${code}` }, { status });
}
