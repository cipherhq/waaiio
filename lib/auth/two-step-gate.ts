/**
 * Merchant two-step code step at sign-in (#1175 F11, S9, S21; D3 A).
 *
 * From the start date (lib/platformSettings.ts, S21), a signed-in user with a
 * verified authenticator whose session is below aal2 must give the code
 * before the dashboard opens or any API answers. Enforced in two places:
 * - middleware.ts: dashboard pages redirect to the code step, and /api
 *   requests get 403 `two_step_required`;
 * - authenticateRequest (lib/api-auth.ts), as a second check.
 *
 * Requests with no signed-in user (webhooks, cron, WhatsApp, customers) are
 * never affected. Admin-site calls carry a Bearer token, not the main-site
 * cookies, so admin behaviour (SEC-005) is unchanged.
 *
 * Edge-safe: used by middleware.
 */
import type { SupabaseClient, User } from '@supabase/supabase-js';
import { isTwoStepRequiredNow } from '@/lib/platformSettings';

export const TWO_STEP_PAGE = '/login/two-step';
export const TWO_STEP_REQUIRED_CODE = 'two_step_required';

/** Page paths that redirect to the code step (signed-in pages). */
export const TWO_STEP_GATED_PAGE_PREFIXES = ['/dashboard', '/handover', '/verify/manage'] as const;

/**
 * The only /api routes a signed-in user at the code step may still call, each
 * with its reason. Exact paths: a new route is gated unless it is added here,
 * and lib/__tests__/merchant-aal-gates.test.ts checks this list against every
 * route under app/api.
 */
export const TWO_STEP_EXEMPT_API_ROUTES: Readonly<Record<string, string>> = {
  '/api/auth/sign-in': 'signing in again (password route)',
  '/api/auth/sign-in/clear-pause': 'a password reset ending a sign-in pause',
  '/api/auth/otp/send': 'signing in again with a WhatsApp code',
  '/api/auth/otp/verify': 'signing in again with a WhatsApp code',
  '/api/auth/session-bind': 'recording the new session right after sign-in (#1167)',
  '/api/auth/two-step-recovery': '"Lost your phone?" (F17)',
  '/api/auth/signup-status': 'public sign-up gate check',
  '/api/auth/email-otp': 'customer checkout codes, not a merchant action',
  '/api/auth/staging-signup': 'creating a new account (staging only)',
};

export function isTwoStepExemptApi(pathname: string): boolean {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  return Object.prototype.hasOwnProperty.call(TWO_STEP_EXEMPT_API_ROUTES, path);
}

export function isTwoStepGatedPage(pathname: string): boolean {
  return TWO_STEP_GATED_PAGE_PREFIXES.some(p => pathname === p || pathname.startsWith(`${p}/`));
}

/** A verified authenticator app (TOTP) on the server-validated user record. */
export function hasVerifiedTotp(user: Pick<User, 'factors'> | null | undefined): boolean {
  return !!user?.factors?.some(f => f.factor_type === 'totp' && f.status === 'verified');
}

/**
 * True when this session must give the authenticator code now. `user` must
 * come from `auth.getUser()` (server-validated). The session level comes from
 * the same access token; if it cannot be read, the session counts as aal1.
 */
export async function sessionNeedsTwoStep(
  supabase: Pick<SupabaseClient, 'auth'>,
  user: Pick<User, 'factors'> | null | undefined,
): Promise<boolean> {
  if (!hasVerifiedTotp(user)) return false;
  let level: string | null = null;
  try {
    const { data } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
    level = data?.currentLevel ?? null;
  } catch {
    level = null;
  }
  if (level === 'aal2') return false;
  return isTwoStepRequiredNow();
}
