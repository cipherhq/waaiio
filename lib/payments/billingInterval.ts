/**
 * Shared per-country billing-interval gate (Nigeria pricing build, requirements F18/S12).
 *
 * Which billing intervals a country may START a new purchase on. By default every country is
 * month-only. M705 adds an optional `country_intervals` key to the versioned commercial config that
 * enables longer cadences — globally (`default`) and/or per country (`by_country`) — so a country can
 * be switched on later without code. Shape:
 *   { default?: ["month", ...], by_country?: { "NG": ["month","quarter","year"], ... } }
 * Each value lists the ENABLED intervals for that scope.
 *
 * Resolution: for a country take the per-country list if set and valid, else the global `default` list
 * if set and valid, else none. 'month' is ALWAYS allowed, whatever the config says, and a missing,
 * malformed or unreadable config means month-only — so the gate fails closed to month-only rather than
 * ever opening a cadence by accident. The result is the enabled set in stable order (month, quarter,
 * year).
 *
 * The gate decides NEW purchases only (subscribe / starting checkout). It must NOT be used to re-judge
 * a payment already in flight or a renewal: the chosen interval and expected amount are pinned
 * server-side at checkout initiation (like the fee basis), and verify/webhook/renewal honour what was
 * recorded, so switching an interval off never strands money already taken. Callers that pin and honour
 * that basis land in later slices; this resolver only answers "may this country start interval X now?".
 */

export type BillingInterval = 'month' | 'quarter' | 'year';

/** Every interval the system knows, in canonical order. 'month' is always enabled. */
export const ALL_BILLING_INTERVALS: readonly BillingInterval[] = ['month', 'quarter', 'year'];

/**
 * How many months one billing interval prepays: month 1, quarter 3, year 12. Used by the expected-price
 * authority to scale the monthly price before the interval discount (F18/S12(f)). Pure; no config.
 */
export function intervalMonths(interval: BillingInterval): number {
  switch (interval) {
    case 'quarter':
      return 3;
    case 'year':
      return 12;
    case 'month':
    default:
      return 1;
  }
}

/**
 * The period end for a paid term that starts at `start` and runs for one billing interval. Month keeps the
 * long-standing fixed 30-day window byte-for-byte (so the live monthly path is unchanged); quarter and year
 * add the matching number of CALENDAR months (3 and 12) so a longer cadence grants its full span instead of a
 * month (F18/S12 slice 5 — the binding carry-forward). Pure; returns a new Date (the input is not mutated).
 * Used where a handler derives the term itself (Paystack confirmation, the Stripe/renewal fallback); when the
 * provider reports its own period end, prefer that. Computed in UTC so the result is TZ/DST-independent.
 */
export function billingPeriodEndFrom(start: Date, interval: BillingInterval): Date {
  const end = new Date(start.getTime());
  if (interval === 'month') {
    end.setUTCDate(end.getUTCDate() + 30);
  } else {
    end.setUTCMonth(end.getUTCMonth() + intervalMonths(interval));
  }
  return end;
}

export interface CountryIntervalsConfig {
  default?: string[];
  by_country?: Record<string, string[] | undefined>;
}

function validList(v: unknown): v is string[] {
  return (
    Array.isArray(v) &&
    v.every((x) => typeof x === 'string' && (ALL_BILLING_INTERVALS as readonly string[]).includes(x))
  );
}

/**
 * The billing intervals a country may start a new purchase on. Always includes 'month'. Returns the
 * enabled set in canonical order. A null/undefined/malformed config, or a country with no valid list
 * and no valid default, yields ['month'] (month-only).
 */
export function resolveCountryIntervals(
  config: CountryIntervalsConfig | null | undefined,
  country: string | null | undefined,
): BillingInterval[] {
  const enabled = new Set<BillingInterval>(['month']); // month is always allowed
  if (config && typeof config === 'object') {
    const byCountry = country ? config.by_country?.[country] : undefined;
    const list = validList(byCountry) ? byCountry : validList(config.default) ? config.default : undefined;
    if (list) {
      for (const x of list) {
        if ((ALL_BILLING_INTERVALS as readonly string[]).includes(x)) enabled.add(x as BillingInterval);
      }
    }
  }
  return ALL_BILLING_INTERVALS.filter((i) => enabled.has(i));
}

/** Whether a country may start a new purchase on a given interval. 'month' is always true. */
export function isIntervalEnabled(
  config: CountryIntervalsConfig | null | undefined,
  country: string | null | undefined,
  interval: string,
): boolean {
  return (ALL_BILLING_INTERVALS as readonly string[]).includes(interval)
    ? resolveCountryIntervals(config, country).includes(interval as BillingInterval)
    : false;
}
