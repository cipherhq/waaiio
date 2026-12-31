/** Format a SQL DATE without shifting its calendar day to the viewer's timezone. */
export function formatCalendarDate(date: string, includeYear = true): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return '—';
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) return '—';
  return parsed.toLocaleDateString('en-GB', {
    day: 'numeric', month: 'short', ...(includeYear ? { year: 'numeric' } : {}), timeZone: 'UTC',
  });
}

// A SQL DATE cast to timestamptz: midnight of the database session's zone, written with
// that zone's offset ("2026-12-30T00:00:00+00:00"). The text before the time is the day.
const MIDNIGHT_CAST = /^(\d{4}-\d{2}-\d{2})[T ]00:00:00(?:\.0+)?(?:Z|[+-]\d{2}(?::?\d{2})?)$/;

/**
 * Format a get_customer_history event_date. A booking's event_date is its booking day
 * (a DATE cast to timestamptz), so it is shown as that calendar day in every zone; order
 * and payment rows are real instants and follow the viewer's zone as before.
 */
export function formatHistoryEventDate(
  historyType: string, eventDate: string, locale: string, options: Intl.DateTimeFormatOptions,
): string {
  const day = historyType === 'booking' ? MIDNIGHT_CAST.exec(eventDate)?.[1] : undefined;
  if (day) return new Date(`${day}T00:00:00Z`).toLocaleDateString(locale, { ...options, timeZone: 'UTC' });
  return new Date(eventDate).toLocaleDateString(locale, options);
}
