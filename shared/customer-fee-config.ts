/**
 * The `customer_fee` commercial setting: its shape, its save-time checks, and the signer rule.
 *
 * Shared by the server (`lib/payments/customerFeeSettings.ts` re-exports it, and the commercial
 * settings route runs it before a save) and by the admin screen that writes country readings, so the
 * screen refuses exactly what the save would refuse, before it asks the admin for a code.
 *
 * The SQL in M703 (`private.customer_fee_*_problem`) is still the authority: it runs on every
 * settings writer. These checks mirror it. They may be stricter than the SQL, never looser, and
 * `lib/__tests__/customer-fee-settings-db.test.ts` runs both over the same values to prove it.
 *
 * Framework-neutral: no React, Next.js or Vite imports, so the admin app can build it.
 */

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
 * The highest gateway percentage a save accepts. Must equal `MAX_GATEWAY_PERCENTAGE` in
 * `lib/payments/customerFee.ts` and the ceiling in `private.customer_fee_price_problem`; a test
 * asserts all three agree.
 */
export const CUSTOMER_FEE_MAX_GATEWAY_PERCENTAGE = 20;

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
  /**
   * Who signed the reading off: the email address of the admin account that saved it. The server
   * refuses a new or changed reading unless this is the saving admin's own address (see
   * `customerFeeSignatureProblem`), so it is no longer a claim anyone can type.
   */
  owner_signed_by: string;
  /** When it was signed, `YYYY-MM-DD`: the day it was saved (UTC). */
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

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const VERDICTS: readonly string[] = ['allowed', 'not_allowed', 'unclear'];
const READING_KEYS: readonly string[] = [
  'verdict', 'date_read', 'sources', 'reason', 'written_by', 'owner_signed_by',
  'owner_signed_at', 'review_by', 'document', 'bank_transfer_sentence_allowed',
];
const COUNTRY_KEYS: readonly string[] = [
  'open', 'price', 'rounding_unit_minor', 'example_sale_minor', 'routes', 'reading',
];
const PRICE_KEYS: readonly string[] = [
  'percentage', 'flat_minor', 'flat_waived_below_minor', 'cap_minor',
];
const DAY_MS = 24 * 60 * 60 * 1000;

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

const isWholeAtLeast = (n: unknown, min: number): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= min;

const isFilledText = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

const unknownKey = (value: Record<string, unknown>, allowed: readonly string[]): string | null =>
  Object.keys(value).find(key => !allowed.includes(key)) ?? null;

/**
 * Milliseconds since the epoch for a real `YYYY-MM-DD` calendar date, or `null`. Rejects a
 * rolled-over date such as `2026-02-30`, which PostgreSQL's `::date` also refuses.
 */
export function customerFeeDateMs(text: unknown): number | null {
  if (typeof text !== 'string') return null;
  const m = ISO_DATE.exec(text);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const ms = Date.UTC(y, mo - 1, d);
  const dt = new Date(ms);
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return ms;
}

/** At most three decimal places, as `private.customer_fee_price_problem` requires. */
function hasAtMostThreeDecimals(n: number): boolean {
  return /^\d+(\.\d{1,3})?$/.test(String(n));
}

/**
 * Why a reading cannot be used, or `null` when it is complete. Mirrors
 * `private.customer_fee_reading_problem`.
 */
export function customerFeeReadingProblem(reading: unknown): string | null {
  if (!isPlainObject(reading)) return 'reading must be an object';
  const extra = unknownKey(reading, READING_KEYS);
  if (extra !== null) return `unknown key "${extra}"`;
  const r = reading as Partial<CustomerFeeReading>;
  if (typeof r.verdict !== 'string' || !VERDICTS.includes(r.verdict)) {
    return 'verdict must be allowed, not_allowed or unclear';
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
  const read = customerFeeDateMs(r.date_read);
  if (read === null) return 'date_read must be a YYYY-MM-DD date';
  if (customerFeeDateMs(r.owner_signed_at) === null) return 'owner_signed_at must be a YYYY-MM-DD date';
  const review = customerFeeDateMs(r.review_by);
  if (review === null) return 'review_by must be a YYYY-MM-DD date';
  // A reading goes stale: it must be read again within a year of the day it was written (F54).
  if (review <= read) return 'review_by must be after date_read';
  if (review - read > 366 * DAY_MS) return 'review_by must be at most 12 months after date_read';
  return null;
}

/** Why one country's settings cannot be used. Mirrors `private.customer_fee_country_problem`. */
export function customerFeeCountryProblem(entry: unknown): string | null {
  if (!isPlainObject(entry)) return 'country settings must be an object';
  const extra = unknownKey(entry, COUNTRY_KEYS);
  if (extra !== null) return `unknown key "${extra}"`;
  const c = entry as Partial<CustomerFeeCountry>;
  if (typeof c.open !== 'boolean') return 'open must be true or false';
  if (!isWholeAtLeast(c.rounding_unit_minor, 1)) {
    return 'rounding_unit_minor must be a whole number of minor units, 1 or more';
  }
  if (!isWholeAtLeast(c.example_sale_minor, 1)) {
    return 'example_sale_minor must be a whole number of minor units, 1 or more';
  }
  if (!isPlainObject(c.price)) return 'price must be an object';
  const priceExtra = unknownKey(c.price, PRICE_KEYS);
  if (priceExtra !== null) return `price: unknown key "${priceExtra}"`;
  const price = c.price as Partial<CustomerFeeCountryPrice>;
  if (typeof price.percentage !== 'number' || !Number.isFinite(price.percentage)
    || price.percentage < 0 || price.percentage > CUSTOMER_FEE_MAX_GATEWAY_PERCENTAGE) {
    return `price.percentage must be between 0 and ${CUSTOMER_FEE_MAX_GATEWAY_PERCENTAGE}`;
  }
  if (!hasAtMostThreeDecimals(price.percentage)) {
    return 'price.percentage must have at most three decimal places';
  }
  if (!isWholeAtLeast(price.flat_minor, 0)) return 'price.flat_minor must be a whole number';
  if (!isWholeAtLeast(price.flat_waived_below_minor, 0)) {
    return 'price.flat_waived_below_minor must be a whole number';
  }
  if (!('cap_minor' in price)) return 'price.cap_minor must be present (null for no cap)';
  if (price.cap_minor !== null && !isWholeAtLeast(price.cap_minor, 0)) {
    return 'price.cap_minor must be null or a whole number';
  }
  if (!isPlainObject(c.routes)) return 'routes must be an object';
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
  if (!isPlainObject(value)) return 'customer_fee must be an object';
  for (const key of Object.keys(value)) {
    if (key !== 'stop' && key !== 'by_country') return `unknown key "${key}"`;
  }
  if ('stop' in value && typeof value.stop !== 'boolean') return 'stop must be true or false';
  if ('by_country' in value) {
    if (!isPlainObject(value.by_country)) return 'by_country must be an object';
    for (const [country, entry] of Object.entries(value.by_country)) {
      if (!/^[A-Z]{2}$/.test(country)) return `by_country: invalid country "${country}"`;
      const problem = customerFeeCountryProblem(entry);
      if (problem !== null) return `by_country[${country}]: ${problem}`;
    }
  }
  return null;
}

/** Today's date in UTC, `YYYY-MM-DD`: the only date a reading may be signed on. */
export function customerFeeTodayUtc(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/** The form an email address is compared in. */
export function normalizeSignerEmail(email: unknown): string {
  return typeof email === 'string' ? email.trim().toLowerCase() : '';
}

/** JSON with object keys sorted, so two equal readings always compare equal. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isPlainObject(value)) {
    return `{${Object.keys(value).sort()
      .map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * THE SIGNER RULE (Owner decision 2026-12-25: "fix it with the screen that writes readings").
 *
 * A reading that is new, or differs in any way from the one already saved for that country, is
 * being signed in this save. It is refused unless it names the saving admin as its signer
 * (`owner_signed_by` is that admin's own email, read from the verified session on the server) and
 * is dated today in UTC. Who saved it is also kept by the database: the actor id goes into
 * `platform_settings.updated_by` and `platform_config_versions.created_by` on every save.
 *
 * A reading carried forward unchanged keeps the signature it was saved with, so any admin can still
 * change a price, close a route, close a country or press the emergency stop without re-signing:
 * turning something off never needs a reading (F6).
 *
 * `previous` is the `customer_fee` value saved before this one (anything, including absent).
 * Returns why the save is refused, or `null`.
 */
export function customerFeeSignatureProblem(
  previous: unknown,
  next: CustomerFeeConfig,
  signerEmail: string,
  today: string,
): string | null {
  const signer = normalizeSignerEmail(signerEmail);
  const before = isPlainObject(previous) && isPlainObject(previous.by_country)
    ? previous.by_country
    : {};
  for (const [country, entry] of Object.entries(next.by_country ?? {})) {
    const earlier = isPlainObject(before[country]) ? before[country].reading : undefined;
    if (earlier !== undefined && canonicalJson(earlier) === canonicalJson(entry.reading)) continue;
    if (!signer) {
      return `by_country[${country}]: a reading can only be signed by an admin account with an email address`;
    }
    if (normalizeSignerEmail(entry.reading.owner_signed_by) !== signer) {
      return `by_country[${country}]: the reading must name you (${signer}) as its signer. `
        + 'Only the admin saving a reading can sign it.';
    }
    if (entry.reading.owner_signed_at !== today) {
      return `by_country[${country}]: the reading must be signed today (${today}, UTC).`;
    }
  }
  return null;
}
