/**
 * The email sent to the owner's confirmed email address when a phone number
 * becomes the confirmed phone on their login (free messaging credit claim).
 * Server only. Never throws and never blocks the claim.
 *
 * Only a real, confirmed address gets it: never the WhatsApp sign-in
 * placeholder address. The email shows only the last 4 digits.
 *
 * The body follows the approved account-notice pattern ("{What changed} on
 * {date}. If this was you, ..."). The subject and the "{What changed}" line
 * are new and wait for Owner approval.
 */
import { sendEmail } from '@/lib/email/client';
import { btn, esc, p, wrap } from '@/lib/email/templates';
import { PLACEHOLDER_EMAIL_DOMAIN } from '@/lib/auth/signin-pause-notice';
import { digitsOf } from './verified-phone';
import { logger } from '@/lib/logger';

export const PHONE_ADDED_SUBJECT = 'A phone number was added to your Waaiio account';

export const phoneAddedBody = (last4: string, when: string) =>
  `The WhatsApp number ending ${last4} was added to your Waaiio account on ${when}. ` +
  "If this was you, you don't need to do anything. If it wasn't you, reset your password now and contact Waaiio support.";

export const RESET_PASSWORD_BUTTON = 'Reset password';

function appOrigin(): string {
  try { return new URL(process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com').origin; } catch { return 'https://www.waaiio.com'; }
}

/** "2 December 2026, 15:04 UTC" */
function formatWhen(at: Date): string {
  return `${at.toLocaleString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'UTC' })} UTC`;
}

export type PhoneAddedNoticeResult = 'sent' | 'no_address' | 'failed';

export async function sendPhoneAddedNotice(
  account: { id: string; email?: string | null; email_confirmed_at?: string | null },
  phone: string,
  at: Date = new Date(),
): Promise<PhoneAddedNoticeResult> {
  const email = (account.email || '').trim().toLowerCase();
  if (!email || !account.email_confirmed_at || email.endsWith(PLACEHOLDER_EMAIL_DOMAIN)) return 'no_address';
  try {
    const last4 = digitsOf(phone).slice(-4);
    const html = wrap(p(esc(phoneAddedBody(last4, formatWhen(at)))) + btn(RESET_PASSWORD_BUTTON, `${appOrigin()}/forgot-password`));
    const sent = await sendEmail({ to: email, subject: PHONE_ADDED_SUBJECT, html });
    if (sent.success) return 'sent';
  } catch { /* reported below */ }
  logger.withContext({ op: 'trial-credit.claim.notice', userId: account.id }).error('[CLAIM] Phone-added email not sent');
  return 'failed';
}
