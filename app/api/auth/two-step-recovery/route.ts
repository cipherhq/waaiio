import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { rateLimitResponseAsync } from '@/lib/rate-limit';
import { generatePhoneOtp, verifyPhoneOtp } from '@/lib/otp-phone-token';
import { sendEmail } from '@/lib/email/client';
import { sendPlatformAuthCode } from '@/lib/auth/platform-whatsapp';
import { PLACEHOLDER_EMAIL_DOMAIN } from '@/lib/auth/signin-pause-notice';
import {
  RecoveryStoreUnavailable, confirmEmailToken, createRequest, getRequest, getRequestForUser,
  markCodeConfirmed, publicStatus,
} from '@/lib/auth/two-step-recovery';
import {
  NEW_ADMIN_ACCOUNT, NEW_CODE_WRONG, NEW_CONFIRM_INVALID, NEW_NO_AUTHENTICATOR, NEW_NO_BUSINESS_PHONE, NEW_SEND_FAILED,
  W16_BODY, W16_BUTTON, W16_SUBJECT,
} from '@/lib/auth/recovery-messages';
import { isPlatformAdminRole } from '@/lib/admin-auth';
import { logger } from '@/lib/logger';
import { btn, wrap } from '@/lib/email/templates';

/**
 * "Lost your phone?" for merchants (#1175 F17, W15–W17; D2 A).
 *
 * GET              → the signed-in merchant's open request (or none).
 * POST request     → signed-in merchant with a verified authenticator: send
 *                    the W15 code to the business's registered phone and the
 *                    W16 link to a real, confirmed account email. Sending
 *                    again replaces the earlier request (a new code and link).
 *                    Platform admin accounts are refused (F17 is for merchants).
 * POST code        → the merchant types the W15 code; it must match.
 * POST email       → the W16 button: the link's token, once, within 30 min.
 *                    No session needed (the link may open on another device).
 * Nothing here removes an authenticator: only an admin can (F17).
 */

const NO_STORE = { 'Cache-Control': 'no-store' };
const reply = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: NO_STORE });
const UNAVAILABLE = 'Something went wrong. Please try again.';

function appUrl(request: NextRequest): string {
  const configured = process.env.NEXT_PUBLIC_APP_URL;
  try { return new URL(configured || request.url).origin; } catch { return new URL(request.url).origin; }
}

async function signedInUser() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  return { supabase, user };
}

export async function GET() {
  const { user } = await signedInUser();
  if (!user) return reply({ error: 'Unauthorized' }, 401);
  try {
    const rec = await getRequestForUser(user.id);
    return reply(rec ? publicStatus(rec) : { requestId: null });
  } catch (err) {
    if (err instanceof RecoveryStoreUnavailable) return reply({ error: UNAVAILABLE }, 503);
    throw err;
  }
}

export async function POST(request: NextRequest) {
  let body: Record<string, unknown>;
  try { body = await request.json(); } catch { return reply({ error: 'Invalid request' }, 400); }

  try {
    if (body.action === 'email') {
      const ok = typeof body.requestId === 'string' && typeof body.token === 'string'
        && await confirmEmailToken(body.requestId, body.token);
      return ok ? reply({ confirmed: true }) : reply({ error: NEW_CONFIRM_INVALID }, 410);
    }

    const { supabase, user } = await signedInUser();
    if (!user) return reply({ error: 'Unauthorized' }, 401);

    if (body.action === 'code') {
      const rec = typeof body.requestId === 'string' ? await getRequest(body.requestId) : null;
      if (!rec || rec.userId !== user.id) return reply({ error: NEW_CODE_WRONG }, 404);
      const limited = await rateLimitResponseAsync(`two-step-recovery-code:${user.id}`, 5, 15 * 60_000);
      if (limited) return limited;
      const code = typeof body.code === 'string' ? body.code.trim() : '';
      const result = /^\d{6}$/.test(code) ? await verifyPhoneOtp(rec.phone, code, rec.pinId) : { valid: false };
      if (!result.valid) return reply({ error: NEW_CODE_WRONG }, 400);
      await markCodeConfirmed(rec);
      return reply(publicStatus({ ...rec, codeConfirmed: true }));
    }

    if (body.action !== 'request') return reply({ error: 'Invalid request' }, 400);

    // F17 covers merchants only; admin accounts never use this path.
    if (isPlatformAdminRole(user.app_metadata?.role)) return reply({ error: NEW_ADMIN_ACCOUNT }, 403);

    // Only an account that really has an authenticator can ask.
    const { data: factors } = await supabase.auth.mfa.listFactors();
    if (!factors?.totp?.some(f => f.status === 'verified')) return reply({ error: NEW_NO_AUTHENTICATOR }, 400);

    const limited = await rateLimitResponseAsync(`two-step-recovery:${user.id}`, 3, 60 * 60_000);
    if (limited) return limited;

    // The business's registered phone (F17), not a number from the request.
    const service = createServiceClient();
    const { data: biz } = await service
      .from('businesses')
      .select('name, phone')
      .eq('owner_id', user.id)
      .order('created_at', { ascending: true })
      .limit(1)
      .maybeSingle();
    const digits = (biz?.phone || '').replace(/\D/g, '');
    if (digits.length < 7) return reply({ error: NEW_NO_BUSINESS_PHONE }, 409);
    const phone = `+${digits}`;

    const accountEmail = (user.email || '').toLowerCase();
    const realEmail = accountEmail && !accountEmail.endsWith(PLACEHOLDER_EMAIL_DOMAIN) && user.email_confirmed_at ? accountEmail : null;

    const { code, challengeId } = await generatePhoneOtp(phone);
    if (!(await sendPlatformAuthCode(phone, code))) return reply({ error: NEW_SEND_FAILED }, 503);

    const { request: rec, emailToken } = await createRequest({
      userId: user.id, email: realEmail, phone, businessName: biz?.name ?? null, pinId: challengeId,
    });

    if (realEmail && emailToken) {
      const link = `${appUrl(request)}/two-step/confirm?r=${encodeURIComponent(rec.id)}&t=${encodeURIComponent(emailToken)}`;
      const sent = await sendEmail({
        to: realEmail,
        subject: W16_SUBJECT,
        // E2: the shared layout only; the Owner-approved words are unchanged.
        html: wrap(`<p>${W16_BODY}</p>` + btn(W16_BUTTON, link)),
      });
      if (!sent.success) logger.warn('[TWO-STEP-RECOVERY] Confirmation email not sent');
    }

    return reply(publicStatus(rec));
  } catch (err) {
    if (err instanceof RecoveryStoreUnavailable) return reply({ error: UNAVAILABLE }, 503);
    throw err;
  }
}
