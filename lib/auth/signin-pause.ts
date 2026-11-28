/**
 * Per-account sign-in pause, kept in the shared store (#1175 S6, C2 = B).
 *
 * - One count key per account email, using a keyed hash of the normalised
 *   email (HMAC with a server-only secret), never the email itself.
 * - At PAUSE_MAX_FAILURES wrong passwords within PAUSE_WINDOW_MS, password
 *   sign-in for that account is paused for PAUSE_MS.
 * - One notice per pause: a notice key is set only if absent, so only one
 *   request sends it; a failed send deletes the key so a later attempt retries.
 * - An address-level count keeps the number of keys one address can create
 *   bounded.
 *
 * Every function throws StoreUnavailableError when the store cannot be
 * reached; the caller decides what to do (Q14 A: sign-in continues without
 * the pause, and Sentry is alerted).
 */

import { createHmac } from 'crypto';
import { getSharedRedis } from '@/lib/rate-limit';
import {
  ADDRESS_LIMIT_MS,
  ADDRESS_MAX_FAILURES,
  ADDRESS_WINDOW_MS,
  PAUSE_MAX_FAILURES,
  PAUSE_MS,
  PAUSE_WINDOW_MS,
} from './signin-config';

export class StoreUnavailableError extends Error {
  constructor(cause?: unknown) {
    super('Shared store unavailable');
    this.name = 'StoreUnavailableError';
    if (cause) (this as { cause?: unknown }).cause = cause;
  }
}

export function normaliseEmail(email: string): string {
  return email.trim().toLowerCase();
}

function keyedHash(secret: string, label: string, value: string): string {
  return createHmac('sha256', secret).update(`${label}:${value}`).digest('hex');
}

export function pauseKeys(secret: string, email: string) {
  const id = keyedHash(secret, 'waaiio-signin-pause', normaliseEmail(email));
  return {
    count: `sp:c:${id}`,
    pause: `sp:p:${id}`,
    notice: `sp:n:${id}`,
    retries: `sp:r:${id}`,
  };
}

export function addressKeys(secret: string, address: string) {
  const id = keyedHash(secret, 'waaiio-signin-address', address);
  return { count: `sp:a:${id}`, limit: `sp:l:${id}` };
}

function store() {
  const redis = getSharedRedis();
  if (!redis) throw new StoreUnavailableError();
  return redis;
}

async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof StoreUnavailableError) throw err;
    throw new StoreUnavailableError(err);
  }
}

export interface PauseState {
  paused: boolean;
  addressLimited: boolean;
}

/**
 * During a pause whose notice has not gone out yet (the earlier send failed and
 * released its key), claim the notice for this request. True for exactly one
 * request.
 */
/** Retries of a failed notice allowed per pause (each one may scan the account list). */
export const NOTICE_MAX_RETRIES = 3;

export async function claimPendingNotice(secret: string, email: string): Promise<boolean> {
  return guarded(async () => {
    const redis = store();
    const k = pauseKeys(secret, email);
    const ttl = await redis.pttl(k.pause);
    if (!(typeof ttl === 'number' && ttl > 0)) return false;
    // A retry counter left without an expiry (an earlier expiry call failed)
    // gets one here, so it can never outlive this pause.
    if ((await redis.pttl(k.retries)) === -1) await redis.pexpire(k.retries, ttl);
    const won = await redis.set(k.notice, '1', { px: ttl, nx: true });
    if (won !== 'OK') return false;
    const tries = Number(await redis.incr(k.retries)) || 0;
    await ensureWindow(redis, k.retries, tries, ttl);
    // Past the cap, keep the notice key so no further retries happen this pause.
    return tries <= NOTICE_MAX_RETRIES;
  });
}

/** Give a count key its window if it has none (first increment, or an earlier expiry call failed). */
async function ensureWindow(redis: ReturnType<typeof store>, key: string, n: number, windowMs: number): Promise<void> {
  if (n === 1 || (await redis.pttl(key)) === -1) await redis.pexpire(key, windowMs);
}

/** Is this account paused, or this address over its limit? */
export async function readPauseState(secret: string, email: string, address: string | null): Promise<PauseState> {
  return guarded(async () => {
    const redis = store();
    const k = pauseKeys(secret, email);
    const [pauseTtl, addressTtl] = await Promise.all([
      redis.pttl(k.pause),
      address ? redis.pttl(addressKeys(secret, address).limit) : Promise.resolve(-2),
    ]);
    return {
      paused: typeof pauseTtl === 'number' && pauseTtl > 0,
      addressLimited: typeof addressTtl === 'number' && addressTtl > 0,
    };
  });
}

export interface WrongPasswordResult {
  failures: number;
  /** True for the one request that started this pause and must send the notice. */
  sendNotice: boolean;
  paused: boolean;
}

/** Count one wrong password for this account (and address). */
export async function recordWrongPassword(secret: string, email: string, address: string | null): Promise<WrongPasswordResult> {
  return guarded(async () => {
    const redis = store();
    const k = pauseKeys(secret, email);
    const failures = Number(await redis.incr(k.count)) || 0;
    // Fixed window from the first wrong password.
    await ensureWindow(redis, k.count, failures, PAUSE_WINDOW_MS);
    if (address) {
      const ak = addressKeys(secret, address);
      const n = Number(await redis.incr(ak.count)) || 0;
      await ensureWindow(redis, ak.count, n, ADDRESS_WINDOW_MS);
      // The 20th wrong password starts a 15-minute limit for this address.
      if (n >= ADDRESS_MAX_FAILURES) await redis.set(ak.limit, '1', { px: ADDRESS_LIMIT_MS, nx: true });
    }
    if (failures < PAUSE_MAX_FAILURES) return { failures, sendNotice: false, paused: false };

    await redis.set(k.pause, '1', { px: PAUSE_MS });
    // Set-if-absent: only the request that wins this sends the notice.
    const won = await redis.set(k.notice, '1', { px: PAUSE_MS, nx: true });
    return { failures, sendNotice: won === 'OK', paused: true };
  });
}

/** A failed notice send: let the next attempt during this pause try again. */
export async function releaseNotice(secret: string, email: string): Promise<void> {
  await guarded(async () => {
    await store().del(pauseKeys(secret, email).notice);
  });
}

/** Correct password: the count starts again. */
export async function clearFailures(secret: string, email: string): Promise<void> {
  await guarded(async () => {
    await store().del(pauseKeys(secret, email).count);
  });
}

/** Password reset (C4) or admin clear (F16): end the pause. */
export async function clearPause(secret: string, email: string): Promise<void> {
  await guarded(async () => {
    const k = pauseKeys(secret, email);
    await store().del(k.count, k.pause, k.notice, k.retries);
  });
}
