/**
 * Rider dispatch slice D, F53/S23: start a rider web sign-in. The page shows the 6-digit code and the
 * two-word check phrase, and a button to the platform link (X6) that opens Waaiio's shared WhatsApp number
 * pre-filled "RIDER LOGIN <code>". The answer is the same whether or not the number is a rider (no rider
 * discovery); the only refusals are a malformed number and the limits (5 an hour per number, 20 per
 * address, in M599 rider_web_login_start; plus the route's per-address limit). The browser that started it
 * gets a `__Host-` cookie with the sign-in id and a random browser token (only its hash is stored).
 */
import { NextResponse, type NextRequest } from 'next/server';
import { canonicalPublicOrigin } from '@/lib/url';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { phoneCountryFromDialingCode } from '@/lib/marketplace/location-resolver';
import { normaliseRiderPhone, hashRiderWeb, maskPhone } from '@/lib/rider-dispatch/server';
import { RIDER_LOGIN_COOKIE, LOGIN_SECONDS, cookieOptions, newCheckPhrase, newLoginCode, newToken, clientAddress } from '@/lib/rider-dispatch/web';
import { riderGate, riderJson } from '@/lib/rider-dispatch/web-http';

export async function POST(request: NextRequest) {
  const gate = await riderGate(request, { change: true });
  if (gate instanceof NextResponse) return gate;
  const db = gate;
  let body: { phone?: unknown };
  try { body = await request.json(); } catch { return riderJson({ state: 'invalid_phone' }, 400); }
  const phone = normaliseRiderPhone(body.phone);
  if (!phone) return riderJson({ state: 'invalid_phone' }, 400);

  const browser = newToken();
  const phrase = newCheckPhrase();
  for (let attempt = 0; attempt < 3; attempt++) {
    const code = newLoginCode();
    const { data, error } = await db.rpc('svc_rider_web_login_start', { p_phone: phone, p_code_hash: hashRiderWeb('login_code', code),
      p_phrase: phrase, p_browser_hash: hashRiderWeb('browser', browser), p_ip_hash: hashRiderWeb('ip', clientAddress(request)) });
    if (error) {
      // A code another pending sign-in already holds: draw again.
      if (error.code === '23505') continue;
      logger.withContext({ op: 'rider_web.login_start', rider: maskPhone(phone), ...safeLogErrorContext(error) }).error('[RIDER-WEB] Sign-in start failed');
      return riderJson({ error: 'unavailable' }, 503);
    }
    const r = (data ?? {}) as { ok?: boolean; reason?: string; login_id?: string };
    if (r.reason === 'too_many') return riderJson({ state: 'too_many' }, 429);
    if (!r.ok || !r.login_id) return riderJson({ state: 'invalid_phone' }, 400);
    const country = phoneCountryFromDialingCode(phone);
    const res = riderJson({
      state: 'started', code, phrase, expiresInMinutes: LOGIN_SECONDS / 60,
      whatsappUrl: country ? `${canonicalPublicOrigin()}/m/rider.login/${country}/${code}` : null,
    });
    res.cookies.set(RIDER_LOGIN_COOKIE, `${r.login_id}.${browser}`, cookieOptions(LOGIN_SECONDS));
    return res;
  }
  return riderJson({ error: 'unavailable' }, 503);
}
