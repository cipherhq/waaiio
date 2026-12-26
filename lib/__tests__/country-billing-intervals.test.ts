/**
 * Unit tests for resolveCountryIntervals / isIntervalEnabled (F18/S12 slice 2, M705).
 *
 * The gate decides which billing intervals a country may START a new purchase on. 'month' is always
 * allowed; a missing/malformed config, or a country with no valid list and no valid default, is
 * month-only. These assert that fail-closed behaviour without any database.
 */
import { describe, it, expect } from 'vitest';
import {
  resolveCountryIntervals,
  isIntervalEnabled,
  ALL_BILLING_INTERVALS,
  billingPeriodEndFrom,
  type CountryIntervalsConfig,
} from '@/lib/payments/billingInterval';

describe('billingPeriodEndFrom (F18/S12 slice 5 — interval-correct term end)', () => {
  const start = new Date('2026-01-15T00:00:00.000Z');
  it('keeps month at exactly +30 days (live monthly path byte-for-byte)', () => {
    expect(billingPeriodEndFrom(start, 'month').toISOString()).toBe('2026-02-14T00:00:00.000Z');
  });
  it('adds 3 calendar months for quarter', () => {
    expect(billingPeriodEndFrom(start, 'quarter').toISOString()).toBe('2026-04-15T00:00:00.000Z');
  });
  it('adds 12 calendar months for year — a yearly term grants a year, not a month', () => {
    expect(billingPeriodEndFrom(start, 'year').toISOString()).toBe('2027-01-15T00:00:00.000Z');
  });
  it('does not mutate the input date', () => {
    const s = new Date('2026-01-15T00:00:00.000Z');
    billingPeriodEndFrom(s, 'year');
    expect(s.toISOString()).toBe('2026-01-15T00:00:00.000Z');
  });
});

describe('resolveCountryIntervals (F18/S12 per-country interval gate)', () => {
  it('is month-only when the config is null/undefined/empty (inert default)', () => {
    expect(resolveCountryIntervals(null, 'NG')).toEqual(['month']);
    expect(resolveCountryIntervals(undefined, 'NG')).toEqual(['month']);
    expect(resolveCountryIntervals({}, 'NG')).toEqual(['month']);
  });

  it('enables a country only when its list is set', () => {
    const cfg: CountryIntervalsConfig = { by_country: { NG: ['month', 'quarter', 'year'] } };
    expect(resolveCountryIntervals(cfg, 'NG')).toEqual(['month', 'quarter', 'year']);
    // A country with no entry stays month-only.
    expect(resolveCountryIntervals(cfg, 'GB')).toEqual(['month']);
  });

  it('prefers the per-country list over the default', () => {
    const cfg: CountryIntervalsConfig = {
      default: ['month', 'year'],
      by_country: { NG: ['month', 'quarter'] },
    };
    expect(resolveCountryIntervals(cfg, 'NG')).toEqual(['month', 'quarter']);
    // A country not listed falls back to default.
    expect(resolveCountryIntervals(cfg, 'US')).toEqual(['month', 'year']);
  });

  it('always includes month even when the list omits it', () => {
    const cfg: CountryIntervalsConfig = { by_country: { NG: ['quarter'] } };
    expect(resolveCountryIntervals(cfg, 'NG')).toEqual(['month', 'quarter']);
  });

  it('returns the enabled set in canonical order (month, quarter, year)', () => {
    const cfg: CountryIntervalsConfig = { by_country: { NG: ['year', 'quarter', 'month'] } };
    expect(resolveCountryIntervals(cfg, 'NG')).toEqual(['month', 'quarter', 'year']);
  });

  it('fails closed to month-only when a list has an invalid element', () => {
    // A bad element invalidates the whole list; with no valid default it is month-only.
    const cfg = { by_country: { NG: ['month', 'weekly'] } } as unknown as CountryIntervalsConfig;
    expect(resolveCountryIntervals(cfg, 'NG')).toEqual(['month']);
  });

  it('fails closed when a list is not an array, falling back to a valid default', () => {
    const cfg = {
      default: ['month', 'year'],
      by_country: { NG: 'quarter' },
    } as unknown as CountryIntervalsConfig;
    // NG's value is not an array → ignored → default used.
    expect(resolveCountryIntervals(cfg, 'NG')).toEqual(['month', 'year']);
  });

  it('is month-only for a null country unless a valid default is set', () => {
    expect(resolveCountryIntervals({ by_country: { NG: ['month', 'year'] } }, null)).toEqual(['month']);
    expect(resolveCountryIntervals({ default: ['month', 'year'] }, null)).toEqual(['month', 'year']);
  });

  it('exposes the canonical interval list with month first', () => {
    expect(ALL_BILLING_INTERVALS).toEqual(['month', 'quarter', 'year']);
  });
});

describe('isIntervalEnabled', () => {
  const cfg: CountryIntervalsConfig = { by_country: { NG: ['month', 'quarter'] } };
  it('month is always enabled, even with no config', () => {
    expect(isIntervalEnabled(null, 'NG', 'month')).toBe(true);
    expect(isIntervalEnabled(cfg, 'GB', 'month')).toBe(true);
  });
  it('a non-month interval is enabled only where configured', () => {
    expect(isIntervalEnabled(cfg, 'NG', 'quarter')).toBe(true);
    expect(isIntervalEnabled(cfg, 'NG', 'year')).toBe(false);
    expect(isIntervalEnabled(cfg, 'GB', 'quarter')).toBe(false);
  });
  it('an unknown interval is never enabled', () => {
    expect(isIntervalEnabled(cfg, 'NG', 'weekly')).toBe(false);
  });
});
