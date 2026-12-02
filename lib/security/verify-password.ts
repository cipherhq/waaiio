import { createClient as createSupabaseClient } from '@supabase/supabase-js';
import { recheckPassword, type RecheckResult } from '@/lib/auth/password-recheck';

const CHECK_UNAVAILABLE = "We couldn't check that right now. Please try again in a moment.";

/**
 * Check a signed-in user's password on the server before a sensitive change.
 *
 * In route mode this is the shared #1175 re-check (bot pass, pause, count).
 * Before route mode it uses a throwaway client so the caller's session
 * cookies are not rotated (same approach as /api/account/password).
 */
export async function verifyUserPassword(input: {
  email: string;
  password: string;
  captchaToken?: unknown;
  forwardCaptchaToken?: unknown;
  headers: Headers;
  wrongPasswordMessage: string;
}): Promise<RecheckResult> {
  const rechecked = await recheckPassword({
    email: input.email,
    password: input.password,
    captchaToken: input.captchaToken,
    forwardCaptchaToken: input.forwardCaptchaToken,
    headers: input.headers,
    wrongPasswordMessage: input.wrongPasswordMessage,
  });
  if (rechecked) return rechecked;

  const authCheck = createSupabaseClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    { auth: { persistSession: false, autoRefreshToken: false } },
  );
  const { error } = await authCheck.auth.signInWithPassword({ email: input.email, password: input.password });
  if (error) {
    // Only a wrong password is reported as wrong; Supabase limits or outages are not.
    const wrongPassword = error.status === 400 || error.code === 'invalid_credentials';
    return wrongPassword
      ? { ok: false, status: 403, code: 'invalid_credentials', message: input.wrongPasswordMessage }
      : { ok: false, status: 503, code: 'unavailable', message: CHECK_UNAVAILABLE };
  }
  await authCheck.auth.signOut({ scope: 'local' }).catch(() => {});
  return { ok: true };
}

export function requestIp(request: Request): string | null {
  return request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || null;
}
