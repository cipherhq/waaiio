import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { lookupBusinessWhiteLabel } from '@/lib/whitelabel-lookup';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { loadWebCheckoutBusiness } from '@/lib/shop/web-checkout-gate';
import { WEB_CODE_TTL_MS, newWebCode, normaliseEmail, normalisePhone, webCodeHash } from '@/lib/shop/web-checkout-code';
import { sendWhatsAppCode } from '@/lib/shop/web-checkout-otp-send';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';

// WS-I4 send limits live in M636 private.web_checkout_issue_token (one transaction).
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

    // A blocked customer gets the same answer as everyone else, but no message is sent
    // (the response must not reveal the block). The code never reaches them, so it cannot verify.
    const { webCheckoutBlocked } = await import('@/lib/customer-block');
    const blocked = await webCheckoutBlocked(supabase, {
      route: '/api/web-shop/verify/send', businessId, phone, email: email || undefined, countryCode: biz.country_code,
    });

    const code = newWebCode();
    const emailCode = email ? newWebCode() : null;
    // WS-I4 limits are checked and the code reserved in one transaction (per-phone lock), so
    // overlapping requests cannot send more paid codes than the limits allow.
    const { data: issued, error: issueError } = await supabase.rpc('svc_web_checkout_issue_token', {
      p_business_id: businessId,
      p_phone: phone,
      p_name_first: firstName,
      p_name_last: lastName,
      p_email: email,
      p_code_hash: webCodeHash('phone', phone, code),
      p_email_code_hash: email && emailCode ? webCodeHash('email', email, emailCode) : null,
      p_expires_at: new Date(Date.now() + WEB_CODE_TTL_MS).toISOString(),
    });
    const issuedResult = (issued || {}) as { token_id?: string; error?: string };
    if (issueError || (!issuedResult.token_id && issuedResult.error !== 'too_many')) {
      logger.withContext({ op: 'web-verify.issue', errorCode: issueError?.code }).error('[WEB-SHOP] Could not create checkout token');
      return NextResponse.json({ error: 'Something went wrong, please try again' }, { status: 500 });
    }
    if (issuedResult.error === 'too_many' || !issuedResult.token_id) {
      return NextResponse.json({ error: TOO_MANY, code: 'TOO_MANY_CODES' }, { status: 429 });
    }
    const token = { id: issuedResult.token_id };

    const ok = { tokenId: token.id as string, expiresIn: WEB_CODE_TTL_MS / 1000, emailCodeSent: !!email };
    if (blocked) return NextResponse.json(ok);

    const sent = await sendWhatsAppCode(supabase, phone, code);
    if (!sent) {
      return NextResponse.json({ error: 'We could not send a WhatsApp code. Order on WhatsApp instead.', code: 'SEND_FAILED' }, { status: 503 });
    }

    if (email && emailCode) {
      const whiteLabel = await lookupBusinessWhiteLabel(supabase, { businessId });
      await sendEmailCode(email, emailCode, whiteLabel).catch(err => {
        logger.withContext({ op: 'web-verify.email', ...safeLogErrorContext(err) }).warn('[WEB-SHOP] Email code not sent');
      });
    }

    return NextResponse.json(ok);
  } catch (err) {
    logger.withContext({ op: 'web-verify.send', ...safeLogErrorContext(err) }).error('[WEB-SHOP] verify/send error');
    return NextResponse.json({ error: 'Something went wrong, please try again' }, { status: 500 });
  }
}

/** White-label shops never show "Powered by Waaiio" (Owner 2027-01-01). */
async function sendEmailCode(email: string, code: string, whiteLabel: boolean): Promise<void> {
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
          ${whiteLabel ? '' : '<p style="color: #ccc; font-size: 11px; margin-top: 24px;">Powered by Waaiio</p>'}
        </div>
      `, { shopEmail: true, whitelabel: whiteLabel }),
  });
}
