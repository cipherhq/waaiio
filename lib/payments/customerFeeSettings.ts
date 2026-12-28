/**
 * Per-country settings for the pass-on payment fee, and the Owner-signed reading that lets a
 * country open at all (requirements F6, F54, S11, S23, S27; M703).
 *
 * This mirrors the SQL in M703 (`private.customer_fee_*`). The SQL is the authority: it runs on
 * every settings writer, so a value can never be saved that these functions would reject. This
 * copy exists for the server-side readers and the admin screen, exactly as `resolveCountryFee`
 * mirrors `private.country_fee_for_country` for M689.
 *
 * Three rules worth stating plainly, because getting any of them wrong opens a country that must
 * stay shut:
 *
 *  1. **Absent means closed.** No config, no country entry, no `open: true` — all closed. The
 *     feature therefore reaches nobody until someone deliberately opens a country.
 *  2. **A country is open only on an "allowed" verdict.** Not merely on `open: true`. The verdict
 *     is checked again on every read, so recording a "not allowed" or "unclear" reading closes
 *     the country in the same step, with no separate save and no window where it is still open.
 *  3. **A passed review date never closes anything.** It is a reminder for staff (F54, confirmed
 *     by the Owner as detail 2 of the approval). `customerFeeReviewDue` is for display only and
 *     is deliberately not consulted by `isCustomerFeeOpen`.
 *
 * None of this may reach a browser (S23): it is read on the server only, and the shop's settings
 * page is told "allowed" or the reason it is not, never the country's own values.
 */

import {
  CUSTOMER_FEE_ROUTES,
  type CustomerFeeConfig,
  type CustomerFeeCountry,
  type CustomerFeeRoute,
} from '@/shared/customer-fee-config';

// The shape and the save-time checks live in `shared/`, so the admin screen that writes readings
// refuses exactly what a save refuses. Re-exported here so server code keeps one import path.
export {
  CUSTOMER_FEE_ROUTES,
  customerFeeConfigProblem,
  customerFeeCountryProblem,
  customerFeeReadingProblem,
  customerFeeSignatureProblem,
} from '@/shared/customer-fee-config';
export type {
  CustomerFeeConfig,
  CustomerFeeCountry,
  CustomerFeeCountryPrice,
  CustomerFeeReading,
  CustomerFeeRoute,
  CustomerFeeVerdict,
} from '@/shared/customer-fee-config';

/** The config snapshot this reads from. Only the one key matters here. */
export interface CustomerFeeConfigSnapshot {
  customer_fee?: CustomerFeeConfig | null;
}

/**
 * One country's settings, or `null` for "nothing recorded, so closed".
 *
 * Takes the whole snapshot, like `resolveCountryFee`, so callers pass the effective config.
 */
export function resolveCustomerFeeCountry(
  snapshot: CustomerFeeConfigSnapshot | null | undefined,
  country: string | null | undefined,
): CustomerFeeCountry | null {
  if (!snapshot || typeof snapshot !== 'object') return null;
  const config = snapshot.customer_fee;
  if (!config || typeof config !== 'object') return null;
  if (!country) return null;
  const entry = config.by_country?.[country];
  if (!entry || typeof entry !== 'object') return null;
  return entry;
}

/**
 * Whether the payment fee may be added for one country on one money route.
 *
 * `false` for anything unrecorded, any verdict other than `allowed`, a route that is not open, or
 * while the emergency stop is on. A passed review date is NOT consulted: it never closes a
 * country (F54).
 */
export function isCustomerFeeOpen(
  snapshot: CustomerFeeConfigSnapshot | null | undefined,
  country: string | null | undefined,
  route: CustomerFeeRoute,
): boolean {
  if (snapshot?.customer_fee?.stop === true) return false;
  const entry = resolveCustomerFeeCountry(snapshot, country);
  if (!entry) return false;
  if (entry.open !== true) return false;
  if (entry.reading?.verdict !== 'allowed') return false;
  return entry.routes?.[route] === true;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Whether a country's reading is due to be read again, for the admin screen's "Review due".
 * Display only: nothing closes because of it.
 */
export function customerFeeReviewDue(
  entry: CustomerFeeCountry | null | undefined,
  today: string,
): boolean {
  const reviewBy = entry?.reading?.review_by;
  if (typeof reviewBy !== 'string' || !ISO_DATE.test(reviewBy)) return false;
  return reviewBy < today;
}

/**
 * Whether we may tell a customer that bank transfer carries no payment fee (F18).
 * `false` unless the country is open on at least one route and its reading says yes.
 */
export function mayMentionFreeBankTransfer(
  snapshot: CustomerFeeConfigSnapshot | null | undefined,
  country: string | null | undefined,
): boolean {
  const entry = resolveCustomerFeeCountry(snapshot, country);
  if (!entry || entry.reading?.verdict !== 'allowed') return false;
  if (!CUSTOMER_FEE_ROUTES.some(route => isCustomerFeeOpen(snapshot, country, route))) return false;
  return entry.reading?.bank_transfer_sentence_allowed === true;
}

