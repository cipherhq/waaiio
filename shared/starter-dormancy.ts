/**
 * The quiet-shop pause setting (`starter_dormancy`, F19; read by M713 and lib/bot/quiet-shop.ts).
 *
 * Shape, the one M713's `country_dormancy_setting` reads:
 *   { enabled?: boolean, months?: whole number, by_country?: { "NG": { enabled?: boolean, months?: whole number } } }
 * A country entry is shallow-merged over the global values. Anything unset means off, and
 * months defaults to 2 (M713). Nothing here switches the pause on: an absent key, or a country
 * without `enabled: true`, stays off.
 *
 * This is the TypeScript mirror of the database validator `private.starter_dormancy_problem`
 * (M718). The database check is the final gate; the screen and the API route use this one so a
 * bad value is refused before the admin spends a step-up code.
 */

export const STARTER_DORMANCY_KEY = 'starter_dormancy';

/** Months a shop may stay quiet before its bot pauses. Whole numbers only. */
export const STARTER_DORMANCY_MIN_MONTHS = 1;
export const STARTER_DORMANCY_MAX_MONTHS = 120;
/** M713's default when no months value is set. */
export const STARTER_DORMANCY_DEFAULT_MONTHS = 2;

export interface StarterDormancyCountry {
  enabled?: boolean;
  months?: number;
}

export interface StarterDormancyConfig extends StarterDormancyCountry {
  by_country?: Record<string, StarterDormancyCountry>;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function entryProblem(entry: Record<string, unknown>, allowByCountry: boolean): string | null {
  for (const k of Object.keys(entry)) {
    if (k !== 'enabled' && k !== 'months' && !(allowByCountry && k === 'by_country')) {
      return `unknown key "${k}"`;
    }
  }
  if ('enabled' in entry && typeof entry.enabled !== 'boolean') return 'enabled must be true or false';
  if ('months' in entry) {
    const m = entry.months;
    if (typeof m !== 'number' || !Number.isInteger(m)) return 'months must be a whole number';
    if (m < STARTER_DORMANCY_MIN_MONTHS || m > STARTER_DORMANCY_MAX_MONTHS) {
      return `months must be between ${STARTER_DORMANCY_MIN_MONTHS} and ${STARTER_DORMANCY_MAX_MONTHS}`;
    }
  }
  return null;
}

/** The first problem with a `starter_dormancy` value, or null when it is valid. */
export function starterDormancyProblem(value: unknown): string | null {
  if (!isPlainObject(value)) return 'starter_dormancy must be an object';
  const top = entryProblem(value, true);
  if (top) return top;
  if ('by_country' in value) {
    const bc = value.by_country;
    if (!isPlainObject(bc)) return 'by_country must be an object';
    for (const [cc, entry] of Object.entries(bc)) {
      if (!/^[A-Z]{2}$/.test(cc)) return `by_country: invalid country "${cc}"`;
      if (!isPlainObject(entry)) return `by_country[${cc}] must be an object`;
      const p = entryProblem(entry, false);
      if (p) return `by_country[${cc}]: ${p}`;
    }
  }
  return null;
}
