import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { normaliseEmail, normalisePhone, webCodeHash } from '@/lib/shop/web-checkout-code';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';

const EXPIRED = 'Code expired, request a new one';

/**
 * POST /api/web-shop/verify/check — check the WhatsApp code (WS-I4/I8), or with
 * `kind: 'email'` the optional email code (WS-I7). 5 wrong tries end the code.
 */
export async function POST(request: NextRequest) {
  const ipLimit = await rateLimitResponseAsync(getRateLimitKey(request, 'web-verify-check'), 20, 60_000);
  if (ipLimit) return ipLimit;

  try {
    const body = await request.json().catch(() => ({}));
    const tokenId = typeof body.tokenId === 'string' && /^[0-9a-f-]{36}$/i.test(body.tokenId) ? body.tokenId : null;
    const code = typeof body.code === 'string' ? body.code.trim() : '';
    if (!tokenId || !/^\d{6}$/.test(code)) {
      return NextResponse.json({ error: 'Enter the 6-digit code', code: 'INVALID_CODE' }, { status: 400 });
    }
    const supabase = createServiceClient();

    let result: Record<string, unknown> | null;
    if (body.kind === 'email') {
      const email = normaliseEmail(body.email);
      if (!email) return NextResponse.json({ error: 'Enter a valid email', code: 'INVALID_EMAIL' }, { status: 400 });
      const { data, error } = await supabase.rpc('svc_web_checkout_verify_email', {
        p_token_id: tokenId, p_code_hash: webCodeHash('email', email, code),
      });
      if (error) throw error;
      result = data as Record<string, unknown> | null;
    } else {
      const phone = normalisePhone(body.phone);
      if (!phone) return NextResponse.json({ error: 'Enter a valid phone number', code: 'INVALID_PHONE' }, { status: 400 });
      const { data, error } = await supabase.rpc('svc_web_checkout_verify', {
        p_token_id: tokenId, p_phone: phone, p_code_hash: webCodeHash('phone', phone, code),
      });
      if (error) throw error;
      result = data as Record<string, unknown> | null;
    }

    if (result?.verified === true) return NextResponse.json({ verified: true });
    if (result?.verified === false) {
      return NextResponse.json({
        verified: false, error: 'Wrong code', code: 'WRONG_CODE', attemptsRemaining: result.attempts_remaining,
      }, { status: 400 });
    }
    if (result?.error === 'token_already_used') {
      return NextResponse.json({ error: 'This code was already used. Request a new one.', code: 'CODE_USED' }, { status: 400 });
    }
    // max_attempts, token_expired, token_not_found: same answer (no token oracle).
    return NextResponse.json({ error: EXPIRED, code: 'CODE_EXPIRED', attemptsRemaining: 0 }, { status: 400 });
  } catch (err) {
    logger.withContext({ op: 'web-verify.check', ...safeLogErrorContext(err) }).error('[WEB-SHOP] verify/check error');
    return NextResponse.json({ error: 'Something went wrong, please try again' }, { status: 500 });
  }
}
