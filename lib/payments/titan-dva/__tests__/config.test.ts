import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STAGING_APP_PROJECT_ID, STAGING_SUPABASE_URL } from '@/lib/staging-test-mode';
import { titanDvaEntryEnabled, titanDvaStagingConfig } from '../config';

beforeEach(() => {
  vi.stubEnv('WAAIIO_ENVIRONMENT', 'staging');
  vi.stubEnv('VERCEL_PROJECT_ID', STAGING_APP_PROJECT_ID);
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', STAGING_SUPABASE_URL);
  vi.stubEnv('PAYSTACK_DVA_TEST_SECRET_KEY', ['sk_test','synthetic'].join('_'));
  vi.stubEnv('PAYSTACK_DVA_TEST_INTEGRATION_ID', '1234');
  vi.stubEnv('TITAN_DVA_EMAIL_HMAC_SECRET', 'synthetic-test-only-key-with-more-than-32-bytes');
  vi.stubEnv('TITAN_DVA_ENABLED', 'false');
});
afterEach(() => vi.unstubAllEnvs());

describe('Titan DVA staging-only provider configuration', () => {
  it('keeps creation off while allowing configured receipt reconciliation', () => {
    expect(titanDvaStagingConfig()?.provider).toMatchObject({ domain: 'test', integrationId: 1234 });
    expect(titanDvaEntryEnabled()).toBe(false);
    vi.stubEnv('TITAN_DVA_ENABLED', 'true');
    expect(titanDvaEntryEnabled()).toBe(true);
  });

  it.each([
    ['WAAIIO_ENVIRONMENT', 'production'],
    ['VERCEL_PROJECT_ID', 'other-project'],
    ['NEXT_PUBLIC_SUPABASE_URL', 'https://different.invalid'],
    ['PAYSTACK_DVA_TEST_SECRET_KEY', ['sk_live','synthetic'].join('_')],
    ['PAYSTACK_DVA_TEST_INTEGRATION_ID', '0'],
    ['TITAN_DVA_EMAIL_HMAC_SECRET', 'too-short'],
  ])('fails closed on invalid configuration variable %s', (variable, value) => {
    vi.stubEnv(variable, value);
    vi.stubEnv('TITAN_DVA_ENABLED', 'true');
    expect(titanDvaStagingConfig()).toBeNull();
    expect(titanDvaEntryEnabled()).toBe(false);
  });
});
