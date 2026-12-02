/**
 * The one server helper every Waaiio password sign-in goes through once route
 * mode is on (#1175 S5). Server only.
 *
 * Order:
 * 1. Verify the bot-check pass with the sign-in widget's secret (fail closed).
 * 2. Check the account's pause and the address limit in the shared store.
 * 3. Sign in with a single-purpose Supabase client built for this request:
 *    the secret API key, the person's address in Sb-Forwarded-For (S20), no
 *    stored session, used for nothing else.
 * 4. A wrong password counts toward the pause (and starts it, with one
 *    notice); a correct one clears the count.
 *
 * Shared store unreachable (Q14 A): sign-in continues without the pause
 * check, and Sentry is alerted at once.
 */

import { createClient as createSupabaseClient, type Session, type User } from '@supabase/supabase-js';
import * as Sentry from '@sentry/nextjs';
import { verifyTurnstileToken } from '@/lib/security/turnstile';
import { logger } from '@/lib/logger';
import { readSigninEnv, missingSigninSettings } from './signin-config';
import {
  StoreUnavailableError,
  claimPendingNotice,
  clearFailures,
  normaliseEmail,
  readPauseState,
  recordWrongPassword,
  releaseNotice,
} from './signin-pause';
import { sendPauseNotice } from './signin-pause-notice';

export type PasswordSignInResult =
  | { ok: true; session: Session; user: User }
  | { ok: false; reason: 'check_failed' | 'check_unavailable' | 'paused' | 'address_limited' | 'rate_limited' | 'invalid_credentials' | 'email_not_confirmed' | 'unavailable' | 'misconfigured' };

export interface PasswordSignInInput {
  email: string;
  password: string;
  /** Bot-check pass verified by Waaiio. */
  checkToken: unknown;
  /** Second pass, forwarded to Supabase only when SIGNIN_CAPTCHA_FORWARD is on. */
  forwardToken?: unknown;
  /** The person's address from Vercel's trusted header, or null. */
  address: string | null;
  /**
   * false for a password re-check (Settings, payouts, change password): the
   * password is verified, the pass and pause apply, but the new session is
   * ended at once and none is returned, so the person's own session (and
   * its assurance level) is untouched (#1175 F4, S9).
   */
  keepSession?: boolean;
}

function alertStore(operation: string): void {
  logger.withContext({ op: `signin-pause.${operation}` }).error('[SIGNIN] Shared store unreachable, continuing without the pause');
  Sentry.captureMessage('Sign-in pause store unreachable; sign-in continues without the pause', {
    level: 'error',
    tags: { component: 'signin-pause', operation },
  });
}

function isWrongPassword(error: { status?: number; code?: string; message?: string }): boolean {
  return error.code === 'invalid_credentials' || (error.status === 400 && /invalid login credentials/i.test(error.message || ''));
}

/** Send the one pause notice; a failed send releases the key so a later attempt retries. */
async function notify(secret: string, email: string): Promise<void> {
  const sent = await sendPauseNotice(email);
  if (sent === 'failed') await releaseNotice(secret, email);
}

export async function passwordSignIn(input: PasswordSignInInput): Promise<PasswordSignInResult> {
  const env = readSigninEnv();
  if (missingSigninSettings(env).length > 0) {
    Sentry.captureMessage('Sign-in route called without its settings', { level: 'error', tags: { component: 'signin-route' } });
    return { ok: false, reason: 'misconfigured' };
  }

  // 1. Waaiio's own check, with the sign-in widget's secret only.
  const check = await verifyTurnstileToken(input.checkToken, { secret: env.turnstileSecret });
  if (!check.ok) return { ok: false, reason: check.status === 503 ? 'check_unavailable' : 'check_failed' };

  const email = normaliseEmail(input.email);
  const secret = env.supabaseSecretKey;

  // 2. Pause and address limit.
  let storeUp = true;
  try {
    const state = await readPauseState(secret, email, input.address);
    if (state.paused) {
      // A notice whose earlier send failed is retried by the next attempt (S6).
      // A store error here never lets this attempt through: the pause was read.
      try {
        if (await claimPendingNotice(secret, email)) await notify(secret, email);
      } catch (err) {
        if (!(err instanceof StoreUnavailableError)) throw err;
        alertStore('notice');
      }
      return { ok: false, reason: 'paused' };
    }
    if (state.addressLimited) return { ok: false, reason: 'address_limited' };
  } catch (err) {
    if (!(err instanceof StoreUnavailableError)) throw err;
    storeUp = false;
    alertStore('check');
  }

  // 3. Single-purpose client for this request.
  const headers: Record<string, string> = {};
  if (input.address) headers['Sb-Forwarded-For'] = input.address;
  const client = createSupabaseClient(env.supabaseUrl, secret, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { headers },
  });
  const forward = env.forwardCaptcha && typeof input.forwardToken === 'string' && input.forwardToken
    ? { captchaToken: input.forwardToken }
    : undefined;
  const { data, error } = await client.auth.signInWithPassword({
    email,
    password: input.password,
    ...(forward ? { options: forward } : {}),
  });

  if (error || !data.session || !data.user) {
    if (error && isWrongPassword(error)) {
      if (storeUp) {
        try {
          const counted = await recordWrongPassword(secret, email, input.address);
          if (counted.sendNotice) await notify(secret, email);
        } catch (err) {
          if (!(err instanceof StoreUnavailableError)) throw err;
          alertStore('record');
        }
      }
      return { ok: false, reason: 'invalid_credentials' };
    }
    if (error?.code === 'email_not_confirmed' || /email not confirmed/i.test(error?.message || '')) {
      return { ok: false, reason: 'email_not_confirmed' };
    }
    // Supabase's own per-address limit (the direct path told people to wait).
    if (error?.status === 429 || /rate limit/i.test(error?.message || '')) {
      return { ok: false, reason: 'rate_limited' };
    }
    logger.withContext({ op: 'signin.supabase', status: error?.status ?? null, code: error?.code ?? null })
      .warn('[SIGNIN] Supabase sign-in did not complete');
    return { ok: false, reason: 'unavailable' };
  }

  if (input.keepSession === false) {
    await client.auth.signOut({ scope: 'local' }).catch(() => {});
  }

  // 4. Correct password: the count starts again.
  if (storeUp) {
    try {
      await clearFailures(secret, email);
    } catch (err) {
      if (!(err instanceof StoreUnavailableError)) throw err;
      alertStore('clear');
    }
  }
  return { ok: true, session: data.session, user: data.user };
}
