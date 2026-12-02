import { createClient as createSupabaseClient } from '@supabase/supabase-js';

/**
 * Check a signed-in user's password on the server.
 *
 * Uses a throwaway client so the caller's session cookies are not rotated
 * (same approach as /api/payouts/setup and /api/payouts/disconnect).
 */
export async function verifyUserPassword(email: string, password: string): Promise<boolean> {
  if (!email || !password) return false;
  const authCheck = createSupabaseClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    { auth: { persistSession: false, autoRefreshToken: false } },
  );
  const { error } = await authCheck.auth.signInWithPassword({ email, password });
  return !error;
}

export function requestIp(request: Request): string | null {
  return request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || null;
}
