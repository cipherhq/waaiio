import type { SupabaseClient, User } from '@supabase/supabase-js';

/** Exhaustive, fail-closed email collision check for privileged invitation flows. */
export async function authUserExists(service: SupabaseClient, email: string): Promise<boolean> {
  for (let page = 1; page <= 100; page += 1) {
    const { data, error } = await service.auth.admin.listUsers({ page, perPage: 100 });
    if (error) throw error;
    if (data.users.some(user => user.email?.toLowerCase() === email.toLowerCase())) return true;
    if (data.users.length < 100) return false;
  }
  throw new Error('Unable to complete existing-user check');
}

/**
 * The auth user with this email, or null. Same exhaustive, fail-closed scan as
 * authUserExists (throws when the scan cannot finish). Used once per sign-in
 * pause to find where to send the notice (#1175 S6).
 */
export async function findAuthUserByEmail(service: SupabaseClient, email: string): Promise<User | null> {
  const wanted = email.toLowerCase();
  for (let page = 1; page <= 100; page += 1) {
    const { data, error } = await service.auth.admin.listUsers({ page, perPage: 100 });
    if (error) throw error;
    const match = data.users.find(user => user.email?.toLowerCase() === wanted);
    if (match) return match;
    if (data.users.length < 100) return null;
  }
  throw new Error('Unable to complete existing-user check');
}
