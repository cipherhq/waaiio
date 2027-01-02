/** #1699 A1/A3: the admin staging tests refuse every target but admin-staging and never skip. */
import { describe, expect, it } from 'vitest';
import {
  ADMIN_STAGING_ORIGIN,
  assertAdminStagingTarget,
  base32Decode,
  isAllowedAdminStagingRequest,
  readAdminStagingCredentials,
  totpFromKey,
  totpNow,
} from '../../e2e/fixtures/admin-staging-guard';

describe('admin staging target', () => {
  it('accepts exactly https://admin-staging.waaiio.com', () => {
    expect(assertAdminStagingTarget('https://admin-staging.waaiio.com')).toBe(ADMIN_STAGING_ORIGIN);
    expect(assertAdminStagingTarget('https://admin-staging.waaiio.com/')).toBe(ADMIN_STAGING_ORIGIN);
    expect(assertAdminStagingTarget('https://ADMIN-STAGING.waaiio.com/')).toBe(ADMIN_STAGING_ORIGIN);
  });

  it('refuses production admin, other apps, look-alikes, plain http, local hosts and deep paths', () => {
    for (const u of [
      'https://admin.waaiio.com',
      'https://waaiio.com',
      'https://www.waaiio.com',
      'https://staging.waaiio.com',
      'http://admin-staging.waaiio.com',
      'https://admin-staging.waaiio.com.evil.test',
      'https://evil-admin-staging.waaiio.com',
      'https://admin-staging.waaiio.com:8443',
      'https://user:pw@admin-staging.waaiio.com',
      'https://admin-staging.waaiio.com/dashboard',
      'http://localhost:5173',
      'https://waaiio-admin-staging.vercel.app',
      'https://cxcmiqotkowhxinjbytg.supabase.co',
      'not a url',
    ]) {
      expect(() => assertAdminStagingTarget(u), u).toThrow(/FAIL-CLOSED/);
    }
  });

  it('refuses a missing target', () => {
    expect(() => assertAdminStagingTarget(undefined)).toThrow(/FAIL-CLOSED/);
    expect(() => assertAdminStagingTarget('')).toThrow(/FAIL-CLOSED/);
  });
});

describe('admin staging request guard', () => {
  it('allows only admin-staging, the staging API and the staging Supabase project', () => {
    expect(isAllowedAdminStagingRequest('https://admin-staging.waaiio.com/assets/app.js')).toBe(true);
    expect(isAllowedAdminStagingRequest('https://staging.waaiio.com/api/admin/businesses?page=1')).toBe(true);
    expect(isAllowedAdminStagingRequest('https://tqjvrzopvtczxfxiwmnz.supabase.co/auth/v1/token')).toBe(true);
    expect(isAllowedAdminStagingRequest('data:image/png;base64,AAAA')).toBe(true);
  });

  it('blocks production, other Supabase projects, third parties and credentials in URLs', () => {
    for (const u of [
      'https://admin.waaiio.com/',
      'https://waaiio.com/api/admin/businesses',
      'https://www.waaiio.com/',
      'https://cxcmiqotkowhxinjbytg.supabase.co/auth/v1/token',
      'https://otherref.supabase.co/rest/v1/x',
      'https://fonts.googleapis.com/css',
      'https://us.i.posthog.com/e',
      'http://staging.waaiio.com/api/x',
      'https://u:p@staging.waaiio.com/api/x',
      'not a url',
    ]) {
      expect(isAllowedAdminStagingRequest(u), u).toBe(false);
    }
  });
});

describe('admin staging credentials', () => {
  const full = {
    E2E_STAGING_ADMIN_EMAIL: 'qa-admin@example.test',
    E2E_STAGING_ADMIN_PASSWORD: 'not-a-real-password',
    E2E_STAGING_ADMIN_TOTP_SECRET: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
  };

  it('returns all three when present', () => {
    expect(readAdminStagingCredentials(full)).toEqual({
      email: 'qa-admin@example.test',
      password: 'not-a-real-password',
      totpSecret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
    });
  });

  it('throws (never skips) when any is missing or blank, naming only the variable', () => {
    for (const key of Object.keys(full) as (keyof typeof full)[]) {
      const env = { ...full, [key]: '' };
      expect(() => readAdminStagingCredentials(env), key).toThrow(new RegExp(`FAIL-CLOSED.*${key}`));
    }
    expect(() => readAdminStagingCredentials({})).toThrow(/E2E_STAGING_ADMIN_EMAIL.*PASSWORD.*TOTP_SECRET/);
  });

  it('throws on a secret that is not base32', () => {
    expect(() => readAdminStagingCredentials({ ...full, E2E_STAGING_ADMIN_TOTP_SECRET: 'not-base32!' })).toThrow(/base32/);
  });
});

describe('2-step code (RFC 6238)', () => {
  // RFC 6238 Appendix B, SHA-1: key "12345678901234567890". The 8-digit reference values
  // are cut to their last 6 digits, which is what a 6-digit code is.
  const key = Buffer.from('12345678901234567890', 'ascii');
  const vectors: [number, string][] = [
    [59, '94287082'],
    [1111111109, '07081804'],
    [1111111111, '14050471'],
    [1234567890, '89005924'],
    [2000000000, '69279037'],
    [20000000000, '65353130'],
  ];

  it('matches the RFC 6238 SHA-1 test vectors', () => {
    for (const [t, code] of vectors) {
      expect(totpFromKey(key, t * 1000, 8), String(t)).toBe(code);
      expect(totpFromKey(key, t * 1000), String(t)).toBe(code.slice(-6));
    }
  });

  it('decodes base32 and computes the same codes from the base32 secret', () => {
    expect(base32Decode('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ').equals(key)).toBe(true);
    expect(base32Decode('gezd gnbv gy3t qojq gezd gnbv gy3t qojq').equals(key)).toBe(true);
    expect(totpNow('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 59_000)).toBe('287082');
  });

  it('refuses an empty or non-base32 secret', () => {
    expect(() => base32Decode('')).toThrow(/base32/);
    expect(() => base32Decode('ABC1')).toThrow(/base32/);
  });
});
