/**
 * Own number: many shops failing together points at Waaiio (our Meta app, our encryption key), not at the
 * shops. Then no shop is marked and no owner is emailed, and only Waaiio is told (Owner, 2026-12-01).
 */
import { noticeEmailAccepted } from '@/lib/channels/own-number-notice';
import { reportFailure } from '@/lib/observability/report-failure';

export const WAAIIO_ALERT_EMAIL = 'support@waaiio.com';

/** Shops that were not blocked before this run and have a clear answer now. `failing` are their reasons. */
export function looksWaaiioSide(working: number, failing: string[], ours: string[]): boolean {
  const count = (list: string[], code: string) => list.filter(item => item === code).length;
  return count(ours, 'encryption_setting') > 0
    // Meta refuses our app itself, or our key does not open stored keys: one shop cannot cause either for another.
    || count(ours, 'app_refused') >= 2
    || count(failing, 'key_unreadable') >= 2
    // Few shops: two or more and at least half of them. Many shops: more than 3 and more than a quarter.
    || (failing.length >= 2 && failing.length * 2 >= working)
    || failing.length > Math.max(3, working / 4);
}

/** Counts and reason codes only. */
export async function alertWaaiioSide(where: 'daily_check' | 'live_sends', checked: number | null, reasons: string[]): Promise<boolean> {
  const counts = [...new Set(reasons)].sort().map(code => `${code}: ${reasons.filter(r => r === code).length}`).join(', ');
  reportFailure(Object.assign(new Error('own numbers failing together'), { code: 'waaiio_side' }), { area: 'cron', op: `own_number_${where}` });
  return noticeEmailAccepted(WAAIIO_ALERT_EMAIL, 'Several shops’ own WhatsApp numbers are failing',
    `<p>This may be on Waaiio’s side, so ${checked === null
      ? 'shops marked for failing sends in the last 24 hours were unmarked. An owner may already have been emailed.'
      : 'no shop was marked and no owner was emailed.'} Check our Meta app and encryption key.</p><p>${
      checked === null ? 'Found while sending' : `Checked today: ${checked}`}. ${counts}.</p>`);
}
