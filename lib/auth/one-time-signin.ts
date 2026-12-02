/**
 * WhatsApp-code sign-in without a password (#1175 C1 A). Server only.
 *
 * After the WhatsApp code is verified, the account is signed in with a
 * one-time sign-in issued by the server (an admin magic-link token, verified
 * at once on the cookie client), instead of setting a temporary password and
 * signing in with it. The password pause never counts this (F5), and the
 * account's own password is left as it is.
 *
 * Same accounts as before: an existing account whose confirmed auth phone is
 * the verified phone, or a new account for that phone when sign-up is open.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { createClient } from '@/lib/supabase/server';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';

export type OneTimeSignInResult =
  | { ok: true; userId: string; isNewUser: boolean }
  | { ok: false; status: number; message: string };

/**
 * Sign the browser in as exactly `expectedUserId` through a one-time token for
 * `email`. Fails closed if the token belongs to any other account, before and
 * after it is used.
 */
async function signInAs(service: SupabaseClient, email: string, expectedUserId: string): Promise<boolean> {
  const { data: link, error } = await service.auth.admin.generateLink({ type: 'magiclink', email });
  const tokenHash = link?.properties?.hashed_token;
  if (error || !tokenHash) {
    logger.withContext({ op: 'otp-verify.one-time-link', ...safeLogErrorContext(error) }).error('[OTP Verify] One-time sign-in could not be issued');
    return false;
  }
  if (link?.user?.id !== expectedUserId) {
    logger.withContext({ op: 'otp-verify.one-time-link' }).error('[OTP Verify] One-time sign-in was for another account; refused');
    return false;
  }
  const supabase = await createClient();
  const { data: verified, error: verifyError } = await supabase.auth.verifyOtp({ token_hash: tokenHash, type: 'magiclink' });
  if (verifyError) {
    logger.withContext({ op: 'otp-verify.one-time-verify', ...safeLogErrorContext(verifyError) }).error('[OTP Verify] One-time sign-in failed');
    return false;
  }
  if (verified?.user?.id !== expectedUserId) {
    await supabase.auth.signOut({ scope: 'local' }).catch(() => {});
    logger.withContext({ op: 'otp-verify.one-time-verify' }).error('[OTP Verify] Signed-in account did not match; signed out');
    return false;
  }
  return true;
}

/** True when the auth user's phone is already this number and confirmed. */
export function phoneAlreadyConfirmed(
  user: { phone?: string | null; phone_confirmed_at?: string | null } | null | undefined,
  phone: string,
): boolean {
  const digits = (user?.phone || '').replace(/\D/g, '');
  return !!digits && digits === phone.replace(/\D/g, '') && !!user?.phone_confirmed_at;
}

export async function oneTimeSignIn(
  service: SupabaseClient,
  input: { existingUserId: string | null; phone: string; phoneEmail: string },
): Promise<OneTimeSignInResult> {
  if (input.existingUserId) {
    const userId = input.existingUserId;
    const failed = { ok: false as const, status: 500, message: 'Authentication failed. Please try again.' };
    let { data: userData } = await service.auth.admin.getUserById(userId);
    // Confirm the phone only when it isn't already this number, confirmed:
    // re-confirming would move phone_confirmed_at to now on every sign-in.
    if (!phoneAlreadyConfirmed(userData?.user, input.phone)) {
      await service.auth.admin.updateUserById(userId, { phone: input.phone, phone_confirm: true });
      ({ data: userData } = await service.auth.admin.getUserById(userId));
    }
    const user = userData?.user;
    // Only a confirmed email is used as it is (a one-time sign-in must never
    // confirm an email nobody proved). As before, an account without a usable
    // email is moved to its phone email.
    if (user?.email && user.email_confirmed_at && await signInAs(service, user.email, userId)) {
      return { ok: true, userId, isNewUser: false };
    }
    const { error: moveError } = await service.auth.admin.updateUserById(userId, { email: input.phoneEmail, email_confirm: true });
    if (moveError) {
      logger.withContext({ op: 'otp-verify.phone-email', ...safeLogErrorContext(moveError) }).error('[OTP Verify] Could not move account to its phone email');
      return failed;
    }
    if (await signInAs(service, input.phoneEmail, userId)) return { ok: true, userId, isNewUser: false };
    return failed;
  }

  const { isSignupOpen } = await import('@/lib/signup-gate');
  if (!(await isSignupOpen())) {
    return { ok: false, status: 403, message: 'Public signup is not yet open. Check back at launch.' };
  }
  const { data: newUser, error: createError } = await service.auth.admin.createUser({
    email: input.phoneEmail,
    phone: input.phone,
    phone_confirm: true,
    email_confirm: true,
    user_metadata: { phone_verified: true },
  });
  if (createError || !newUser?.user) {
    logger.withContext({ op: 'otp-verify.create-user', ...safeLogErrorContext(createError) }).error('[OTP Verify] Failed to create user');
    return { ok: false, status: 500, message: 'Failed to create account. Please try again.' };
  }
  if (!(await signInAs(service, input.phoneEmail, newUser.user.id))) {
    return { ok: false, status: 500, message: 'Account created but sign-in failed. Please try again.' };
  }
  return { ok: true, userId: newUser.user.id, isNewUser: true };
}
