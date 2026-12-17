import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { MetaCloudService } from '@/lib/channels/meta-cloud';
import { isStagingWhatsAppRouting, loadStagingDesignatedChannel } from '@/lib/channels/staging-whatsapp-routing';
import { loadWebCheckoutBusiness } from '@/lib/shop/web-checkout-gate';
import { WEB_CODE_TTL_MS, newWebCode, normaliseEmail, normalisePhone, webCodeHash } from '@/lib/shop/web-checkout-code';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';

// WS-I2 (r4): reuse Waaiio's approved AUTHENTICATION template (one {{1}} code slot),
// sent from Waaiio's own number; Waaiio pays (WS-I3).
const OTP_TEMPLATE_NAME = 'waaiio_login_otp';
const OTP_TEMPLATE_LANGUAGE = 'en_US';

const WINDOW_MS = 15 * 60 * 1000;
const PER_SHOP_LIMIT = 3;        // WS-I4: 3 codes per phone per shop per 15 minutes
const PER_PHONE_LIMIT = 6;       // one phone across all shops per 15 minutes
const PER_PHONE_DAY_LIMIT = 15;  // one phone across all shops per day

const TOO_MANY = 'Too many attempts, try again later';

/**
 * POST /api/web-shop/verify/send — send the WhatsApp code for web checkout (WS-I1–I5),
 * and an email code when an email is given (WS-I7).
 */
export async function POST(request: NextRequest) {
  const ipLimit = await rateLimitResponseAsync(getRateLimitKey(request, 'web-verify-ip'), 10, 60_000);
  if (ipLimit) return ipLimit;

  try {
    const body = await request.json().catch(() => ({}));
    const phone = normalisePhone(body.phone);
    const businessId = typeof body.businessId === 'string' ? body.businessId : '';
    const firstName = typeof body.firstName === 'string' ? body.firstName.trim().slice(0, 100) : '';
    const lastName = typeof body.lastName === 'string' ? body.lastName.trim().slice(0, 100) : '';
    const rawEmail = typeof body.email === 'string' ? body.email.trim() : '';
    const email = normaliseEmail(rawEmail);

    if (!firstName) return NextResponse.json({ error: 'First name is required', code: 'NAME_REQUIRED' }, { status: 400 });
    if (!lastName) return NextResponse.json({ error: 'Last name is required', code: 'NAME_REQUIRED' }, { status: 400 });
    if (!phone) return NextResponse.json({ error: 'Enter a valid phone number', code: 'INVALID_PHONE' }, { status: 400 });
    if (rawEmail && !email) return NextResponse.json({ error: 'Enter a valid email', code: 'INVALID_EMAIL' }, { status: 400 });
    if (!/^[0-9a-f-]{36}$/i.test(businessId)) return NextResponse.json({ error: 'Shop not found' }, { status: 404 });

    const supabase = createServiceClient();

    // Only shops that may take web orders today get a code (each code is a paid message).
    const biz = await loadWebCheckoutBusiness(supabase, businessId);
    if (!biz) return NextResponse.json({ error: 'Online ordering is not available for this shop', code: 'NOT_AVAILABLE' }, { status: 400 });

    // WS-I4 limits, counted in web_checkout_tokens (durable, shared across instances).
    const since = new Date(Date.now() - WINDOW_MS).toISOString();
    const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const [shopCount, phoneCount, dayCount] = await Promise.all([
      supabase.from('web_checkout_tokens').select('id', { count: 'exact', head: true })
        .eq('phone_e164', phone).eq('business_id', businessId).gte('created_at', since),
      supabase.from('web_checkout_tokens').select('id', { count: 'exact', head: true })
        .eq('phone_e164', phone).gte('created_at', since),
      supabase.from('web_checkout_tokens').select('id', { count: 'exact', head: true })
        .eq('phone_e164', phone).gte('created_at', dayAgo),
    ]);
    if (shopCount.error || phoneCount.error || dayCount.error) {
      return NextResponse.json({ error: 'Something went wrong, please try again' }, { status: 500 });
    }
    if ((shopCount.count ?? 0) >= PER_SHOP_LIMIT || (phoneCount.count ?? 0) >= PER_PHONE_LIMIT
      || (dayCount.count ?? 0) >= PER_PHONE_DAY_LIMIT) {
      return NextResponse.json({ error: TOO_MANY, code: 'TOO_MANY_CODES' }, { status: 429 });
    }

    // A blocked customer gets the same answer as everyone else, but no message is sent
    // (the response must not reveal the block). The code never reaches them, so it cannot verify.
    const { webCheckoutBlocked } = await import('@/lib/customer-block');
    const blocked = await webCheckoutBlocked(supabase, {
      route: '/api/web-shop/verify/send', businessId, phone, email: email || undefined, countryCode: biz.country_code,
    });

    const code = newWebCode();
    const emailCode = email ? newWebCode() : null;
    const { data: token, error: insertError } = await supabase.from('web_checkout_tokens').insert({
      business_id: businessId,
      phone_e164: phone,
      name_first: firstName,
      name_last: lastName,
      email,
      code_hash: webCodeHash('phone', phone, code),
      email_code_hash: email && emailCode ? webCodeHash('email', email, emailCode) : null,
      expires_at: new Date(Date.now() + WEB_CODE_TTL_MS).toISOString(),
    }).select('id').single();
    if (insertError || !token) {
      logger.withContext({ op: 'web-verify.insert', errorCode: insertError?.code }).error('[WEB-SHOP] Could not create checkout token');
      return NextResponse.json({ error: 'Something went wrong, please try again' }, { status: 500 });
    }

    const ok = { tokenId: token.id as string, expiresIn: WEB_CODE_TTL_MS / 1000, emailCodeSent: !!email };
    if (blocked) return NextResponse.json(ok);

    const sent = await sendWhatsAppCode(supabase, phone, code);
    if (!sent) {
      return NextResponse.json({ error: 'We could not send a WhatsApp code. Order on WhatsApp instead.', code: 'SEND_FAILED' }, { status: 503 });
    }

    if (email && emailCode) {
      await sendEmailCode(email, emailCode).catch(err => {
        logger.withContext({ op: 'web-verify.email', ...safeLogErrorContext(err) }).warn('[WEB-SHOP] Email code not sent');
      });
    }

    return NextResponse.json(ok);
  } catch (err) {
    logger.withContext({ op: 'web-verify.send', ...safeLogErrorContext(err) }).error('[WEB-SHOP] verify/send error');
    return NextResponse.json({ error: 'Something went wrong, please try again' }, { status: 500 });
  }
}

/** Same primary (shared channel or staging designated) → env fallback topology as /api/auth/otp/send. */
async function sendWhatsAppCode(supabase: ReturnType<typeof createServiceClient>, phone: string, code: string): Promise<boolean> {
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
          .eq('provider', 'meta_cloud').eq('is_active', true).eq('channel_type', 'shared').limit(1).maybeSingle();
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
async function sendEmailCode(email: string, code: string): Promise<void> {
  const { sendEmail } = await import('@/lib/email/client');
  const { wrap } = await import('@/lib/email/layout');
  await sendEmail({
    to: email,
    subject: `${code} is your Waaiio verification code`,
    html: wrap(`
        <div style="font-family: sans-serif; max-width: 400px; margin: 0 auto; padding: 24px;">
          <h2 style="color: #6C2BD9; margin-bottom: 8px;">Verify your email</h2>
          <p style="color: #555; font-size: 14px;">Enter this code to continue your purchase:</p>
          <div style="background: #f5f0ff; border-radius: 12px; padding: 20px; text-align: center; margin: 16px 0;">
            <span style="font-size: 32px; font-weight: bold; letter-spacing: 8px; color: #6C2BD9;">${code}</span>
          </div>
          <p style="color: #999; font-size: 12px;">This code expires in 5 minutes. If you didn't request this, ignore this email.</p>
          <p style="color: #ccc; font-size: 11px; margin-top: 24px;">Powered by Waaiio</p>
        </div>
      `, { shopEmail: true }),
  });
}
