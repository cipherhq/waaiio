import type { SupabaseClient } from '@supabase/supabase-js';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';

export interface WebGuestInput {
  phone: string;
  email: string | null;
  emailVerified: boolean;
  firstName: string;
  lastName: string;
}

const digits = (v: string | null | undefined) => (v || '').replace(/\D/g, '');

/**
 * WS-I9 Option A (Owner 2026-12-16): the order's user_id.
 * - A confirmed email: the account whose own confirmed auth email it is, else a new email account.
 * - Otherwise the verified phone: the account whose own confirmed auth phone it is, else a new
 *   phone account (phone_confirm, no password, never a login).
 * A profile's phone/email column can be edited and is not proof, so only the auth user's own
 * confirmed phone/email is matched (same rule as /api/auth/otp/verify). An email nobody proved
 * is never used to find or create an account. Returns null on failure (caller keeps the token).
 */
export async function resolveWebGuestUser(service: SupabaseClient, input: WebGuestInput): Promise<string | null> {
  try {
    if (input.email && input.emailVerified) {
      const found = await findConfirmed(service, 'email', input.email);
      if (found) return found;
      const created = await create(service, { email: input.email, email_confirm: true }, input);
      if (created) return created;
      return findConfirmed(service, 'email', input.email);
    }
    const found = await findConfirmed(service, 'phone', input.phone);
    if (found) return found;
    const created = await create(service, { phone: input.phone, phone_confirm: true }, input);
    if (created) return created;
    // Lost a race with another checkout for the same phone.
    return findConfirmed(service, 'phone', input.phone);
  } catch (err) {
    logger.withContext({ op: 'web-checkout.guest-user', ...safeLogErrorContext(err) }).error('[WEB-SHOP] Guest user lookup failed');
    return null;
  }
}

async function findConfirmed(service: SupabaseClient, kind: 'email' | 'phone', value: string): Promise<string | null> {
  // Profiles hold a phone as +E164 or digits only (both forms are supported, see findUserByPhone),
  // so a phone lookup matches either; the auth user's own confirmed phone still decides.
  const lookup = kind === 'phone'
    ? service.from('profiles').select('id').in('phone', [`+${digits(value)}`, digits(value)])
    : service.from('profiles').select('id').eq('email', value);
  const { data: candidates } = await lookup.limit(5);
  for (const c of candidates ?? []) {
    const { data } = await service.auth.admin.getUserById(c.id as string);
    const u = data?.user;
    if (!u) continue;
    if (kind === 'email' && u.email?.toLowerCase() === value && u.email_confirmed_at) return u.id;
    if (kind === 'phone' && digits(u.phone) === digits(value) && u.phone_confirmed_at) return u.id;
  }
  return null;
}

async function create(
  service: SupabaseClient,
  identity: { email: string; email_confirm: true } | { phone: string; phone_confirm: true },
  input: WebGuestInput,
): Promise<string | null> {
  const { data, error } = await service.auth.admin.createUser({
    ...identity,
    user_metadata: { first_name: input.firstName, last_name: input.lastName, web_guest: true },
  });
  if (error || !data?.user) return null;
  const { error: profileError } = await service.from('profiles')
    .update({ first_name: input.firstName, last_name: input.lastName, phone: input.phone })
    .eq('id', data.user.id);
  if (profileError) {
    logger.withContext({ op: 'web-checkout.guest-profile', errorCode: profileError.code }).warn('[WEB-SHOP] Guest profile names not saved');
  }
  return data.user.id;
}
