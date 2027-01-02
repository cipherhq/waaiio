/** fmtCurrency (admin Dashboard requirements r5, F30): whole amounts, cents, and the CAD option. */
import { afterEach, describe, expect, it } from 'vitest';
import { fmtCurrency, fmtDate } from '../formatters';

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

describe('fmtDate (#1722)', () => {
  const realTZ = process.env.TZ;
  // Assigning undefined to an env key stores the string "undefined", so delete it when TZ was unset.
  afterEach(() => { if (realTZ === undefined) delete process.env.TZ; else process.env.TZ = realTZ; });

  it.each(['America/New_York', 'America/Los_Angeles', 'UTC', 'Africa/Lagos', 'Pacific/Kiritimati'])(
    'a date-only value shows the stored day in %s',
    tz => {
      process.env.TZ = tz;
      expect(fmtDate('2027-01-01')).toBe('1 Jan 2027');
      expect(fmtDate('2026-12-31')).toBe('31 Dec 2026');
      expect(fmtDate('2027-01-04')).toBe('4 Jan 2027');
    },
  );

  it('timestamps are still shown in the viewer time zone', () => {
    process.env.TZ = 'America/New_York';
    expect(fmtDate('2027-01-01T03:00:00Z')).toBe('31 Dec 2026');
    process.env.TZ = 'Africa/Lagos';
    expect(fmtDate('2027-01-01T03:00:00Z')).toBe('1 Jan 2027');
  });
});
