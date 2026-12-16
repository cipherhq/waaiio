/**
 * The one notice sent when an account's password sign-in is paused
 * (#1175 F9, S6, S19). Server only.
 *
 * - The account is looked up by email once per pause. No notice is sent for
 *   an email with no account.
 * - A real email gets W5. An account with no real email (a WhatsApp-only
 *   merchant, placeholder @phone.waaiio.com) gets W11 on WhatsApp: a
 *   Meta-approved utility template from Waaiio's platform number. Waaiio pays
 *   for it, not the merchant.
 */

import { createServiceClient } from '@/lib/supabase/service';
import { findAuthUserByEmail } from '@/lib/onboarding/auth-user';
import { sendEmail } from '@/lib/email/client';
import { sendPlatformTemplate } from './platform-whatsapp';
import { logger } from '@/lib/logger';
import { PAUSE_MINUTES } from './signin-config';

// Defined in a browser-safe module so client code can use the same rule.
export { PLACEHOLDER_EMAIL_DOMAIN } from '@/lib/security/notice-address';
import { PLACEHOLDER_EMAIL_DOMAIN } from '@/lib/security/notice-address';
import { p, wrap } from '@/lib/email/templates';

/** Approved in §3.1 step 5. Its body is W11 with [N] = 15; it has no parameters. */
export const PAUSE_NOTICE_TEMPLATE = 'waaiio_signin_paused';

export const W5_SUBJECT = 'Sign-in to your Waaiio account was paused';
export const W5_BODY =
  `We paused sign-in to your account for ${PAUSE_MINUTES} minutes after several wrong passwords. ` +
  'If this was you, you can reset your password to get back in now. ' +
  "If it wasn't you, reset your password and turn on two-step sign-in in Settings.";

export type PauseNoticeResult = 'email' | 'whatsapp' | 'no_account' | 'no_channel' | 'failed';

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Send the pause notice for this email. Never throws. */
export async function sendPauseNotice(email: string): Promise<PauseNoticeResult> {
  try {
    const user = await findAuthUserByEmail(createServiceClient(), email);
    if (!user) return 'no_account';

    const accountEmail = (user.email || '').toLowerCase();
    if (accountEmail && !accountEmail.endsWith(PLACEHOLDER_EMAIL_DOMAIN)) {
      const sent = await sendEmail({
        to: accountEmail,
        subject: W5_SUBJECT,
        // E2: the shared layout only; the Owner-approved words are unchanged.
        html: wrap(p(escapeHtml(W5_BODY))),
      });
      return sent.success ? 'email' : 'failed';
    }

    const phone = user.phone_confirmed_at ? user.phone : '';
    if (!phone) return 'no_channel';
    return (await sendPlatformTemplate(phone, PAUSE_NOTICE_TEMPLATE, [], 'signin-pause-notice')) ? 'whatsapp' : 'failed';
  } catch (err) {
    logger.warn('[SIGNIN-PAUSE] Notice not sent:', (err as Error)?.name || 'error');
    return 'failed';
  }
}
