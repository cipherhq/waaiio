/**
 * F11 (admin redesign): when a list page could not load every row, its
 * summary cards say they cover the loaded rows only.
 *
 * The API answers at most 1,000 rows per read. A browser read with no limit
 * that comes back with 1,000 rows was very likely cut short.
 */
export const API_ROW_CAP = 1000;

export function ofLoadedRows(label: string, capped: boolean): string {
  return capped ? `${label} (of loaded rows)` : label;
}
