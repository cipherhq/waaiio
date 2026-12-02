/**
 * Reseller money helpers (#1108 follow-up).
 *
 * Units: platform_fees.transaction_amount / fee_total / reseller_commission and
 * reseller_payouts.* are stored in MAJOR units (naira, dollars), never minor units.
 * Display code must not divide them by 100.
 *
 * Currency: a fee row's currency is its payment's currency (payments.currency, M466).
 * Amounts in different currencies are never added together; totals are kept per
 * currency. A row whose currency cannot be resolved is kept in its own
 * UNKNOWN_CURRENCY bucket rather than being folded into another currency.
 *
 * Shared by the main app (`@/shared/reseller-money`) and the admin panel
 * (`@shared/reseller-money`).
 */

export const UNKNOWN_CURRENCY = 'UNKNOWN';

/** Shown to the admin (preview and server refusal) when a payout period is not all in one known currency. */
export const MIXED_CURRENCY_PAYOUT_MESSAGE =
  'This period has commission in more than one currency, or a fee whose currency is unknown. A payout can only be in one currency, so it cannot be created for this period.';

/** Currency code -> amount in major units, exact to the cent. */
export type CurrencyTotals = Record<string, number>;

/** Major units -> integer cents. Non-numeric input counts as 0. */
export function toCents(amount: unknown): number {
  const n = Number(amount);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100);
}

/**
 * Reseller commission on one platform fee, in major units.
 * Rounded half-up to the cent (Owner 2026-11-18: money rounds to the cent) and
 * capped at the fee, so the commission can never exceed the fee Waaiio collected.
 * The commission rate itself is unchanged.
 */
export function computeResellerCommission(feeTotal: unknown, commissionPercentage: unknown): number {
  const feeCents = toCents(feeTotal);
  const pct = Number(commissionPercentage);
  if (feeCents <= 0 || !Number.isFinite(pct) || pct <= 0) return 0;
  // commission_percentage is DECIMAL(5,2): scale to an integer basis-point rate so
  // the product stays an exact integer before the single rounding step.
  const basisPoints = Math.round(pct * 100);
  const cents = Math.round((feeCents * basisPoints) / 10000);
  return Math.min(cents, feeCents) / 100;
}

/** Normalise a currency code; missing or blank becomes UNKNOWN_CURRENCY. */
export function normalizeCurrency(currency: unknown): string {
  if (typeof currency !== 'string') return UNKNOWN_CURRENCY;
  const code = currency.trim().toUpperCase();
  return code || UNKNOWN_CURRENCY;
}

/** Currency of a platform_fees row selected with `payments(currency)`. */
export function feeRowCurrency(row: { payments?: unknown }): string {
  const p = row.payments as { currency?: unknown } | { currency?: unknown }[] | null | undefined;
  const joined = Array.isArray(p) ? p[0] : p;
  return normalizeCurrency(joined?.currency);
}

/** Sum amounts per currency, exact to the cent. */
export function sumByCurrency<T>(
  rows: readonly T[],
  currencyOf: (row: T) => unknown,
  amountOf: (row: T) => unknown,
): CurrencyTotals {
  const cents = new Map<string, number>();
  for (const row of rows) {
    const code = normalizeCurrency(currencyOf(row));
    cents.set(code, (cents.get(code) || 0) + toCents(amountOf(row)));
  }
  const totals: CurrencyTotals = {};
  for (const [code, c] of cents) totals[code] = c / 100;
  return totals;
}

/** Add two per-currency totals. */
export function addTotals(a: CurrencyTotals, b: CurrencyTotals): CurrencyTotals {
  const out: CurrencyTotals = {};
  for (const code of new Set([...Object.keys(a), ...Object.keys(b)])) {
    out[code] = (toCents(a[code]) + toCents(b[code])) / 100;
  }
  return out;
}

/** a - b per currency, never below zero in any currency. */
export function subtractTotalsFloorZero(a: CurrencyTotals, b: CurrencyTotals): CurrencyTotals {
  const out: CurrencyTotals = {};
  for (const code of new Set([...Object.keys(a), ...Object.keys(b)])) {
    out[code] = Math.max(0, toCents(a[code]) - toCents(b[code])) / 100;
  }
  return out;
}

/** Non-zero entries, sorted by currency code (UNKNOWN last). */
export function totalsEntries(totals: CurrencyTotals): [string, number][] {
  return Object.entries(totals)
    .filter(([, amount]) => toCents(amount) !== 0)
    .sort(([a], [b]) => {
      if (a === UNKNOWN_CURRENCY) return 1;
      if (b === UNKNOWN_CURRENCY) return -1;
      return a.localeCompare(b);
    });
}

export function hasAnyAmount(totals: CurrencyTotals): boolean {
  return totalsEntries(totals).length > 0;
}

/** Format one amount in its own currency; UNKNOWN shows the number without a symbol. */
export function formatMoney(amount: number, currency: string): string {
  const fixed = (toCents(amount) / 100).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  if (currency === UNKNOWN_CURRENCY) return `${fixed} (currency unknown)`;
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(toCents(amount) / 100);
  } catch {
    return `${currency} ${fixed}`;
  }
}

/**
 * Format per-currency totals as one line per currency, joined with " · ".
 * Empty totals show "0" with no currency symbol, so no currency is implied.
 */
export function formatTotals(
  totals: CurrencyTotals,
  format: (amount: number, currency: string) => string = formatMoney,
): string {
  const entries = totalsEntries(totals);
  if (entries.length === 0) return '0';
  return entries.map(([code, amount]) => format(amount, code)).join(' · ');
}

/**
 * Sort key for a per-currency total in a sortable table column.
 * Rows group by currency set, then order by amount within it; amounts in
 * different currencies are never compared as if they were the same unit.
 */
export function totalsSortKey(totals: CurrencyTotals): string {
  const entries = totalsEntries(totals);
  if (entries.length === 0) return '';
  return entries
    .map(([code, amount]) => `${code}:${String(toCents(amount)).padStart(16, '0')}`)
    .join('|');
}
