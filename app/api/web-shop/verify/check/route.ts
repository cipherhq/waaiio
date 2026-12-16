import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { createHmac } from 'crypto';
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

    // Check phone_e164 before calling the atomic DB function
    const { data: token } = await supabase
      .from('web_checkout_tokens')
      .select('id, phone_e164')
      .eq('id', tokenId)
      .single();

    if (!token) {
      return NextResponse.json({ error: 'Invalid token' }, { status: 400 });
    }

    if (token.phone_e164 !== phoneClean) {
      return NextResponse.json({ error: 'Phone mismatch' }, { status: 400 });
    }

    // Use the atomic DB function (FOR UPDATE lock) to prevent race conditions
    const codeHash = hmacHash(`${phoneClean}:${code}`);
    const { data: result, error: rpcError } = await (supabase as any)
      .schema('private')
      .rpc('svc_web_checkout_verify', {
        p_token_id: tokenId,
        p_code_hash: codeHash,
      });

    if (rpcError) {
      logger.error('[WEB-SHOP] svc_web_checkout_verify RPC error:', rpcError.message);
      return NextResponse.json({ error: 'Internal error' }, { status: 500 });
    }

    if (result?.error === 'token_not_found') {
      return NextResponse.json({ error: 'Invalid token' }, { status: 400 });
    }
    if (result?.error === 'token_already_used') {
      return NextResponse.json({ error: 'Token already used' }, { status: 400 });
    }
    if (result?.error === 'token_expired') {
      return NextResponse.json({ error: 'Code expired' }, { status: 400 });
    }
    if (result?.error === 'already_verified') {
      return NextResponse.json({ verified: true });
    }
    if (result?.error === 'max_attempts') {
      return NextResponse.json({ error: 'Too many attempts' }, { status: 429 });
    }

    if (result?.verified) {
      return NextResponse.json({ verified: true });
    }

    return NextResponse.json({ error: 'Wrong code' }, { status: 400 });
  } catch (err) {
    logger.error('[WEB-SHOP] verify/check error:', (err as Error).message);
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}
