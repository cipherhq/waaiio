import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { getAdminAllowedOrigins } from '@/lib/admin-cors';
import { passwordSignIn, type PasswordSignInResult } from '@/lib/auth/password-signin';
import { recheckPassword } from '@/lib/auth/password-recheck';
import { readSigninEnv, signinRouteReady, trustedClientAddress } from '@/lib/auth/signin-config';
import { W1_CHECK_FAILED as W1, W2_PAUSED as W2, W6_TOO_MANY as W6 } from '@/lib/auth/signin-messages';

/**
 * Waaiio's sign-in route (#1175 S5, F1–F3, F8, F10, F13).
 *
 * GET  → { ready, forwardCaptcha }: whether route mode is on here. Pages use
 *        this to pick the route or today's direct sign-in.
 * POST → password sign-in through lib/auth/password-signin.ts.
 *   - mode "merchant": JSON only, Origin must be the main site; the session
 *     is written into the merchant's cookies.
 *   - mode "admin": Origin must be an allow-listed admin origin (no localhost
 *     in production); no main-site cookie is set; the session is returned for
 *     the admin page to store. The admin two-step steps then run as today.
 *   - mode "recheck": the Settings password re-check box (F4). Signed-in
 *     merchant only, main-site Origin; checks the signed-in account's own
 *     password and sets no new session (S9).
 * Every response is no-store.
 */

const INVALID = 'Invalid email or password.';
const NOT_CONFIRMED = 'Please check your email (including Spam/Junk folders) and click the confirmation link before signing in.';
const UNAVAILABLE = 'Something went wrong. Please try again.';

const NO_STORE = { 'Cache-Control': 'no-store' };

function adminOrigins(): string[] {
  const all = getAdminAllowedOrigins();
  return process.env.NODE_ENV === 'production' ? all.filter(o => !o.startsWith('http://localhost')) : all;
}

function mainSiteOrigins(request: NextRequest): string[] {
  const origins = new Set<string>([new URL(request.url).origin]);
  const app = process.env.NEXT_PUBLIC_APP_URL;
  if (app) {
    try {
      const o = new URL(app).origin;
      origins.add(o);
      origins.add(o.includes('://www.') ? o.replace('://www.', '://') : o.replace('://', '://www.'));
    } catch { /* ignore a malformed value */ }
  }
  return [...origins];
}

function corsHeaders(origin: string | null): Record<string, string> {
  const allowed = origin && adminOrigins().includes(origin) ? origin : '';
  return allowed
    ? {
      'Access-Control-Allow-Origin': allowed,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '600',
      Vary: 'Origin',
    }
    : { Vary: 'Origin' };
}

function reply(body: unknown, status: number, extra: Record<string, string> = {}) {
  return NextResponse.json(body, { status, headers: { ...NO_STORE, ...extra } });
}

function failure(result: Exclude<PasswordSignInResult, { ok: true }>, extra: Record<string, string>) {
  switch (result.reason) {
    case 'check_failed': return reply({ code: 'check_failed', message: W1 }, 403, extra);
    case 'check_unavailable': return reply({ code: 'check_unavailable', message: W1 }, 503, extra);
    case 'paused': return reply({ code: 'paused', message: W2 }, 429, extra);
    case 'address_limited': return reply({ code: 'too_many', message: W6 }, 429, extra);
    case 'rate_limited': return reply({ code: 'too_many', message: W6 }, 429, extra);
    case 'invalid_credentials': return reply({ code: 'invalid_credentials', message: INVALID }, 401, extra);
    case 'email_not_confirmed': return reply({ code: 'email_not_confirmed', message: NOT_CONFIRMED }, 403, extra);
    case 'misconfigured': return reply({ code: 'unavailable', message: UNAVAILABLE }, 503, extra);
    default: return reply({ code: 'unavailable', message: UNAVAILABLE }, 503, extra);
  }
}

export async function OPTIONS(request: NextRequest) {
  return new NextResponse(null, { status: 204, headers: { ...NO_STORE, ...corsHeaders(request.headers.get('origin')) } });
}

export async function GET(request: NextRequest) {
  return reply({ ready: signinRouteReady(), forwardCaptcha: readSigninEnv().forwardCaptcha }, 200, corsHeaders(request.headers.get('origin')));
}

export async function POST(request: NextRequest) {
  const origin = request.headers.get('origin');
  const cors = corsHeaders(origin);

  if (!(request.headers.get('content-type') || '').toLowerCase().includes('application/json')) {
    return reply({ code: 'bad_request', message: UNAVAILABLE }, 415, cors);
  }
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return reply({ code: 'bad_request', message: UNAVAILABLE }, 400, cors);
  }
  const mode = body.mode === 'admin' ? 'admin' : body.mode === 'recheck' ? 'recheck' : 'merchant';
  const email = typeof body.email === 'string' ? body.email : '';
  const password = typeof body.password === 'string' ? body.password : '';

  if (mode === 'admin') {
    if (!origin || !adminOrigins().includes(origin)) return reply({ code: 'forbidden' }, 403);
  } else if (!origin || !mainSiteOrigins(request).includes(origin)) {
    return reply({ code: 'forbidden' }, 403);
  }
  if (mode === 'recheck') {
    // The signed-in account's own email, never one from the body.
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user?.email) return reply({ code: 'unauthorized' }, 401);
    if (!password) return reply({ code: 'bad_request', message: INVALID }, 400);
    const checked = await recheckPassword({
      email: user.email,
      password,
      captchaToken: body.captchaToken,
      forwardCaptchaToken: body.forwardCaptchaToken,
      headers: request.headers,
      wrongPasswordMessage: 'Incorrect password. Please try again.',
    });
    if (!checked) return reply({ code: 'unavailable', message: UNAVAILABLE }, 503);
    if (!checked.ok) return reply({ code: checked.code, message: checked.message }, checked.status);
    return reply({ ok: true }, 200);
  }

  if (!email || !password) return reply({ code: 'bad_request', message: INVALID }, 400, cors);

  const result = await passwordSignIn({
    email,
    password,
    checkToken: body.captchaToken,
    forwardToken: body.forwardCaptchaToken,
    address: trustedClientAddress(request.headers),
  });
  if (!result.ok) return failure(result, cors);

  if (mode === 'admin') {
    return reply({
      ok: true,
      session: { access_token: result.session.access_token, refresh_token: result.session.refresh_token },
    }, 200, cors);
  }

  // Merchant: the session goes into the merchant's cookies, as a direct sign-in would.
  const supabase = await createClient();
  const { error } = await supabase.auth.setSession({
    access_token: result.session.access_token,
    refresh_token: result.session.refresh_token,
  });
  if (error) return reply({ code: 'unavailable', message: UNAVAILABLE }, 503);
  return reply({ ok: true, user: { id: result.user.id } }, 200);
}
