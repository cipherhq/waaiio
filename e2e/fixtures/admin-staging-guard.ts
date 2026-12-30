/**
 * Admin-panel staging guard (#1699).
 *
 * The admin staging browser tests may only ever touch:
 *   - the admin-staging app            https://admin-staging.waaiio.com
 *   - the staging API it calls          https://staging.waaiio.com
 *   - the staging Supabase project      https://<STAGING_SUPABASE_REF>.supabase.co
 * Every other origin is refused before a run starts (assertAdminStagingTarget) and every
 * request to any other origin is aborted during a run (installAdminRequestGuard). There is no
 * localhost or preview escape hatch: production admin (admin.waaiio.com) and look-alike hosts
 * fail closed.
 *
 * Sign-in uses a dedicated staging QA admin. Its 2-step code is computed here from a secret
 * (RFC 6238 TOTP, Node's built-in crypto, no extra dependency). Missing credentials throw, so
 * the admin step fails rather than skipping (#1699 A3).
 */
import { createHmac } from 'node:crypto';
import { PRODUCTION_SUPABASE_REF, STAGING_SUPABASE_REF } from './staging-guard';

export const ADMIN_STAGING_ORIGIN = 'https://admin-staging.waaiio.com';
export const ADMIN_STAGING_API_ORIGIN = 'https://staging.waaiio.com';
export const ADMIN_STAGING_SUPABASE_ORIGIN = `https://${STAGING_SUPABASE_REF}.supabase.co`;

/** The only origins an admin staging run may send requests to. */
export const ADMIN_STAGING_ALLOWED_ORIGINS: ReadonlySet<string> = new Set([
  ADMIN_STAGING_ORIGIN,
  ADMIN_STAGING_API_ORIGIN,
  ADMIN_STAGING_SUPABASE_ORIGIN,
]);

/** Returns the admin-staging origin when baseUrl is exactly it; throws otherwise. */
export function assertAdminStagingTarget(baseUrl: string | undefined): string {
  if (!baseUrl) throw new Error('FAIL-CLOSED: no admin staging URL was given');
  let u: URL;
  try {
    u = new URL(baseUrl);
  } catch {
    throw new Error('FAIL-CLOSED: the admin staging URL does not parse');
  }
  if (u.hostname.toLowerCase().includes(PRODUCTION_SUPABASE_REF)) {
    throw new Error('FAIL-CLOSED: production database refused');
  }
  if (u.username || u.password) throw new Error('FAIL-CLOSED: credentials in the URL are refused');
  if (u.origin.toLowerCase() !== ADMIN_STAGING_ORIGIN || (u.pathname !== '/' && u.pathname !== '')) {
    throw new Error(`FAIL-CLOSED: admin tests only run against ${ADMIN_STAGING_ORIGIN}`);
  }
  return ADMIN_STAGING_ORIGIN;
}

/** True when a request URL may be sent during an admin staging run. */
export function isAllowedAdminStagingRequest(requestUrl: string): boolean {
  let u: URL;
  try {
    u = new URL(requestUrl);
  } catch {
    return false;
  }
  if (u.protocol === 'data:' || u.protocol === 'blob:') return true;
  if (u.username || u.password) return false;
  return ADMIN_STAGING_ALLOWED_ORIGINS.has(u.origin.toLowerCase());
}

/**
 * Aborts every browser request outside ADMIN_STAGING_ALLOWED_ORIGINS (third-party fonts and
 * analytics included). Returns the list of blocked requests, logged as scheme + host + path only.
 * Call before the first navigation.
 */
export async function installAdminRequestGuard(page: import('@playwright/test').Page): Promise<string[]> {
  const blocked: string[] = [];
  await page.context().route('**/*', async route => {
    const url = route.request().url();
    if (isAllowedAdminStagingRequest(url)) {
      await route.continue();
      return;
    }
    let diag = 'unparseable URL';
    try {
      const u = new URL(url);
      diag = `${u.protocol}//${u.host}${u.pathname}`;
    } catch { /* keep the placeholder */ }
    blocked.push(diag);
    await route.abort('blockedbyclient');
  });
  return blocked;
}

export interface AdminStagingCredentials {
  email: string;
  password: string;
  totpSecret: string;
}

/** Reads the QA admin's credentials; throws when any is missing (never skips). */
export function readAdminStagingCredentials(
  env: Record<string, string | undefined> = process.env,
): AdminStagingCredentials {
  const email = env.E2E_STAGING_ADMIN_EMAIL?.trim();
  const password = env.E2E_STAGING_ADMIN_PASSWORD;
  const totpSecret = env.E2E_STAGING_ADMIN_TOTP_SECRET?.trim();
  const missing = [
    !email && 'E2E_STAGING_ADMIN_EMAIL',
    !password && 'E2E_STAGING_ADMIN_PASSWORD',
    !totpSecret && 'E2E_STAGING_ADMIN_TOTP_SECRET',
  ].filter(Boolean);
  if (missing.length) throw new Error(`FAIL-CLOSED: missing admin staging secret(s): ${missing.join(', ')}`);
  base32Decode(totpSecret!); // a malformed secret fails here, before any browser starts
  return { email: email!, password: password!, totpSecret: totpSecret! };
}

/** Decodes RFC 4648 base32 (the format Supabase gives TOTP secrets in). */
export function base32Decode(input: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = input.toUpperCase().replace(/[\s=-]/g, '');
  if (!clean || /[^A-Z2-7]/.test(clean)) throw new Error('FAIL-CLOSED: the 2-step secret is not base32');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    value = ((value << 5) | alphabet.indexOf(ch)) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** RFC 6238 TOTP (HMAC-SHA1, 30-second step) for a raw key at a given time. */
export function totpFromKey(key: Buffer, timeMs: number, digits = 6): string {
  const counter = Math.floor(timeMs / 1000 / 30);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac('sha1', key).update(msg).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code = (hmac.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits;
  return code.toString().padStart(digits, '0');
}

/** The current 6-digit code for a base32 secret. */
export function totpNow(secretBase32: string, timeMs: number = Date.now()): string {
  return totpFromKey(base32Decode(secretBase32), timeMs);
}
