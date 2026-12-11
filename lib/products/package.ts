/**
 * Package size and weight per product, for delivery riders (M614; Owner 2026-12-10; requirements r3 Q1-Q9, W1-W14).
 *
 * products.package_size: 'small' | 'medium' | 'large' | NULL (not set).
 * products.weight_grams: one item, packed, in whole grams | NULL (not set).
 *
 * The shop types kg. The value is rounded to the nearest 0.1 kg FIRST, and the rounded value must then be
 * 0.1 to 1,000 kg (Q8), so 0.04 is refused and 0.05 saves 0.1. The database CHECK is the same range in grams
 * (100 to 1,000,000).
 */

export const PACKAGE_SIZES = ['small', 'medium', 'large'] as const;
export type PackageSize = (typeof PACKAGE_SIZES)[number];

/** Display word per size (English; translated on a shop's own number like the rest of a rider message). */
export const PACKAGE_SIZE_LABEL: Record<PackageSize, string> = { small: 'Small', medium: 'Medium', large: 'Large' };

export const MIN_WEIGHT_GRAMS = 100;
export const MAX_WEIGHT_GRAMS = 1_000_000;

/** W7 and W7b: the form's weight errors. */
export const WEIGHT_RANGE_ERROR = 'Enter a weight between 0.1 and 1,000 kg, or leave it empty.';
export const WEIGHT_COMMA_ERROR = "Use a point for decimals, like 4.5. Don't use commas in the weight.";

/** W11, W12, W14: CSV row errors. */
export const CSV_SIZE_ERROR = 'Size must be small, medium or large';
export const CSV_WEIGHT_ERROR = 'Weight must be a number of kg between 0.1 and 1000, with a point for decimals';
export const CSV_COLUMNS_ERROR = 'This row has a different number of columns from the header. Check for commas inside a value.';

export function isPackageSize(value: unknown): value is PackageSize {
  return typeof value === 'string' && (PACKAGE_SIZES as readonly string[]).includes(value);
}

export function isWeightGrams(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= MIN_WEIGHT_GRAMS && value <= MAX_WEIGHT_GRAMS;
}

export type WeightResult = { ok: true; grams: number | null } | { ok: false; error: string };

/** kg text with a point as the decimal mark → grams rounded to 100 g, or null when not a plain number. */
function pointKgToGrams(text: string): number | null {
  if (!/^(\d+(\.\d*)?|\.\d+)$/.test(text)) return null;
  // Round to 0.1 kg on the decimal text itself, so 0.15 rounds to 0.2 (no binary float drift).
  const [whole, frac = ''] = text.split('.');
  const tenths = Number(whole || '0') * 10 + Number((frac + '00').slice(0, 1)) + (Number((frac + '00')[1]) >= 5 ? 1 : 0);
  return tenths * 100;
}

/**
 * Form weight (F2-F3). Empty = not set. A comma is the decimal mark only when exactly one digit follows it
 * ("4,5" = 4.5); any other comma ("1,000", "1,250", "4,50") is refused with W7b, never read as a thousands
 * separator. A point used as a thousands separator ("1.000") reads as 1 kg, as everywhere a point is the decimal mark.
 */
export function parseFormWeight(input: string): WeightResult {
  const text = input.trim();
  if (!text) return { ok: true, grams: null };
  let plain = text;
  if (text.includes(',')) {
    if (!/^\d+,\d$/.test(text)) return { ok: false, error: WEIGHT_COMMA_ERROR };
    plain = text.replace(',', '.');
  }
  const grams = pointKgToGrams(plain);
  if (grams === null || !isWeightGrams(grams)) return { ok: false, error: WEIGHT_RANGE_ERROR };
  return { ok: true, grams };
}

/** CSV weight_kg (F7): a point is the only decimal mark; same rounding and range as the form. */
export function parseCsvWeight(input: string): WeightResult {
  const text = input.trim();
  if (!text) return { ok: true, grams: null };
  const grams = pointKgToGrams(text);
  if (grams === null || !isWeightGrams(grams)) return { ok: false, error: CSV_WEIGHT_ERROR };
  return { ok: true, grams };
}

/** The form's weight box text for a saved value: "1.5", "12", "1000" (no thousands separator, so it re-saves as is). */
export function weightInputText(grams: number | null | undefined): string {
  if (grams == null) return '';
  return String(Math.round(grams / 100) / 10);
}

/** Display: at most one decimal, no trailing ".0", thousands separator ("4.5 kg", "12 kg", "1,250 kg"). */
export function formatKg(grams: number): string {
  const kg = Math.round(grams / 100) / 10;
  return `${kg.toLocaleString('en-US', { maximumFractionDigits: 1 })} kg`;
}

export interface PackageLineInput {
  quantity: number;
  package_size?: string | null;
  weight_grams?: number | null;
}

export interface PackageSummary {
  size: PackageSize | null;
  grams: number | null;
}

/**
 * The order's size and weight from ALL its lines (F8-F9, Q2-Q3): the largest size among lines that have one;
 * the total weight (quantity × weight) only when every line has a weight. Values are the products' current ones (F10).
 */
export function summarisePackage(lines: PackageLineInput[]): PackageSummary {
  let rank = -1;
  for (const line of lines) {
    if (isPackageSize(line.package_size)) rank = Math.max(rank, PACKAGE_SIZES.indexOf(line.package_size));
  }
  const everyLineWeighed = lines.length > 0 && lines.every(l => typeof l.weight_grams === 'number' && l.weight_grams > 0);
  const grams = everyLineWeighed
    ? lines.reduce((sum, l) => sum + Math.max(0, Math.trunc(l.quantity || 0)) * (l.weight_grams as number), 0)
    : null;
  return { size: rank >= 0 ? PACKAGE_SIZES[rank] : null, grams: grams && grams > 0 ? grams : null };
}

/** W8 without the emoji: "Medium · 4.5 kg", "Medium", "4.5 kg", or null when neither is known. */
export function packageText(summary: PackageSummary | null | undefined): string | null {
  if (!summary) return null;
  const parts = [summary.size ? PACKAGE_SIZE_LABEL[summary.size] : null, summary.grams ? formatKg(summary.grams) : null].filter(Boolean);
  return parts.length ? parts.join(' · ') : null;
}

/**
 * The two columns the product form saves (F1-F3a). An untouched weight box (weight_input undefined) keeps the saved
 * weight exactly, so editing only the name, price or stock never changes size or weight. Typed text is checked (W7/W7b).
 */
export function packageFieldsForSave(form: { package_size?: string | null; weight_grams?: number | null; weight_input?: string }):
  { ok: true; fields: { package_size: PackageSize | null; weight_grams: number | null } } | { ok: false; error: string } {
  const weight: WeightResult = form.weight_input === undefined ? { ok: true, grams: form.weight_grams ?? null } : parseFormWeight(form.weight_input);
  if (!weight.ok) return weight;
  return { ok: true, fields: { package_size: isPackageSize(form.package_size) ? form.package_size : null, weight_grams: weight.grams } };
}
