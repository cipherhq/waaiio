import { NextRequest, NextResponse } from 'next/server';
import { createHmac, randomBytes, randomInt } from 'crypto';
import { createServiceClient } from '@/lib/supabase/service';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';

const OTP_TTL_MS = 5 * 60 * 1000;

function getOtpSecret(): string {
  const dedicated = process.env.PHONE_OTP_HMAC_SECRET;
  if (process.env.NODE_ENV === 'production') {
    if (!dedicated) throw new Error('PHONE_OTP_HMAC_SECRET is required in production');
    return dedicated;
  }
  return dedicated || process.env.SUPABASE_SERVICE_ROLE_KEY || 'dev-otp-secret';
}

function hmacHash(value: string): string {
  return createHmac('sha256', getOtpSecret()).update(value).digest('hex');
}

/**
 * POST /api/web-shop/verify/send
 *
 * Send a WhatsApp verification code for web checkout (WS-I2).
 * Rate limited: 3/min per phone+business, 10/min per IP.
 */
export async function POST(request: NextRequest) {
  const ipLimit = await rateLimitResponseAsync(getRateLimitKey(request, 'web-verify-ip'), 10, 60_000);
  if (ipLimit) return ipLimit;

  try {
    const { phone, businessId, firstName, lastName, email } = await request.json();

    if (!phone || typeof phone !== 'string') {
      return NextResponse.json({ error: 'Phone is required' }, { status: 400 });
    }
    if (!businessId || typeof businessId !== 'string') {
      return NextResponse.json({ error: 'Business ID is required' }, { status: 400 });
    }
    if (!firstName || typeof firstName !== 'string') {
      return NextResponse.json({ error: 'First name is required' }, { status: 400 });
    }

    const phoneClean = phone.startsWith('+') ? phone : `+${phone}`;
    if (!/^\+\d{7,15}$/.test(phoneClean)) {
      return NextResponse.json({ error: 'Invalid phone number' }, { status: 400 });
    }

    const phoneLimit = await rateLimitResponseAsync(`web-verify:${phoneClean}:${businessId}`, 3, 60_000);
    if (phoneLimit) return phoneLimit;

    const supabase = createServiceClient();

    const { data: biz } = await supabase
      .from('businesses')
      .select('id, name, country_code')
      .eq('id', businessId)
      .eq('status', 'active')
      .single();

    if (!biz) {
      return NextResponse.json({ error: 'Business not found' }, { status: 404 });
    }

    // Fix 6: check customer-block gate before sending OTP
    const { webCheckoutBlocked } = await import('@/lib/customer-block');
    if (await webCheckoutBlocked(supabase, {
      route: '/api/web-shop/verify/send',
      businessId,
      phone: phoneClean,
      email: email || undefined,
      countryCode: biz.country_code,
    })) {
      return NextResponse.json({ error: 'Checkout is not available' }, { status: 403 });
    }

    const code = String(randomInt(100000, 999999));
    const tokenId = randomBytes(32).toString('hex');
    const codeHash = hmacHash(`${phoneClean}:${code}`);
    const expiresAt = new Date(Date.now() + OTP_TTL_MS).toISOString();

    const { error: insertError } = await supabase.from('web_checkout_tokens').insert({
      business_id: businessId,
      phone_e164: phoneClean,
      name_first: firstName.trim().slice(0, 100),
      name_last: (lastName || '').trim().slice(0, 100) || null,
      email: email ? String(email).trim().toLowerCase().slice(0, 255) : null,
      code_hash: codeHash,
      expires_at: expiresAt,
    });

    if (insertError) {
      logger.error('[WEB-SHOP] Failed to create checkout token:', insertError.message);
      return NextResponse.json({ error: 'Failed to send code' }, { status: 500 });
    }

    const { data: inserted } = await supabase
      .from('web_checkout_tokens')
      .select('id')
      .eq('business_id', businessId)
      .eq('phone_e164', phoneClean)
      .eq('code_hash', codeHash)
      .order('created_at', { ascending: false })
      .limit(1)
      .single();

    if (!inserted) {
      return NextResponse.json({ error: 'Failed to send code' }, { status: 500 });
    }

    // Send WhatsApp verification message via Waaiio's own number (Waaiio pays).
    // In staging, use the designated staging channel (fail closed per routing doc).
    try {
      const { MetaCloudService } = await import('@/lib/channels/meta-cloud');
      const { isStagingWhatsAppRouting, loadStagingDesignatedChannel } = await import('@/lib/channels/staging-whatsapp-routing');

      let cloud: InstanceType<typeof MetaCloudService>;
      if (isStagingWhatsAppRouting()) {
        const designated = await loadStagingDesignatedChannel(supabase, { credentials: true });
        if (!designated?.phone_number_id || !designated?.meta_access_token) {
          logger.error('[WEB-SHOP] Staging designated channel unavailable for OTP send');
          return NextResponse.json({ error: 'WhatsApp is temporarily unavailable' }, { status: 503 });
        }
        cloud = new MetaCloudService({
          phoneNumberId: designated.phone_number_id,
          accessToken: designated.meta_access_token,
        });
      } else {
        cloud = new MetaCloudService();
      }

      await cloud.sendTemplate({
        to: phoneClean,
        templateName: 'web_checkout_otp',
        languageCode: 'en',
        components: [
          {
            type: 'body',
            parameters: [
              { type: 'text', text: code },
              { type: 'text', text: biz.name },
            ],
          },
        ],
      });
    } catch (sendErr) {
      logger.error('[WEB-SHOP] WhatsApp OTP send failed:', (sendErr as Error).message);
      return NextResponse.json({ error: 'Failed to send WhatsApp message' }, { status: 502 });
    }

    return NextResponse.json({
      tokenId: inserted.id,
      expiresIn: OTP_TTL_MS / 1000,
    });
  } catch (err) {
    logger.error('[WEB-SHOP] verify/send error:', (err as Error).message);
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}
