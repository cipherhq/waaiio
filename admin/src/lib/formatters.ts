const CURRENCY_LOCALES: Record<string, string> = {
  NGN: 'en-NG',
  GHS: 'en-GH',
  USD: 'en-US',
  GBP: 'en-GB',
  CAD: 'en-CA',
  EUR: 'en-IE',
  INR: 'en-IN',
  ZAR: 'en-ZA',
  KES: 'en-KE',
  AED: 'ar-AE',
};

/**
 * `distinctSymbol` (admin Dashboard F30): Canadian dollars print as "CA$5" so
 * they cannot be mistaken for US dollars. Off by default, so every existing
 * caller prints exactly as before ("$5" for CAD).
 */
/**
 * `compact` (off by default) gives a short money label for chart axes, such
 * as "₦1.2M" or "CA$5K": the currency sign stays, the digits are shortened.
 */
export function fmtCurrency(amount: number, currency = 'NGN', options: { distinctSymbol?: boolean; compact?: boolean } = {}): string {
  const locale = options.distinctSymbol && currency === 'CAD' ? 'en-US' : CURRENCY_LOCALES[currency] || 'en-US';
  const hasCents = amount % 1 !== 0;
  try {
    if (options.compact) {
      return new Intl.NumberFormat(locale, { style: 'currency', currency, notation: 'compact', maximumFractionDigits: 1 }).format(amount);
    }
    return new Intl.NumberFormat(locale, {
      style: 'currency',
      currency,
      minimumFractionDigits: hasCents ? 2 : 0,
      maximumFractionDigits: hasCents ? 2 : 0,
    }).format(amount);
  } catch {
    // Fallback for unknown currency codes
    return `${currency} ${amount.toLocaleString()}`;
  }
}

/** SQL DATE values represent a calendar day, not an instant in the viewer's timezone. */
export function fmtCalendarDate(date: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return '—';
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) return '—';
  return parsed.toLocaleDateString('en-GB', {
    day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC',
  });
}

/**
 * A plain `YYYY-MM-DD` string (a SQL DATE such as bookings.date) is a calendar
 * day, so it shows that day in every time zone (#1722). `new Date('2027-01-01')`
 * is midnight UTC, which is the previous day west of UTC. Timestamps and Date
 * objects are shown in the viewer's time zone, as before.
 */
export function fmtDate(date: string | Date): string {
  if (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
    const day = fmtCalendarDate(date);
    if (day !== '—') return day;
  }
  return new Date(date).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

export function fmtDateTime(date: string | Date): string {
  return new Date(date).toLocaleString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** Mask phone number for admin display — shows only last 4 digits. */
export function maskPhone(phone: string | null | undefined): string {
  if (!phone) return '—';
  if (phone.length <= 4) return phone;
  return '•••• ' + phone.slice(-4);
}

/** Mask email for admin display — shows first 2 chars + domain only. */
export function maskEmail(email: string | null | undefined): string {
  if (!email) return '—';
  const [local, domain] = email.split('@');
  if (!domain) return '—';
  return local.slice(0, 2) + '•••@' + domain;
}

export function fmtRelative(date: string | Date): string {
  const now = Date.now();
  const then = new Date(date).getTime();
  const diff = now - then;

  const seconds = Math.floor(diff / 1000);
  if (seconds < 60) return 'just now';

  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;

  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;

  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo ago`;

  return `${Math.floor(months / 12)}y ago`;
}

/** The two kinds of WhatsApp number, in plain words. */
export const channelTypeLabel = (type: string | null | undefined): string =>
  type === 'shared' ? 'Shared number' : type === 'dedicated' ? 'Own number' : type || '—';
