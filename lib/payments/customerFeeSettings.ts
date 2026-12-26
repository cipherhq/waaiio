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

import { MAX_GATEWAY_PERCENTAGE } from './customerFee';

/** A country's verdict on whether the fee may be passed on there. */
export type CustomerFeeVerdict = 'allowed' | 'not_allowed' | 'unclear';

/** The money routes that can be opened one at a time (S11). */
export type CustomerFeeRoute = 'platform' | 'platform_split' | 'byo';

export const CUSTOMER_FEE_ROUTES: readonly CustomerFeeRoute[] = [
  'platform',
  'platform_split',
  'byo',
] as const;

/**
 * Waaiio's own written reading of one country's rules (F54, S27).
 *
 * Every field must be filled for a country to open. The full document is kept in Waaiio's private
 * work folder and never in this repository; `document` names it only.
 */
export interface CustomerFeeReading {
  verdict: CustomerFeeVerdict;
  /** The day the rules were read, `YYYY-MM-DD`. */
  date_read: string;
  /** The rules read, with links. At least one. */
  sources: string[];
  /** Why the verdict follows from those sources. */
  reason: string;
  /** Who wrote the reading. */
  written_by: string;
  /** Only the Owner signs a reading off. */
  owner_signed_by: string;
  /** When the Owner signed it, `YYYY-MM-DD`. */
  owner_signed_at: string;
  /** When it must be read again, `YYYY-MM-DD`; at most 12 months after `date_read`. */
  review_by: string;
  /** The name of the full private document. */
  document: string;
  /** Whether we may tell customers that bank transfer carries no payment fee (F18, Q12). */
  bank_transfer_sentence_allowed: boolean;
}

/** The standard local-card price of the country's gateway, in minor units (S11). */
export interface CustomerFeeCountryPrice {
  percentage: number;
  flat_minor: number;
  flat_waived_below_minor: number;
  cap_minor: number | null;
}

export interface CustomerFeeCountry {
  /** Closed unless this is exactly `true` AND the reading's verdict is `allowed`. */
  open: boolean;
  price: CustomerFeeCountryPrice;
  /** The step the line is rounded up to, in minor units. Never inherited from another country. */
  rounding_unit_minor: number;
  /** The example sale the settings page and the dashboard notice work from (F2, F56). */
  example_sale_minor: number;
  /** Which money routes are open here. Any route not named is closed. */
  routes: Partial<Record<CustomerFeeRoute, boolean>>;
  reading: CustomerFeeReading;
}

export interface CustomerFeeConfig {
  /** The emergency stop (F6, S12): `true` turns the line off in every country at once. */
  stop?: boolean;
  by_country?: Record<string, CustomerFeeCountry>;
}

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

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const VERDICTS: readonly string[] = ['allowed', 'not_allowed', 'unclear'];

const isWholeAtLeast = (n: unknown, min: number): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= min;

const isFilledText = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

/**
 * Why a reading cannot be used, or `null` when it is complete. Mirrors
 * `private.customer_fee_reading_problem`.
 */
export function customerFeeReadingProblem(reading: unknown): string | null {
  if (!reading || typeof reading !== 'object') return 'reading must be an object';
  const r = reading as Partial<CustomerFeeReading>;
  if (typeof r.verdict !== 'string' || !VERDICTS.includes(r.verdict)) {
    return 'verdict must be allowed, not_allowed or unclear';
  }
  for (const field of ['date_read', 'owner_signed_at', 'review_by'] as const) {
    if (typeof r[field] !== 'string' || !ISO_DATE.test(r[field] as string)) {
      return `${field} must be a YYYY-MM-DD date`;
    }
  }
  for (const field of ['reason', 'written_by', 'owner_signed_by', 'document'] as const) {
    if (!isFilledText(r[field])) return `${field} must be filled in`;
  }
  if (!Array.isArray(r.sources) || r.sources.length === 0 || !r.sources.every(isFilledText)) {
    return 'sources must list at least one rule that was read';
  }
  if (typeof r.bank_transfer_sentence_allowed !== 'boolean') {
    return 'bank_transfer_sentence_allowed must be true or false';
  }
  // A reading goes stale: it must be read again within a year of the day it was written (F54).
  const read = Date.parse(`${r.date_read}T00:00:00Z`);
  const review = Date.parse(`${r.review_by}T00:00:00Z`);
  if (!Number.isFinite(read) || !Number.isFinite(review)) return 'dates must be real dates';
  if (review <= read) return 'review_by must be after date_read';
  if (review - read > 366 * 24 * 60 * 60 * 1000) {
    return 'review_by must be at most 12 months after date_read';
  }
  return null;
}

/** Why one country's settings cannot be used. Mirrors `private.customer_fee_country_problem`. */
export function customerFeeCountryProblem(entry: unknown): string | null {
  if (!entry || typeof entry !== 'object') return 'country settings must be an object';
  const c = entry as Partial<CustomerFeeCountry>;
  if (typeof c.open !== 'boolean') return 'open must be true or false';
  if (!isWholeAtLeast(c.rounding_unit_minor, 1)) {
    return 'rounding_unit_minor must be a whole number of minor units, 1 or more';
  }
  if (!isWholeAtLeast(c.example_sale_minor, 1)) {
    return 'example_sale_minor must be a whole number of minor units, 1 or more';
  }
  const price = c.price as Partial<CustomerFeeCountryPrice> | undefined;
  if (!price || typeof price !== 'object') return 'price must be an object';
  if (typeof price.percentage !== 'number' || !Number.isFinite(price.percentage)
    || price.percentage < 0 || price.percentage > MAX_GATEWAY_PERCENTAGE) {
    return `price.percentage must be between 0 and ${MAX_GATEWAY_PERCENTAGE}`;
  }
  if (!isWholeAtLeast(price.flat_minor, 0)) return 'price.flat_minor must be a whole number';
  if (!isWholeAtLeast(price.flat_waived_below_minor, 0)) {
    return 'price.flat_waived_below_minor must be a whole number';
  }
  if (price.cap_minor !== null && !isWholeAtLeast(price.cap_minor, 0)) {
    return 'price.cap_minor must be null or a whole number';
  }
  if (!c.routes || typeof c.routes !== 'object') return 'routes must be an object';
  for (const [route, value] of Object.entries(c.routes)) {
    if (!CUSTOMER_FEE_ROUTES.includes(route as CustomerFeeRoute)) {
      return `unknown money route "${route}"`;
    }
    if (typeof value !== 'boolean') return `route "${route}" must be true or false`;
  }
  const readingProblem = customerFeeReadingProblem(c.reading);
  if (readingProblem !== null) return `reading: ${readingProblem}`;
  // The gate (S27): nothing opens without an "allowed" reading, whichever writer is used.
  if (c.open === true && (c.reading as CustomerFeeReading).verdict !== 'allowed') {
    return 'a country cannot be open unless its reading says allowed';
  }
  return null;
}

/** Why the whole `customer_fee` value cannot be saved. Mirrors `private.customer_fee_problem`. */
export function customerFeeConfigProblem(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return 'customer_fee must be an object';
  }
  const config = value as Record<string, unknown>;
  for (const key of Object.keys(config)) {
    if (key !== 'stop' && key !== 'by_country') return `unknown key "${key}"`;
  }
  if ('stop' in config && typeof config.stop !== 'boolean') return 'stop must be true or false';
  if ('by_country' in config) {
    const byCountry = config.by_country;
    if (!byCountry || typeof byCountry !== 'object' || Array.isArray(byCountry)) {
      return 'by_country must be an object';
    }
    for (const [country, entry] of Object.entries(byCountry as Record<string, unknown>)) {
      if (!/^[A-Z]{2}$/.test(country)) return `by_country: invalid country "${country}"`;
      const problem = customerFeeCountryProblem(entry);
      if (problem !== null) return `by_country[${country}]: ${problem}`;
    }
  }
  return null;
}
