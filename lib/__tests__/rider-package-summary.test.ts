/**
 * M614 (Owner 2026-12-10; requirements r3 Q2, Q3, Q8, F2, F3, F8, F9, F17, W7, W7b, W12): the weight rules and the
 * order's package summary, in lib/products/package.ts.
 */
import { describe, expect, it } from 'vitest';
import {
  formatKg, packageText, parseCsvWeight, parseFormWeight, summarisePackage, weightInputText,
  CSV_WEIGHT_ERROR, WEIGHT_COMMA_ERROR, WEIGHT_RANGE_ERROR,
} from '@/lib/products/package';

describe('form weight (F2, F3, Q8)', () => {
  it('empty is not set', () => {
    expect(parseFormWeight('')).toEqual({ ok: true, grams: null });
    expect(parseFormWeight('   ')).toEqual({ ok: true, grams: null });
  });
  it('a point is the decimal mark; rounded to 0.1 kg first, then 0.1-1,000 kg is checked', () => {
    expect(parseFormWeight('4.5')).toEqual({ ok: true, grams: 4500 });
    expect(parseFormWeight('12')).toEqual({ ok: true, grams: 12000 });
    expect(parseFormWeight('0.15')).toEqual({ ok: true, grams: 200 });
    expect(parseFormWeight('0.149')).toEqual({ ok: true, grams: 100 });
    expect(parseFormWeight('0.05')).toEqual({ ok: true, grams: 100 });
    expect(parseFormWeight('0.04')).toEqual({ ok: false, error: WEIGHT_RANGE_ERROR });
    expect(parseFormWeight('1000')).toEqual({ ok: true, grams: 1_000_000 });
    expect(parseFormWeight('1000.04')).toEqual({ ok: true, grams: 1_000_000 });
    expect(parseFormWeight('1000.05')).toEqual({ ok: false, error: WEIGHT_RANGE_ERROR });
    for (const bad of ['0', '-1', 'abc', '4kg', '1e3', '4.5.1']) expect(parseFormWeight(bad), bad).toEqual({ ok: false, error: WEIGHT_RANGE_ERROR });
  });
  it('a comma is the decimal mark only with exactly one digit after it; any other comma is refused, never read as thousands', () => {
    expect(parseFormWeight('4,5')).toEqual({ ok: true, grams: 4500 });
    for (const bad of ['1,000', '1,250', '4,50', ',5', '4,', '1,000.5']) expect(parseFormWeight(bad), bad).toEqual({ ok: false, error: WEIGHT_COMMA_ERROR });
  });
  it('exact approved wording (W7, W7b, W12)', () => {
    expect(WEIGHT_RANGE_ERROR).toBe('Enter a weight between 0.1 and 1,000 kg, or leave it empty.');
    expect(WEIGHT_COMMA_ERROR).toBe("Use a point for decimals, like 4.5. Don't use commas in the weight.");
    expect(CSV_WEIGHT_ERROR).toBe('Weight must be a number of kg between 0.1 and 1000, with a point for decimals');
  });
  it('the box shows a saved weight so that it re-saves unchanged', () => {
    for (const g of [100, 1500, 12000, 1_000_000]) expect(parseFormWeight(weightInputText(g))).toEqual({ ok: true, grams: g });
    expect(weightInputText(null)).toBe('');
  });
});

describe('CSV weight (F7)', () => {
  it('point only, same rounding and range', () => {
    expect(parseCsvWeight('4.5')).toEqual({ ok: true, grams: 4500 });
    expect(parseCsvWeight('')).toEqual({ ok: true, grams: null });
    for (const bad of ['4,5', '0.04', '1001', 'x']) expect(parseCsvWeight(bad), bad).toEqual({ ok: false, error: CSV_WEIGHT_ERROR });
  });
});

describe('order summary (F8, F9, Q2, Q3) and the line (W8)', () => {
  it('the largest size among lines that have one', () => {
    expect(summarisePackage([{ quantity: 2, package_size: 'small' }, { quantity: 1, package_size: 'large' }, { quantity: 5, package_size: null }]).size).toBe('large');
    expect(summarisePackage([{ quantity: 1, package_size: null }]).size).toBeNull();
    expect(summarisePackage([]).size).toBeNull();
  });
  it('total weight only when every line has one', () => {
    expect(summarisePackage([{ quantity: 2, weight_grams: 1500 }, { quantity: 1, weight_grams: 500 }]).grams).toBe(3500);
    expect(summarisePackage([{ quantity: 2, weight_grams: 1500 }, { quantity: 1, weight_grams: null }]).grams).toBeNull();
    expect(summarisePackage([]).grams).toBeNull();
  });
  it('number format: one decimal at most, no trailing .0, thousands separator', () => {
    expect(formatKg(4500)).toBe('4.5 kg');
    expect(formatKg(12000)).toBe('12 kg');
    expect(formatKg(1_250_000)).toBe('1,250 kg');
    expect(formatKg(999_999_000)).toBe('999,999 kg');
  });
  it('the line text: both parts, one part, or none', () => {
    expect(packageText({ size: 'medium', grams: 3500 })).toBe('Medium · 3.5 kg');
    expect(packageText({ size: 'medium', grams: null })).toBe('Medium');
    expect(packageText({ size: null, grams: 3500 })).toBe('3.5 kg');
    expect(packageText({ size: null, grams: null })).toBeNull();
    expect(packageText(null)).toBeNull();
  });
});
