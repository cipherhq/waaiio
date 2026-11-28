/**
 * Settings for Waaiio's sign-in route (#1175 S5, S6, S20). Server only.
 *
 * Route mode is on only when every Owner setting it needs is present on this
 * environment (#1175 §3.1 steps 2, 3 and 4, coordinator decision Q1):
 * - NEXT_PUBLIC_SIGNIN_TURNSTILE_SITE_KEY: the sign-in widget's site key (step 2)
 * - SIGNIN_TURNSTILE_SECRET_KEY: the sign-in widget's secret (step 4)
 * - SUPABASE_SECRET_KEY: a Supabase secret API key, sb_secret_… (step 4)
 * - UPSTASH_REDIS_REST_URL / _TOKEN: the shared store (step 3)
 * Until then the sign-in pages keep today's direct path.
 */

import { getSharedRedis } from '@/lib/rate-limit';

/** Wrong passwords for one account, within the window, that start a pause (Q3 A). */
export const PAUSE_MAX_FAILURES = 5;
export const PAUSE_WINDOW_MS = 15 * 60_000;
/** How long password sign-in stays paused (W2, W5, W11 say 15 minutes). */
export const PAUSE_MS = 15 * 60_000;
export const PAUSE_MINUTES = PAUSE_MS / 60_000;

/**
 * Address-level bound on wrong passwords at the route (S6; Owner answer
 * 2026-11-28, option A): 20 wrong passwords from one address within 15
 * minutes limit password sign-in from that address (W6) for 15 minutes.
 */
export const ADDRESS_MAX_FAILURES = 20;
export const ADDRESS_WINDOW_MS = 15 * 60_000;
export const ADDRESS_LIMIT_MS = 15 * 60_000;

export interface SigninEnv {
  siteKey: string;
  turnstileSecret: string;
  supabaseSecretKey: string;
  supabaseUrl: string;
  /** S5 fallback: forward a second check pass to Supabase as captchaToken. */
  forwardCaptcha: boolean;
}

function env(name: string): string {
  return (process.env[name] || '').trim();
}

export function readSigninEnv(): SigninEnv {
  return {
    siteKey: env('NEXT_PUBLIC_SIGNIN_TURNSTILE_SITE_KEY'),
    turnstileSecret: env('SIGNIN_TURNSTILE_SECRET_KEY'),
    supabaseSecretKey: env('SUPABASE_SECRET_KEY'),
    supabaseUrl: env('NEXT_PUBLIC_SUPABASE_URL'),
    forwardCaptcha: env('SIGNIN_CAPTCHA_FORWARD') === 'true',
  };
}

/** Names of the missing settings; empty when route mode is on. Names only, never values. */
export function missingSigninSettings(e: SigninEnv = readSigninEnv()): string[] {
  const missing: string[] = [];
  if (!e.siteKey) missing.push('NEXT_PUBLIC_SIGNIN_TURNSTILE_SITE_KEY');
  if (!e.turnstileSecret) missing.push('SIGNIN_TURNSTILE_SECRET_KEY');
  if (!e.supabaseSecretKey) missing.push('SUPABASE_SECRET_KEY');
  if (!e.supabaseUrl) missing.push('NEXT_PUBLIC_SUPABASE_URL');
  if (!getSharedRedis()) missing.push('UPSTASH_REDIS_REST_URL');
  return missing;
}

export function signinRouteReady(): boolean {
  return missingSigninSettings().length === 0;
}

/**
 * The person's address as Vercel saw it (S20): Vercel's own client-address
 * header, never the first value of a raw x-forwarded-for chain. Null when the
 * request did not come through Vercel (local development).
 */
export function trustedClientAddress(headers: Headers): string | null {
  const vercel = headers.get('x-vercel-forwarded-for')?.split(',')[0]?.trim();
  if (vercel) return vercel;
  const real = headers.get('x-real-ip')?.trim();
  return real || null;
}
