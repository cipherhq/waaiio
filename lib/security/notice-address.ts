import { PLACEHOLDER_EMAIL_DOMAIN } from '@/lib/auth/signin-pause-notice';

/**
 * The address a security notice may be sent to: a real, confirmed email.
 * Accounts created by WhatsApp-code sign-in carry a placeholder
 * `@phone.waaiio.com` address, which is never emailed (same rule as
 * lib/auth/two-step-rollout.ts and app/api/auth/two-step-recovery).
 */
export function noticeEmailFor(user: { email?: string | null; email_confirmed_at?: string | null } | null | undefined): string | null {
  const email = (user?.email || '').trim();
  if (!email || !user?.email_confirmed_at) return null;
  if (email.toLowerCase().endsWith(PLACEHOLDER_EMAIL_DOMAIN)) return null;
  return email;
}
