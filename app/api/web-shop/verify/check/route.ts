import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { createHmac, timingSafeEqual } from 'crypto';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';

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

function safeCompare(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

/**
 * POST /api/web-shop/verify/check
 *
 * Verify the WhatsApp OTP code for web checkout (WS-I3).
 * Rate limited: 10/min per IP.
 */
export async function POST(request: NextRequest) {
  const ipLimit = await rateLimitResponseAsync(getRateLimitKey(request, 'web-verify-check'), 10, 60_000);
  if (ipLimit) return ipLimit;

  try {
    const { tokenId, code, phone } = await request.json();

    if (!tokenId || !code || !phone) {
      return NextResponse.json({ error: 'Token ID, code, and phone are required' }, { status: 400 });
    }

    const phoneClean = phone.startsWith('+') ? phone : `+${phone}`;
    const supabase = createServiceClient();

    const { data: token } = await supabase
      .from('web_checkout_tokens')
      .select('id, phone_e164, code_hash, attempts, expires_at, phone_verified, used_at')
      .eq('id', tokenId)
      .single();

    if (!token) {
      return NextResponse.json({ error: 'Invalid token' }, { status: 400 });
    }

    if (token.used_at) {
      return NextResponse.json({ error: 'Token already used' }, { status: 400 });
    }

    if (token.phone_verified) {
      return NextResponse.json({ verified: true });
    }

    if (new Date(token.expires_at) < new Date()) {
      return NextResponse.json({ error: 'Code expired' }, { status: 400 });
    }

    if (token.attempts >= 5) {
      return NextResponse.json({ error: 'Too many attempts' }, { status: 429 });
    }

    if (token.phone_e164 !== phoneClean) {
      return NextResponse.json({ error: 'Phone mismatch' }, { status: 400 });
    }

    const expectedHash = hmacHash(`${phoneClean}:${code}`);
    const matches = safeCompare(expectedHash, token.code_hash);

    if (!matches) {
      await supabase
        .from('web_checkout_tokens')
        .update({ attempts: token.attempts + 1 })
        .eq('id', tokenId);

      return NextResponse.json({ error: 'Wrong code' }, { status: 400 });
    }

    await supabase
      .from('web_checkout_tokens')
      .update({ phone_verified: true })
      .eq('id', tokenId);

    return NextResponse.json({ verified: true });
  } catch (err) {
    logger.error('[WEB-SHOP] verify/check error:', (err as Error).message);
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}
