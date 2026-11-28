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
import { MetaCloudService } from '@/lib/channels/meta-cloud';
import { withDirectRouteAttempt } from '@/lib/channels/direct-route-attempt';
import { isStagingWhatsAppRouting, loadStagingDesignatedChannel } from '@/lib/channels/staging-whatsapp-routing';
import { logger } from '@/lib/logger';
import { PAUSE_MINUTES } from './signin-config';

const PLACEHOLDER_EMAIL_DOMAIN = '@phone.waaiio.com';

/** Approved in §3.1 step 5. Its body is W11 with [N] = 15; it has no parameters. */
export const PAUSE_NOTICE_TEMPLATE = 'waaiio_signin_paused';
const PAUSE_NOTICE_LANGUAGE = 'en';

export const W5_SUBJECT = 'Sign-in to your Waaiio account was paused';
export const W5_BODY =
  `We paused sign-in to your account for ${PAUSE_MINUTES} minutes after several wrong passwords. ` +
  'If this was you, you can reset your password to get back in now. ' +
  "If it wasn't you, reset your password and turn on two-step sign-in in Settings.";

export type PauseNoticeResult = 'email' | 'whatsapp' | 'no_account' | 'no_channel' | 'failed';

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function sendWhatsAppNotice(phone: string): Promise<boolean> {
  const supabase = createServiceClient();
  const to = phone.replace(/\D/g, '');
  const { data: channel } = isStagingWhatsAppRouting()
    ? await loadStagingDesignatedChannel(supabase, { credentials: true })
      .then(row => ({ data: row?.provider === 'meta_cloud' ? row : null }))
    : await supabase
      .from('whatsapp_channels')
      .select('phone_number_id, meta_access_token')
      .eq('provider', 'meta_cloud')
      .eq('is_active', true)
      .eq('channel_type', 'shared')
      .limit(1)
      .maybeSingle();

  // The platform channel's own pair, else the env pair (same order as the sign-in code).
  const useChannel = !!(channel?.phone_number_id && channel?.meta_access_token);
  const phoneNumberId = useChannel ? channel!.phone_number_id : process.env.META_CLOUD_PHONE_NUMBER_ID;
  const accessToken = useChannel ? channel!.meta_access_token : process.env.META_CLOUD_ACCESS_TOKEN;
  if (!phoneNumberId || !accessToken) return false;

  const cloud = new MetaCloudService({ phoneNumberId, accessToken });
  const result = await withDirectRouteAttempt(supabase, {
    businessId: null, attemptScope: 'platform', recipientPhone: to,
    flowType: 'signin-pause-notice', templateName: PAUSE_NOTICE_TEMPLATE,
  }, async () => {
    const sent = await cloud.sendTemplate({ to, templateName: PAUSE_NOTICE_TEMPLATE, languageCode: PAUSE_NOTICE_LANGUAGE });
    return new Response(JSON.stringify({ messages: [{ id: sent.messageId }] }), { status: 200 });
  });
  return result.ok;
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
        html: `<p>${escapeHtml(W5_BODY)}</p><p style="color:#999;font-size:12px">Waaiio</p>`,
      });
      return sent.success ? 'email' : 'failed';
    }

    const phone = user.phone_confirmed_at ? user.phone : '';
    if (!phone) return 'no_channel';
    return (await sendWhatsAppNotice(phone)) ? 'whatsapp' : 'failed';
  } catch (err) {
    logger.warn('[SIGNIN-PAUSE] Notice not sent:', (err as Error)?.name || 'error');
    return 'failed';
  }
}
