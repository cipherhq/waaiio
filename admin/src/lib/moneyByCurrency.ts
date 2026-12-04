import { fmtCurrency } from '@/lib/formatters';

/**
 * Money per currency (admin redesign X3, Owner "Yes, fix separately"): sums
 * are kept apart by currency and never added across currencies. `null` is
 * money whose currency was not recorded.
 */
export type ByCurrency = Map<string | null, number>;

export function sumByCurrency<T>(rows: readonly T[], currencyOf: (row: T) => string | null | undefined, valueOf: (row: T) => number): ByCurrency {
  const out: ByCurrency = new Map();
  for (const row of rows) {
    const currency = currencyOf(row) || null;
    out.set(currency, (out.get(currency) || 0) + valueOf(row));
  }
  return out;
}

/**
 * One display line per currency: known currencies alphabetically, then
 * "currency not recorded". With no money at all, a single 0 in the shop's
 * home currency (as before).
 */
export function formatByCurrency(sums: ByCurrency, homeCurrency: string): string[] {
  if (sums.size === 0) return [fmtCurrency(0, homeCurrency)];
  return [...sums.entries()]
    .sort(([a], [b]) => (a === null ? 1 : b === null ? -1 : a.localeCompare(b)))
    .map(([currency, amount]) => currency ? fmtCurrency(amount, currency) : `${amount.toLocaleString()} (currency not recorded)`);
}
