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

async function signInByEmail(service: SupabaseClient, email: string): Promise<boolean> {
  const { data: link, error } = await service.auth.admin.generateLink({ type: 'magiclink', email });
  const tokenHash = link?.properties?.hashed_token;
  if (error || !tokenHash) {
    logger.withContext({ op: 'otp-verify.one-time-link', ...safeLogErrorContext(error) }).error('[OTP Verify] One-time sign-in could not be issued');
    return false;
  }
  const supabase = await createClient();
  const { error: verifyError } = await supabase.auth.verifyOtp({ token_hash: tokenHash, type: 'magiclink' });
  if (verifyError) {
    logger.withContext({ op: 'otp-verify.one-time-verify', ...safeLogErrorContext(verifyError) }).error('[OTP Verify] One-time sign-in failed');
    return false;
  }
  return true;
}

export async function oneTimeSignIn(
  service: SupabaseClient,
  input: { existingUserId: string | null; phone: string; phoneEmail: string },
): Promise<OneTimeSignInResult> {
  if (input.existingUserId) {
    const userId = input.existingUserId;
    await service.auth.admin.updateUserById(userId, { phone_confirm: true });
    const { data: userData } = await service.auth.admin.getUserById(userId);
    const userEmail = userData?.user?.email || '';
    if (userEmail && await signInByEmail(service, userEmail)) return { ok: true, userId, isNewUser: false };
    // As before: an account without a usable email is moved to its phone email.
    await service.auth.admin.updateUserById(userId, { email: input.phoneEmail, email_confirm: true });
    if (await signInByEmail(service, input.phoneEmail)) return { ok: true, userId, isNewUser: false };
    return { ok: false, status: 500, message: 'Authentication failed. Please try again.' };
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
  if (!(await signInByEmail(service, input.phoneEmail))) {
    return { ok: false, status: 500, message: 'Account created but sign-in failed. Please try again.' };
  }
  return { ok: true, userId: newUser.user.id, isNewUser: true };
}
