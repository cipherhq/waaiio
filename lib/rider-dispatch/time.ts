/**
 * F78: times in rider and customer messages are shown in the shop's time zone only when businesses.timezone is
 * a valid IANA name; otherwise as "in 25 minutes" / "25 minutes ago". Never a UTC time shown as local.
 */
export function validZone(zone: string | null | undefined): string | null {
  if (!zone) return null;
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: zone });
    return zone;
  } catch { return null; }
}

export function clockOrRelative(iso: string | null | undefined, zone: string | null | undefined, now = Date.now()): string {
  if (!iso) return '';
  const at = new Date(iso).getTime();
  const tz = validZone(zone);
  if (tz) return new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: tz }).format(at);
  const minutes = Math.max(0, Math.round(Math.abs(at - now) / 60_000));
  return at >= now ? `in ${minutes} minutes` : `${minutes} minutes ago`;
}

export const minutesSince = (iso: string | null | undefined, now = Date.now()) =>
  iso ? Math.max(0, Math.floor((now - new Date(iso).getTime()) / 60_000)) : 0;
