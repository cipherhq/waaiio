/**
 * F18/S12(f) slice 4 — pure interval-pricing arithmetic: `intervalMonths` and `expectedIntervalMinor`.
 *
 * These are the building blocks the server-side amount authority (resolveExpectedPlanPrice) uses to check
 * a provider payment against the interval-correct plan price. The test uses SYNTHETIC monthly prices and
 * asserts the FORMULA, not any country's real figures:
 *   - month  → round(monthly * 100), no discount (byte-for-byte the pre-F18 behaviour).
 *   - quarter → floor(monthly * 3 * (1 - d/100)) * 100.
 *   - year    → floor(monthly * 12 * (1 - d/100)) * 100.
 * The discounted multi-month total is truncated to whole MAJOR units, to the merchant's benefit, and a bad
 * discount percentage fails safe to 0 so it can never widen or invert the discount.
 */
import { describe, it, expect } from 'vitest';
import { intervalMonths } from '@/lib/payments/billingInterval';
import { expectedIntervalMinor } from '@/lib/payments/subscription-expected-price';

describe('intervalMonths', () => {
  it('maps each cadence to the months it prepays', () => {
    expect(intervalMonths('month')).toBe(1);
    expect(intervalMonths('quarter')).toBe(3);
    expect(intervalMonths('year')).toBe(12);
  });
});

describe('expectedIntervalMinor', () => {
  it('month is the pre-F18 behaviour: round to minor units, discount ignored', () => {
    expect(expectedIntervalMinor(1000, 'month', 0)).toBe(100000);
    // A monthly price with a subunit still rounds, not floors.
    expect(expectedIntervalMinor(29.99, 'month', 0)).toBe(2999);
    // Discount is never applied to the monthly cadence.
    expect(expectedIntervalMinor(1000, 'month', 99)).toBe(100000);
  });

  it('quarter prepays 3 months less the quarterly discount, truncated to major units', () => {
    expect(expectedIntervalMinor(1000, 'quarter', 0)).toBe(300000);
    // 1000 * 3 * 0.95 = 2850.00 → 285000 minor.
    expect(expectedIntervalMinor(1000, 'quarter', 5)).toBe(285000);
    // 333 * 3 * 0.95 = 949.05 → floor 949 → 94900 minor (0.05 major dropped to merchant benefit).
    expect(expectedIntervalMinor(333, 'quarter', 5)).toBe(94900);
  });

  it('year prepays 12 months less the annual discount, truncated to major units', () => {
    expect(expectedIntervalMinor(1000, 'year', 0)).toBe(1200000);
    // 1000 * 12 * 0.9 = 10800.00 → 1080000 minor.
    expect(expectedIntervalMinor(1000, 'year', 10)).toBe(1080000);
    // 1999 * 12 * 0.9 = 21589.2 → floor 21589 → 2158900 minor (0.2 major dropped to merchant benefit).
    expect(expectedIntervalMinor(1999, 'year', 10)).toBe(2158900);
  });

  it('a bad discount percentage fails safe: never widens or inverts', () => {
    expect(expectedIntervalMinor(1000, 'quarter', Number.NaN)).toBe(300000); // NaN → 0
    expect(expectedIntervalMinor(1000, 'quarter', -5)).toBe(300000); // negative → 0
    expect(expectedIntervalMinor(1000, 'year', 150)).toBe(0); // > 100 → clamped to 100 → free
    expect(expectedIntervalMinor(1000, 'quarter', 5.9)).toBe(285000); // fractional → truncated to 5
  });
});
