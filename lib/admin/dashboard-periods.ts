/**
 * Admin Dashboard periods, windows and trends (requirements r5: F13, F14, F38,
 * F39, F44, S2a, S16; Owner Q5 A).
 *
 * Every window is half-open [from, to) on the viewer's IANA clock. Weeks start
 * on Monday. "Last 7 days" is a rolling 7 x 24 hours; the calendar periods
 * follow the wall clock (a day is 00:00 to 00:00 local, even on a clock-change
 * day). No date library: the zone offset comes from Intl.
 */

export const DASHBOARD_PERIODS = ['today', 'last_7_days', 'this_month', 'last_month', 'this_year', 'all_time'] as const;
export type DashboardPeriod = (typeof DASHBOARD_PERIODS)[number];

export const isDashboardPeriod = (v: unknown): v is DashboardPeriod =>
  typeof v === 'string' && (DASHBOARD_PERIODS as readonly string[]).includes(v);

/**
 * The canonical spelling of a valid zone name ("europe/london" -> "Europe/London"),
 * used for the windows, the SQL call and the cache key; null when invalid (400).
 */
export function canonicalTimeZone(tz: unknown): string | null {
  if (!isValidTimeZone(tz)) return null;
  const canonical = new Intl.DateTimeFormat('en', { timeZone: tz }).resolvedOptions().timeZone;
  return isValidTimeZone(canonical) ? canonical : null;
}

/** A valid IANA time zone name (S2a); anything else is refused with 400. */
export function isValidTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || tz.length === 0 || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
  } catch {
    return false;
  }
  // Intl also accepts fixed offsets ("+01:00"); keep zone names only (Area/City, or UTC).
  return /^[A-Za-z][A-Za-z_]*(\/[A-Za-z0-9_+-]+){0,2}$/.test(tz);
}

type Wall = { y: number; m: number; d: number; h: number; mi: number; s: number; ms: number };

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string) {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    formatters.set(tz, f);
  }
  return f;
}

/** The wall-clock time in `tz` at an instant. */
export function wallClock(ms: number, tz: string): Wall {
  const parts: Record<string, number> = {};
  for (const p of formatter(tz).formatToParts(new Date(ms))) if (p.type !== 'literal') parts[p.type] = Number(p.value);
  return { y: parts.year, m: parts.month, d: parts.day, h: parts.hour, mi: parts.minute, s: parts.second, ms: ((ms % 1000) + 1000) % 1000 };
}

const offsetAt = (ms: number, tz: string) => {
  const w = wallClock(ms, tz);
  return Date.UTC(w.y, w.m - 1, w.d, w.h, w.mi, w.s, w.ms) - ms;
};

/**
 * The instant at which the wall clock in `tz` shows this time. Out-of-range
 * days and months roll over (day 0 = last day of the month before), as Date.UTC.
 */
export function zonedTime(tz: string, y: number, m: number, d: number, h = 0, mi = 0, s = 0, ms = 0): number {
  const guess = Date.UTC(y, m - 1, d, h, mi, s, ms);
  const first = guess - offsetAt(guess, tz);
  const second = guess - offsetAt(first, tz);
  // A wall time inside a forward clock change does not exist (e.g. 00:00 when
  // America/Santiago jumps to 01:00): use the first instant after the gap.
  const w = wallClock(second, tz);
  const gap = guess - Date.UTC(w.y, w.m - 1, w.d, w.h, w.mi, w.s, w.ms);
  return gap > 0 ? second + gap : second;
}

const daysInMonth = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
/** Normalise a (year, month) pair whose month may be below 1. */
const ym = (y: number, m: number) => { const t = new Date(Date.UTC(y, m - 1, 1)); return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1 }; };

const DAY = 24 * 60 * 60 * 1000;

export type Window = { from: number | null; to: number };
export type PeriodWindows = { current: Window; previous: Window | null };

/** The period's window and the window it is compared with (F39). */
export function periodWindows(period: DashboardPeriod, tz: string, now: number): PeriodWindows {
  const w = wallClock(now, tz);
  const at = (y: number, m: number, d: number, keepTime = false) =>
    keepTime ? zonedTime(tz, y, m, d, w.h, w.mi, w.s, w.ms) : zonedTime(tz, y, m, d);
  switch (period) {
    case 'today':
      return { current: { from: at(w.y, w.m, w.d), to: now }, previous: { from: at(w.y, w.m, w.d - 1), to: at(w.y, w.m, w.d - 1, true) } };
    case 'last_7_days':
      return { current: { from: now - 7 * DAY, to: now }, previous: { from: now - 14 * DAY, to: now - 7 * DAY } };
    case 'this_month': {
      const last = ym(w.y, w.m - 1);
      // The same day-of-month and time last month; if last month has no such day, its end.
      const prevTo = w.d <= daysInMonth(last.y, last.m) ? at(last.y, last.m, w.d, true) : at(w.y, w.m, 1);
      return { current: { from: at(w.y, w.m, 1), to: now }, previous: { from: at(last.y, last.m, 1), to: prevTo } };
    }
    case 'last_month': {
      const last = ym(w.y, w.m - 1), before = ym(w.y, w.m - 2);
      return { current: { from: at(last.y, last.m, 1), to: at(w.y, w.m, 1) }, previous: { from: at(before.y, before.m, 1), to: at(last.y, last.m, 1) } };
    }
    case 'this_year': {
      // 29 Feb is compared with 28 Feb in a year without one.
      const d = w.m === 2 && w.d === 29 && daysInMonth(w.y - 1, 2) === 28 ? 28 : w.d;
      return { current: { from: at(w.y, 1, 1), to: now }, previous: { from: at(w.y - 1, 1, 1), to: at(w.y - 1, w.m, d, true) } };
    }
    case 'all_time':
      return { current: { from: null, to: now }, previous: null };
  }
}

/**
 * The weekly chart range (F44): every week (Monday start) that overlaps the
 * period, at least the last 12 weeks and at most the last 53, ending now.
 * This year and All time always show the last 53 weeks ("last 53 weeks").
 * `weeks` lists each week's Monday as YYYY-MM-DD on the viewer's clock.
 */
export function weeklyRange(period: DashboardPeriod, current: Window, tz: string, now: number): { from: number; to: number; weeks: string[] } {
  const w = wallClock(now, tz);
  const monday = (y: number, m: number, d: number) => d - ((new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7);
  const thisMonday = monday(w.y, w.m, w.d);
  let count = 12;
  if (current.from === null || period === 'this_year' || period === 'all_time') count = 53;
  else {
    const f = wallClock(current.from, tz);
    const startDay = Date.UTC(f.y, f.m - 1, monday(f.y, f.m, f.d));
    const weeksBack = Math.round((Date.UTC(w.y, w.m - 1, thisMonday) - startDay) / (7 * DAY)) + 1;
    count = Math.min(53, Math.max(12, weeksBack));
  }
  const weeks: string[] = [];
  for (let i = count - 1; i >= 0; i--) weeks.push(new Date(Date.UTC(w.y, w.m - 1, thisMonday - 7 * i)).toISOString().slice(0, 10));
  return { from: zonedTime(tz, w.y, w.m, thisMonday - 7 * (count - 1)), to: now, weeks };
}

/**
 * Each listed week (a Monday, YYYY-MM-DD on the viewer's clock) as a half-open
 * window [Monday 00:00, next Monday 00:00) on that clock; the last week ends at
 * `to` (now). Used for the weekly payment counts (F18).
 */
export function weekWindows(weeks: readonly string[], tz: string, to: number): Array<{ week: string; from: number; to: number }> {
  const starts = weeks.map(week => {
    const [y, m, d] = week.split('-').map(Number);
    return zonedTime(tz, y, m, d);
  });
  return weeks.map((week, i) => ({ week, from: starts[i], to: i + 1 < starts.length ? starts[i + 1] : to }));
}

export type Trend =
  | { direction: 'up' | 'down'; percent: number; capped: boolean }
  | { direction: 'about_same' | 'same' | 'new' | 'none' };

/**
 * Change from the previous period (S16, F38), from integers (cents or counts).
 * Rounded half away from zero to a whole percent; capped at 999 ("999%+").
 */
export function trend(now: number, previous: number | null | undefined): Trend {
  if (previous === null || previous === undefined) return { direction: 'none' };
  if (now === 0 && previous === 0) return { direction: 'none' };
  if (previous === 0) return { direction: 'new' };
  if (now === previous) return { direction: 'same' };
  const diff = Math.abs(now - previous), base = Math.abs(previous);
  // round(diff * 100 / base), half away from zero, in integers.
  const percent = Math.floor((2 * diff * 100 + base) / (2 * base));
  if (percent === 0) return { direction: 'about_same' };
  return { direction: now > previous ? 'up' : 'down', percent: Math.min(percent, 999), capped: percent > 999 };
}

export const isoOrNull = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
