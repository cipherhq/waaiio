/**
 * get_customer_history returns a booking's SQL DATE cast to timestamptz, so the
 * booking day arrives as midnight of the database session's zone, e.g.
 * "2026-12-30T00:00:00+00:00". The merchant's customer history formatted that as an
 * instant in the browser's zone, so merchants behind UTC saw the booking a day early
 * (reviewer A on PR #1697, 2026-12-30). Order and payment rows are real timestamps
 * and must still follow the viewer's zone. Each case runs behind and ahead of UTC.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { formatHistoryEventDate } from '@/lib/utils/calendar-date';

const OPTS = { day: 'numeric', month: 'short', year: 'numeric' } as const;

describe.each(['America/New_York', 'Pacific/Honolulu', 'Africa/Lagos', 'Pacific/Auckland'])(
  'customer history dates (TZ=%s)',
  (zone) => {
    const originalTz = process.env.TZ;
    beforeEach(() => { process.env.TZ = zone; });
    afterEach(() => {
      if (originalTz === undefined) delete process.env.TZ;
      else process.env.TZ = originalTz;
    });

    it('the process really runs in this zone', () => {
      expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe(zone);
    });

    it.each([
      ['2026-12-30T00:00:00+00:00', '30 Dec 2026'],
      ['2026-01-01T00:00:00+00:00', '1 Jan 2026'],
      ['2026-01-01T00:00:00Z', '1 Jan 2026'],
      // A database session in another zone still writes that zone's midnight.
      ['2026-01-01T00:00:00+01:00', '1 Jan 2026'],
      ['2026-01-01 00:00:00-05', '1 Jan 2026'],
    ])('booking day %s shows as %s', (eventDate, expected) => {
      expect(formatHistoryEventDate('booking', eventDate, 'en-GB', OPTS)).toBe(expected);
    });

    it('order and payment rows still show the instant in the viewer zone', () => {
      const instant = '2026-12-30T23:30:00+00:00';
      const local = new Date(instant).toLocaleDateString('en-GB', OPTS);
      expect(formatHistoryEventDate('order', instant, 'en-GB', OPTS)).toBe(local);
      expect(formatHistoryEventDate('payment', instant, 'en-GB', OPTS)).toBe(local);
      // An order made at exactly midnight UTC is still an instant, not a calendar day.
      const midnight = '2026-12-30T00:00:00+00:00';
      expect(formatHistoryEventDate('order', midnight, 'en-GB', OPTS))
        .toBe(new Date(midnight).toLocaleDateString('en-GB', OPTS));
    });

    it('a booking value that is not a midnight cast is shown as an instant', () => {
      const instant = '2026-12-30T09:15:00+00:00';
      expect(formatHistoryEventDate('booking', instant, 'en-GB', OPTS))
        .toBe(new Date(instant).toLocaleDateString('en-GB', OPTS));
    });

    it('keeps the merchant locale for booking days', () => {
      expect(formatHistoryEventDate('booking', '2026-12-30T00:00:00+00:00', 'en-US', OPTS)).toBe('Dec 30, 2026');
    });
  },
);
