/**
 * Rider dispatch slice D, F53/F54/S23: the page asks whether the sign-in it started was confirmed by the Yes
 * tap on WhatsApp. Only the browser holding the sign-in cookie can finish it (its token's hash must match),
 * once. Then it gets the 12-hour rider session cookie (a random 256-bit token; the database keeps its keyed
 * hash) and the number gets S-W53 on WhatsApp (outbox rider_web_signed_in, sent now). Until the Yes tap the
 * answer is "waiting" for every number, rider or not.
 */
import { NextResponse, type NextRequest } from 'next/server';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { hashRiderWeb } from '@/lib/rider-dispatch/server';
import { drainDispatchOutbox } from '@/lib/rider-dispatch/outbox';
import { RIDER_LOGIN_COOKIE, RIDER_SESSION_COOKIE, SESSION_SECONDS, cookieOptions, isUuid, newToken } from '@/lib/rider-dispatch/web';
import { riderGate, riderJson } from '@/lib/rider-dispatch/web-http';

export async function POST(request: NextRequest) {
  const gate = await riderGate(request, { change: true });
  if (gate instanceof NextResponse) return gate;
  const db = gate;
  const [loginId, browser] = (request.cookies.get(RIDER_LOGIN_COOKIE)?.value ?? '').split('.');
  if (!isUuid(loginId) || !browser || !/^[A-Za-z0-9_-]{43}$/.test(browser)) return riderJson({ state: 'expired' });

  const token = newToken();
  const { data, error } = await db.rpc('svc_rider_web_login_finish', { p_login_id: loginId,
    p_browser_hash: hashRiderWeb('browser', browser), p_token_hash: hashRiderWeb('session', token) });
  if (error) {
    logger.withContext({ op: 'rider_web.login_finish', ...safeLogErrorContext(error) }).error('[RIDER-WEB] Sign-in finish failed');
    return riderJson({ error: 'unavailable' }, 503);
  }
  const state = ((data ?? {}) as { state?: string }).state ?? 'expired';
  if (state === 'waiting') return riderJson({ state });
  const res = riderJson({ state: ['signed_in', 'cancelled', 'no_links'].includes(state) ? state : 'expired' });
  res.cookies.set(RIDER_LOGIN_COOKIE, '', cookieOptions(0));
  if (state === 'signed_in') {
    res.cookies.set(RIDER_SESSION_COOKIE, token, cookieOptions(SESSION_SECONDS));
    // S-W53 goes out now; the timer is the backstop.
    await drainDispatchOutbox(db, { limit: 20, budgetMs: 8_000 });
  }
  return res;
}
