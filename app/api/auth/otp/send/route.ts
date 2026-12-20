import { NextResponse, type NextRequest } from 'next/server';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { generatePhoneOtp } from '@/lib/otp-phone-token';
import { MetaCloudService } from '@/lib/channels/meta-cloud';
import { isStagingWhatsAppRouting, loadStagingDesignatedChannel } from '@/lib/channels/staging-whatsapp-routing';
import { LEGACY_SHARED_ROUTING_PRIORITY } from '@/lib/channels/shared-routing-priority';
import { createServiceClient } from '@/lib/supabase/service';
import { checkBruteForce } from '@/lib/brute-force';
import { checkSigninBotPass } from '@/lib/auth/signin-bot-pass';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';

// Support all Waaiio countries: NG (+234), US (+1), GB (+44), CA (+1), GH (+233)
const PHONE_REGEX = /^\+[1-9][0-9]{6,14}$/;

// Approved Meta AUTHENTICATION template — delivers OTP without a 24-hour window
const OTP_TEMPLATE_NAME = 'waaiio_login_otp';
const OTP_TEMPLATE_LANGUAGE = 'en_US';

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { phone } = body;

    if (!phone || !PHONE_REGEX.test(phone)) {
      return NextResponse.json(
        { message: 'Invalid phone number. Use international format: +1XXXXXXXXXX' },
        { status: 400 },
      );
    }

    // #1175 F1/F5 (Q1 A): in route mode a sign-in bot pass is required
    // before a code is sent (each code is a paid message). Before route mode,
    // no pass is asked for, as today.
    const pass = await checkSigninBotPass(body.captchaToken);
    if (!pass.ok) return NextResponse.json({ message: pass.message }, { status: pass.status });

    // Brute force: check IP-level block before sending OTP
    const ip = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
    const ipCheck = await checkBruteForce('merchant', `ip:${ip}`);
    if (ipCheck.blocked) {
      return NextResponse.json(
        { message: 'Too many attempts. Please try again later.' },
        { status: 429 },
      );
    }

    // Rate limit: 3 per phone per 10 minutes + 10 per IP per 10 minutes
    const phoneLimit = await rateLimitResponseAsync(`otp-send:${phone}`, 3, 600_000);
    if (phoneLimit) return phoneLimit;
    const ipLimit = await rateLimitResponseAsync(getRateLimitKey(request, 'otp-send'), 10, 600_000);
    if (ipLimit) return ipLimit;

    // Generate OTP and server-side challenge
    const { code, challengeId } = await generatePhoneOtp(phone);

    // Send OTP via WhatsApp AUTHENTICATION template
    // #257: Use production orchestrator for primary → fallback topology
    const { orchestrateOtpSend } = await import('@/lib/channels/otp-send-orchestrator');
    const { withDirectRouteAttempt } = await import('@/lib/channels/direct-route-attempt');

    const supabase = createServiceClient();

    const otpResult = await orchestrateOtpSend({
      supabase,
      phone,
      templateName: OTP_TEMPLATE_NAME,
      languageCode: OTP_TEMPLATE_LANGUAGE,
      code,
      onPrimaryError: (err) => {
        logger.withContext({ op: 'otp-send.whatsapp-channel', ...safeLogErrorContext(err as Error) }).error('[OTP Send] WhatsApp channel send failed, trying env fallback');
      },
      // Primary: database channel
      primarySend: async (sb) => {
        // Staging: only the designated shared number (fails closed to the env fallback).
        const { data: channel } = isStagingWhatsAppRouting()
          ? await loadStagingDesignatedChannel(sb, { credentials: true })
            .then(row => ({ data: row?.provider === 'meta_cloud' ? row : null }))
          : await sb
            .from('whatsapp_channels')
            .select('phone_number_id, meta_access_token')
            .eq('provider', 'meta_cloud')
            .eq('is_active', true)
            .eq('channel_type', 'shared')
            .eq('shared_routing_priority', LEGACY_SHARED_ROUTING_PRIORITY)
            .limit(1)
            .maybeSingle();

        if (!channel?.phone_number_id || !channel?.meta_access_token) {
          return { ok: false };
        }

        const cloud = new MetaCloudService({
          phoneNumberId: channel.phone_number_id,
          accessToken: channel.meta_access_token,
        });
        return withDirectRouteAttempt(sb, {
          businessId: null, attemptScope: 'platform', recipientPhone: phone,
          flowType: 'auth-otp', templateName: OTP_TEMPLATE_NAME,
        }, async () => {
          const sendResult = await cloud.sendAuthenticationTemplate({
            to: phone, templateName: OTP_TEMPLATE_NAME, languageCode: OTP_TEMPLATE_LANGUAGE, code,
          });
          return new Response(JSON.stringify({ messages: [{ id: sendResult.messageId }] }), { status: 200 });
        });
      },
      // Fallback: env credentials
      fallbackSend: async (sb) => {
        const phoneNumberId = process.env.META_CLOUD_PHONE_NUMBER_ID;
        const accessToken = process.env.META_CLOUD_ACCESS_TOKEN;
        if (!phoneNumberId || !accessToken) return { ok: false };

        const cloud = new MetaCloudService({ phoneNumberId, accessToken });
        return withDirectRouteAttempt(sb, {
          businessId: null, attemptScope: 'platform', recipientPhone: phone,
          flowType: 'auth-otp-fallback', templateName: OTP_TEMPLATE_NAME,
        }, async () => {
          const sendResult = await cloud.sendAuthenticationTemplate({
            to: phone, templateName: OTP_TEMPLATE_NAME, languageCode: OTP_TEMPLATE_LANGUAGE, code,
          });
          return new Response(JSON.stringify({ messages: [{ id: sendResult.messageId }] }), { status: 200 });
        });
      },
    });

    const { sent, deliveryPath, waMessageId } = otpResult;

    if (!sent) {
      return NextResponse.json(
        { message: 'WhatsApp OTP service is unavailable. Please try again later.' },
        { status: 503 },
      );
    }

    // Record delivery attempt for observability (non-blocking)
    if (waMessageId && deliveryPath) {
      try {
        const supabase = createServiceClient();
        const { error: obsError } = await supabase.from('otp_delivery_attempts').insert({
          challenge_id: challengeId,
          wa_message_id: waMessageId,
          delivery_path: deliveryPath,
        });
        if (obsError) {
          logger.withContext({ op: 'otp-send.observability', errorCode: obsError.code }).warn('[OTP Send] Failed to record delivery attempt');
        }
      } catch {
        // Thrown exception (network, etc.) — still non-blocking
        logger.withContext({ op: 'otp-send.observability' }).warn('[OTP Send] Failed to record delivery attempt');
      }
    }

    return NextResponse.json({
      message: 'OTP sent via WhatsApp',
      pin_id: challengeId,
    });
  } catch (err) {
    logger.withContext({ op: 'otp-send.error', ...safeLogErrorContext(err) }).error('[OTP Send] Error');
    return NextResponse.json(
      { message: 'Failed to send OTP. Please try again.' },
      { status: 500 },
    );
  }
}
