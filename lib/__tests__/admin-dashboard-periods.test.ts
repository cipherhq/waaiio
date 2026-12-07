/**
 * Admin Dashboard periods and trends (requirements r5: F14, F38, F39, F44, S2a,
 * S16; Owner Q5 A). Pure functions: windows on the viewer's IANA clock,
 * half-open [from, to), weeks from Monday, rolling 7 x 24 h, and the trend
 * rounding and wording rules.
 */
import { describe, expect, it } from 'vitest';
import { canonicalTimeZone, isValidTimeZone, periodWindows, trend, weekWindows, weeklyRange, zonedTime } from '@/lib/admin/dashboard-periods';

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
const win = (period: Parameters<typeof periodWindows>[0], tz: string, now: string) => {
  const w = periodWindows(period, tz, Date.parse(now));
  return { from: iso(w.current.from), to: iso(w.current.to), prevFrom: iso(w.previous?.from ?? null), prevTo: iso(w.previous?.to ?? null), hasPrev: w.previous !== null };
};

describe('time zone (S2a)', () => {
  it('accepts IANA names and refuses anything else', () => {
    for (const tz of ['Africa/Lagos', 'Europe/London', 'America/Toronto', 'UTC', 'America/Argentina/Buenos_Aires']) expect(isValidTimeZone(tz)).toBe(true);
    for (const tz of ['Mars/Base', '+01:00', '', 'Africa/Lagos; drop', null, 7, 'x'.repeat(80)]) expect(isValidTimeZone(tz)).toBe(false);
  });

  it('turns a wall-clock time into the instant, across a clock change', () => {
    expect(iso(zonedTime('Africa/Lagos', 2026, 12, 1))).toBe('2026-11-30T23:00:00.000Z');
    expect(iso(zonedTime('Europe/London', 2026, 7, 1))).toBe('2026-06-30T23:00:00.000Z');
    expect(iso(zonedTime('Europe/London', 2026, 3, 29))).toBe('2026-03-29T00:00:00.000Z');
    expect(iso(zonedTime('Europe/London', 2026, 3, 30))).toBe('2026-03-29T23:00:00.000Z');
  });

  it('a day whose midnight is skipped starts at the first instant after the gap (America/Santiago)', () => {
    // 6 Sep 2026: Santiago moves from 00:00 (-04) straight to 01:00 (-03).
    expect(iso(zonedTime('America/Santiago', 2026, 9, 5))).toBe('2026-09-05T04:00:00.000Z');
    expect(iso(zonedTime('America/Santiago', 2026, 9, 6))).toBe('2026-09-06T04:00:00.000Z');
    expect(iso(zonedTime('America/Santiago', 2026, 9, 7))).toBe('2026-09-07T03:00:00.000Z');
    expect(win('today', 'America/Santiago', '2026-09-06T15:00:00.000Z').from).toBe('2026-09-06T04:00:00.000Z');
  });

  it('canonicalises the spelling of a zone name', () => {
    expect(canonicalTimeZone('europe/london')).toBe('Europe/London');
    expect(canonicalTimeZone('Africa/Lagos')).toBe('Africa/Lagos');
    expect(canonicalTimeZone('Mars/Base')).toBeNull();
    expect(canonicalTimeZone('+01:00')).toBeNull();
  });
});

describe('windows (F39)', () => {
  it('Q5 example: 00:30 on 1 Dec in Lagos is December in Lagos and November in London', () => {
    const now = '2026-11-30T23:30:00.000Z';
    expect(win('this_month', 'Africa/Lagos', now).from).toBe('2026-11-30T23:00:00.000Z');
    expect(win('this_month', 'Europe/London', now).from).toBe('2026-11-01T00:00:00.000Z');
  });

  it('This month on 31 Mar is compared with [1 Feb, 1 Mar) (no 31 Feb)', () => {
    expect(win('this_month', 'Europe/London', '2026-03-31T09:00:00.000Z')).toEqual({
      from: '2026-03-01T00:00:00.000Z', to: '2026-03-31T09:00:00.000Z',
      prevFrom: '2026-02-01T00:00:00.000Z', prevTo: '2026-03-01T00:00:00.000Z', hasPrev: true,
    });
    expect(win('this_month', 'Africa/Lagos', '2026-03-31T09:00:00.000Z').prevTo).toBe('2026-02-28T23:00:00.000Z');
  });

  it('This month on the 10th is compared with the 1st to the same day and time last month', () => {
    expect(win('this_month', 'Africa/Lagos', '2026-12-10T09:15:00.000Z')).toMatchObject({
      from: '2026-11-30T23:00:00.000Z', prevFrom: '2026-10-31T23:00:00.000Z', prevTo: '2026-11-10T09:15:00.000Z',
    });
  });

  it('Last month is a whole month, compared with the month before; January wraps to last year', () => {
    expect(win('last_month', 'Europe/London', '2026-03-10T12:00:00.000Z')).toEqual({
      from: '2026-02-01T00:00:00.000Z', to: '2026-03-01T00:00:00.000Z',
      prevFrom: '2026-01-01T00:00:00.000Z', prevTo: '2026-02-01T00:00:00.000Z', hasPrev: true,
    });
    expect(win('last_month', 'Europe/London', '2026-01-15T12:00:00.000Z')).toMatchObject({
      from: '2025-12-01T00:00:00.000Z', to: '2026-01-01T00:00:00.000Z', prevFrom: '2025-11-01T00:00:00.000Z',
    });
  });

  it('Today follows the wall clock on a clock-change day; Last 7 days is a rolling 7 x 24 h', () => {
    // London moves to summer time at 01:00 UTC on 29 Mar 2026.
    expect(win('today', 'Europe/London', '2026-03-29T12:00:00.000Z')).toEqual({
      from: '2026-03-29T00:00:00.000Z', to: '2026-03-29T12:00:00.000Z',
      prevFrom: '2026-03-28T00:00:00.000Z', prevTo: '2026-03-28T13:00:00.000Z', hasPrev: true,
    });
    expect(win('last_7_days', 'Europe/London', '2026-03-29T12:00:00.000Z')).toEqual({
      from: '2026-03-22T12:00:00.000Z', to: '2026-03-29T12:00:00.000Z',
      prevFrom: '2026-03-15T12:00:00.000Z', prevTo: '2026-03-22T12:00:00.000Z', hasPrev: true,
    });
    expect(win('today', 'Africa/Lagos', '2026-12-01T00:30:00.000Z').prevFrom).toBe('2026-11-29T23:00:00.000Z');
  });

  it('This year on 29 Feb is compared with up to 28 Feb last year', () => {
    expect(win('this_year', 'Europe/London', '2028-02-29T12:00:00.000Z')).toEqual({
      from: '2028-01-01T00:00:00.000Z', to: '2028-02-29T12:00:00.000Z',
      prevFrom: '2027-01-01T00:00:00.000Z', prevTo: '2027-02-28T12:00:00.000Z', hasPrev: true,
    });
  });

  it('All time has no start and no previous period', () => {
    expect(win('all_time', 'Africa/Lagos', '2026-12-07T10:00:00.000Z')).toEqual({
      from: null, to: '2026-12-07T10:00:00.000Z', prevFrom: null, prevTo: null, hasPrev: false,
    });
  });
});

describe('weekly range (F44)', () => {
  const now = Date.parse('2026-12-09T10:00:00.000Z'); // a Wednesday
  it('weeks start on Monday; at least 12 weeks', () => {
    const r = weeklyRange('this_month', periodWindows('this_month', 'Europe/London', now).current, 'Europe/London', now);
    expect(r.weeks).toHaveLength(12);
    expect(r.weeks.at(-1)).toBe('2026-12-07');
    expect(r.weeks[0]).toBe('2026-09-21');
    expect(new Date(r.from).toISOString()).toBe('2026-09-20T23:00:00.000Z'); // Monday 00:00 London summer time
    for (const w of r.weeks) expect(new Date(`${w}T00:00:00Z`).getUTCDay()).toBe(1);
  });
  it('This year and All time show the last 53 weeks at most', () => {
    expect(weeklyRange('this_year', periodWindows('this_year', 'Africa/Lagos', now).current, 'Africa/Lagos', now).weeks).toHaveLength(53);
    expect(weeklyRange('last_month', periodWindows('last_month', 'Africa/Lagos', now).current, 'Africa/Lagos', now).weeks).toHaveLength(12);
    expect(weeklyRange('all_time', periodWindows('all_time', 'Africa/Lagos', now).current, 'Africa/Lagos', now).weeks).toHaveLength(53);
  });
});

describe('week windows for the payment counts (F18)', () => {
  const H = 3600_000;
  it('a non-UTC zone: each week is [Monday 00:00, next Monday 00:00) on the viewer\'s clock; the last week ends now', () => {
    const now = Date.parse('2026-12-02T10:00:00Z');
    const w = weekWindows(['2026-11-23', '2026-11-30'], 'Africa/Lagos', now);
    expect(w.map(x => ({ week: x.week, from: iso(x.from), to: iso(x.to) }))).toEqual([
      { week: '2026-11-23', from: '2026-11-22T23:00:00.000Z', to: '2026-11-29T23:00:00.000Z' },
      { week: '2026-11-30', from: '2026-11-29T23:00:00.000Z', to: '2026-12-02T10:00:00.000Z' },
    ]);
  });

  it('a clock-change week (Europe/London, 29 Mar 2026) is 167 hours; the windows meet with no gap or overlap', () => {
    const now = Date.parse('2026-04-08T12:00:00Z');
    const w = weekWindows(['2026-03-23', '2026-03-30', '2026-04-06'], 'Europe/London', now);
    expect(w.map(x => iso(x.from))).toEqual(['2026-03-23T00:00:00.000Z', '2026-03-29T23:00:00.000Z', '2026-04-05T23:00:00.000Z']);
    expect(w[0].to - w[0].from).toBe(167 * H);
    expect(w[1].to - w[1].from).toBe(168 * H);
    expect(w[0].to).toBe(w[1].from);
    expect(w[1].to).toBe(w[2].from);
    expect(w[2].to).toBe(now);
  });

  it('autumn clock change (Europe/London, 25 Oct 2026): that week is 169 hours', () => {
    const w = weekWindows(['2026-10-19', '2026-10-26'], 'Europe/London', Date.parse('2026-10-27T00:00:00Z'));
    expect(iso(w[0].from)).toBe('2026-10-18T23:00:00.000Z');
    expect(iso(w[1].from)).toBe('2026-10-26T00:00:00.000Z');
    expect(w[0].to - w[0].from).toBe(169 * H);
  });
});

describe('trend (S16, F38)', () => {
  it('rounds half away from zero to a whole percent', () => {
    expect(trend(1125, 1000)).toEqual({ direction: 'up', percent: 13, capped: false });
    expect(trend(875, 1000)).toEqual({ direction: 'down', percent: 13, capped: false });
    expect(trend(1120, 1000)).toEqual({ direction: 'up', percent: 12, capped: false });
  });
  it('about the same, same, new, none, and 999%+', () => {
    expect(trend(1004, 1000)).toEqual({ direction: 'about_same' });
    expect(trend(1000, 1000)).toEqual({ direction: 'same' });
    expect(trend(5, 0)).toEqual({ direction: 'new' });
    expect(trend(0, 0)).toEqual({ direction: 'none' });
    expect(trend(10, null)).toEqual({ direction: 'none' });
    expect(trend(11000, 1)).toEqual({ direction: 'up', percent: 999, capped: true });
    expect(trend(0, 50)).toEqual({ direction: 'down', percent: 100, capped: false });
  });
});
