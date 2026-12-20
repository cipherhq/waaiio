import { createServiceClient } from '@/lib/supabase/service';
import { MetaCloudService } from '@/lib/channels/meta-cloud';
import { isStagingWhatsAppRouting, loadStagingDesignatedChannel } from '@/lib/channels/staging-whatsapp-routing';
import { LEGACY_SHARED_ROUTING_PRIORITY } from '@/lib/channels/shared-routing-priority';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';

const OTP_TEMPLATE_NAME = 'waaiio_login_otp';
const OTP_TEMPLATE_LANGUAGE = 'en_US';

/** Same primary (shared channel or staging designated) → env fallback topology as /api/auth/otp/send. */
export async function sendWhatsAppCode(supabase: ReturnType<typeof createServiceClient>, phone: string, code: string): Promise<boolean> {
  const { orchestrateOtpSend } = await import('@/lib/channels/otp-send-orchestrator');
  const { withDirectRouteAttempt } = await import('@/lib/channels/direct-route-attempt');
  const send = (sb: typeof supabase, cloud: MetaCloudService, flowType: string) =>
    withDirectRouteAttempt(sb, {
      businessId: null, attemptScope: 'platform', recipientPhone: phone, flowType, templateName: OTP_TEMPLATE_NAME,
    }, async () => {
      const r = await cloud.sendAuthenticationTemplate({ to: phone, templateName: OTP_TEMPLATE_NAME, languageCode: OTP_TEMPLATE_LANGUAGE, code });
      return new Response(JSON.stringify({ messages: [{ id: r.messageId }] }), { status: 200 });
    });

  const result = await orchestrateOtpSend({
    supabase,
    phone,
    templateName: OTP_TEMPLATE_NAME,
    languageCode: OTP_TEMPLATE_LANGUAGE,
    code,
    onPrimaryError: (err) => {
      logger.withContext({ op: 'web-verify.whatsapp', ...safeLogErrorContext(err as Error) }).error('[WEB-SHOP] Code send failed, trying fallback');
    },
    primarySend: async (sb) => {
      const { data: channel } = isStagingWhatsAppRouting()
        ? await loadStagingDesignatedChannel(sb, { credentials: true })
          .then(row => ({ data: row?.provider === 'meta_cloud' ? row : null }))
        : await sb.from('whatsapp_channels').select('phone_number_id, meta_access_token')
          .eq('provider', 'meta_cloud').eq('is_active', true).eq('channel_type', 'shared').eq('shared_routing_priority', LEGACY_SHARED_ROUTING_PRIORITY).limit(1).maybeSingle();
      if (!channel?.phone_number_id || !channel?.meta_access_token) return { ok: false };
      return send(sb, new MetaCloudService({ phoneNumberId: channel.phone_number_id, accessToken: channel.meta_access_token }), 'web-checkout-otp');
    },
    fallbackSend: async (sb) => {
      const phoneNumberId = process.env.META_CLOUD_PHONE_NUMBER_ID;
      const accessToken = process.env.META_CLOUD_ACCESS_TOKEN;
      if (!phoneNumberId || !accessToken) return { ok: false };
      return send(sb, new MetaCloudService({ phoneNumberId, accessToken }), 'web-checkout-otp-fallback');
    },
  });
  return result.sent;
}

/** Same words as the approved purchase email code (app/api/auth/email-otp). */
