/**
 * Admin sign-in through Waaiio's sign-in route on the main site (#1175 S5).
 *
 * Route mode is used only when this build has the sign-in widget's site key
 * (VITE_SIGNIN_TURNSTILE_SITE_KEY) AND the main site says the route is ready.
 * Otherwise the admin page keeps today's direct sign-in. If the main site
 * cannot be asked but the key is built in, route mode is used (no silent
 * fallback once the setting exists).
 *
 * The route answers admin origins only and sets no main-site cookie; it
 * returns the session, which this page stores with supabase.auth.setSession.
 * The two-step and passkey steps then run exactly as before.
 */
import { getAdminApiBase } from './adminApi';

export function adminSigninSiteKey(): string {
  return ((import.meta.env.VITE_SIGNIN_TURNSTILE_SITE_KEY as string | undefined) || '').trim();
}

export interface AdminRouteMode {
  routeMode: boolean;
  forwardCaptcha: boolean;
}

export async function loadAdminRouteMode(): Promise<AdminRouteMode> {
  if (!adminSigninSiteKey()) return { routeMode: false, forwardCaptcha: false };
  try {
    const res = await fetch(`${getAdminApiBase()}/api/auth/sign-in`, { method: 'GET', cache: 'no-store' });
    const data = await res.json() as { ready?: boolean; forwardCaptcha?: boolean };
    return { routeMode: data.ready === true, forwardCaptcha: data.forwardCaptcha === true };
  } catch {
    return { routeMode: true, forwardCaptcha: false };
  }
}

export type AdminRouteSignIn =
  | { ok: true; session: { access_token: string; refresh_token: string } }
  | { ok: false; code: string; message: string };

export async function adminRouteSignIn(input: {
  email: string; password: string; captchaToken: string; forwardCaptchaToken?: string;
}): Promise<AdminRouteSignIn> {
  try {
    const res = await fetch(`${getAdminApiBase()}/api/auth/sign-in`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'admin', ...input }),
    });
    const data = await res.json().catch(() => ({})) as {
      code?: string; message?: string; session?: { access_token: string; refresh_token: string };
    };
    if (res.ok && data.session) return { ok: true, session: data.session };
    const code = data.code || 'unavailable';
    // Same text as the direct admin sign-in for a wrong password or an unconfirmed email.
    const message = code === 'invalid_credentials' || code === 'email_not_confirmed'
      ? 'Invalid email or password.'
      : (data.message || 'An error occurred. Please try again.');
    return { ok: false, code, message };
  } catch {
    return { ok: false, code: 'unavailable', message: 'An error occurred. Please try again.' };
  }
}
