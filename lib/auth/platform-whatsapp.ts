/**
 * WhatsApp messages from Waaiio's own platform number for sign-in notices
 * (#1175 S19). Server only. Waaiio pays for these, never the merchant: every
 * send is recorded at platform scope with no business.
 *
 * The platform channel's own credentials are used when present, else the env
 * pair (the same order as the sign-in code sender).
 */
import { createServiceClient } from '@/lib/supabase/service';
import { MetaCloudService } from '@/lib/channels/meta-cloud';
import { withDirectRouteAttempt } from '@/lib/channels/direct-route-attempt';
import { isStagingWhatsAppRouting, loadStagingDesignatedChannel } from '@/lib/channels/staging-whatsapp-routing';
import { LEGACY_SHARED_ROUTING_PRIORITY } from '@/lib/channels/shared-routing-priority';

async function platformCloud() {
  const supabase = createServiceClient();
  const { data: channel } = isStagingWhatsAppRouting()
    ? await loadStagingDesignatedChannel(supabase, { credentials: true })
      .then(row => ({ data: row?.provider === 'meta_cloud' ? row : null }))
    : await supabase
      .from('whatsapp_channels')
      .select('phone_number_id, meta_access_token')
      .eq('provider', 'meta_cloud')
      .eq('is_active', true)
      .eq('channel_type', 'shared')
      .eq('shared_routing_priority', LEGACY_SHARED_ROUTING_PRIORITY)
      .limit(1)
      .maybeSingle();
  const useChannel = !!(channel?.phone_number_id && channel?.meta_access_token);
  const phoneNumberId = useChannel ? channel!.phone_number_id : process.env.META_CLOUD_PHONE_NUMBER_ID;
  const accessToken = useChannel ? channel!.meta_access_token : process.env.META_CLOUD_ACCESS_TOKEN;
  if (!phoneNumberId || !accessToken) return null;
  return { supabase, cloud: new MetaCloudService({ phoneNumberId, accessToken }) };
}

/** A Meta-approved utility template with optional body parameters. True when Meta accepted it. */
export async function sendPlatformTemplate(
  phone: string,
  templateName: string,
  bodyParams: string[] = [],
  flowType = 'signin-notice',
): Promise<boolean> {
  const platform = await platformCloud();
  if (!platform) return false;
  const to = phone.replace(/\D/g, '');
  const result = await withDirectRouteAttempt(platform.supabase, {
    businessId: null, attemptScope: 'platform', recipientPhone: to, flowType, templateName,
  }, async () => {
    const sent = await platform.cloud.sendTemplate({
      to,
      templateName,
      languageCode: 'en',
      components: bodyParams.length ? [{ type: 'body', parameters: bodyParams.map(text => ({ type: 'text' as const, text })) }] : [],
    });
    return new Response(JSON.stringify({ messages: [{ id: sent.messageId }] }), { status: 200 });
  });
  return result.ok;
}

/**
 * A plain text message from the platform number (Waaiio Delivery rider notices, M605). Meta delivers it only inside
 * the 24-hour window after the person's last message; outside it Meta refuses and this returns false. Never throws.
 */
export async function sendPlatformText(phone: string, text: string, flowType: string): Promise<boolean> {
  try {
    const platform = await platformCloud();
    if (!platform) return false;
    const to = phone.replace(/\D/g, '');
    const result = await withDirectRouteAttempt(platform.supabase, {
      businessId: null, attemptScope: 'platform', recipientPhone: to, flowType,
    }, async () => {
      const sent = await platform.cloud.sendText({ to, text });
      return new Response(JSON.stringify({ messages: [{ id: sent.messageId }] }), { status: 200 });
    });
    return result.ok;
  } catch {
    return false;
  }
}

/**
 * Text or reply buttons from the platform number (Waaiio Delivery pool job messages, PR-5a), returning WhatsApp's
 * message id (a tap is checked against it). Null when not sent (no platform number, outside the 24-hour window, or
 * any error). Never throws.
 */
export async function sendPlatformMessage(phone: string, body: string, buttons: Array<{ id: string; title: string }>,
  flowType: string): Promise<string | null> {
  try {
    const platform = await platformCloud();
    if (!platform) return null;
    const to = phone.replace(/\D/g, '');
    let messageId: string | null = null;
    const result = await withDirectRouteAttempt(platform.supabase, {
      businessId: null, attemptScope: 'platform', recipientPhone: to, flowType,
    }, async () => {
      const sent = buttons.length
        ? await platform.cloud.sendButtons({ to, bodyText: body, buttons })
        : await platform.cloud.sendText({ to, text: body });
      messageId = sent.messageId;
      return new Response(JSON.stringify({ messages: [{ id: sent.messageId }] }), { status: 200 });
    });
    return result.ok ? messageId : null;
  } catch {
    return null;
  }
}

/** W15: a code with WhatsApp's authentication template (Meta's fixed wording), as the sign-in code. */
export const AUTH_CODE_TEMPLATE = 'waaiio_login_otp';

export async function sendPlatformAuthCode(phone: string, code: string): Promise<boolean> {
  const platform = await platformCloud();
  if (!platform) return false;
  const to = phone.replace(/\D/g, '');
  const result = await withDirectRouteAttempt(platform.supabase, {
    businessId: null, attemptScope: 'platform', recipientPhone: to, flowType: 'two-step-recovery-code', templateName: AUTH_CODE_TEMPLATE,
  }, async () => {
    const sent = await platform.cloud.sendAuthenticationTemplate({ to, templateName: AUTH_CODE_TEMPLATE, languageCode: 'en_US', code });
    return new Response(JSON.stringify({ messages: [{ id: sent.messageId }] }), { status: 200 });
  });
  return result.ok;
}
