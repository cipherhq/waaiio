/** fmtCurrency (admin Dashboard requirements r5, F30): whole amounts, cents, and the CAD option. */
import { describe, expect, it } from 'vitest';
import { fmtCurrency } from '../formatters';

/** Intl may put a non-breaking space in some locales. */
const f = (...args: Parameters<typeof fmtCurrency>) => fmtCurrency(...args).replace(/ /g, ' ');

describe('fmtCurrency', () => {
  it('prints whole amounts without cents and two decimals with them', () => {
    expect(f(0, 'USD')).toBe('$0');
    expect(f(12400, 'NGN')).toBe('₦12,400');
    expect(f(12.5, 'GBP')).toBe('£12.50');
  });

  it('distinctSymbol prints CAD as "CA$"; without it CAD is unchanged ("$5")', () => {
    expect(f(5, 'CAD', { distinctSymbol: true })).toBe('CA$5');
    expect(f(5, 'CAD')).toBe('$5');
    expect(f(5, 'USD', { distinctSymbol: true })).toBe('$5');
    expect(f(12400, 'NGN', { distinctSymbol: true })).toBe('₦12,400');
  });
});
