import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STAGING_APP_PROJECT_ID, STAGING_SUPABASE_URL } from '@/lib/staging-test-mode';
import { titanDvaEntryEnabled, titanDvaStagingConfig, titanDvaWebhookSigningSecret } from '../config';

beforeEach(() => {
  vi.stubEnv('WAAIIO_ENVIRONMENT', 'staging');
  vi.stubEnv('VERCEL_PROJECT_ID', STAGING_APP_PROJECT_ID);
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', STAGING_SUPABASE_URL);
  vi.stubEnv('PAYSTACK_DVA_TEST_SECRET_KEY', ['sk_test','synthetic'].join('_'));
  vi.stubEnv('PAYSTACK_DVA_TEST_INTEGRATION_ID', '1234');
  vi.stubEnv('TITAN_DVA_EMAIL_HMAC_SECRET', 'synthetic-test-only-key-with-more-than-32-bytes');
  vi.stubEnv('PAYSTACK_DVA_TEST_WEBHOOK_SIGNING_SECRET', 'whsec_fixture_only');
  vi.stubEnv('TITAN_DVA_ENABLED', 'false');
});
afterEach(() => vi.unstubAllEnvs());

describe('Titan DVA staging-only provider configuration', () => {
  it.each(['sk_test', 'rk_test'])('keeps creation off with %s while allowing configured receipt reconciliation', (prefix) => {
    const secretKey = [prefix, 'synthetic'].join('_');
    vi.stubEnv('PAYSTACK_DVA_TEST_SECRET_KEY', secretKey);
    expect(titanDvaStagingConfig()?.provider).toEqual({ domain: 'test', integrationId: 1234, secretKey });
    expect(titanDvaEntryEnabled()).toBe(false);
    vi.stubEnv('TITAN_DVA_ENABLED', 'true');
    expect(titanDvaEntryEnabled()).toBe(true);
  });

  it.each([
    '', undefined, 'sk_test_', 'rk_test_', ['sk_live', 'fixture'].join('_'), ['rk_live', 'fixture'].join('_'),
    'pk_test_fixture', 'RK_test_fixture', 'rk_TEST_fixture', 'rk_test_bad_suffix',
    ' rk_test_fixture', 'rk_test_fixture ', 'sk_test_fixture\n', 'rk_test_fixture\r\n',
    'rk_test_fixture\u2028', 'rk_test_fixture\t', 'rk_test_fixture\u0001',
  ])('rejects an unsupported or malformed test credential (case %#)', (key) => {
    vi.stubEnv('PAYSTACK_DVA_TEST_SECRET_KEY', key);
    vi.stubEnv('TITAN_DVA_ENABLED', 'true');
    expect(titanDvaStagingConfig()).toBeNull();
    expect(titanDvaEntryEnabled()).toBe(false);
  });

  it.each(['', 'sk_test_fixture', 'whsec_'])('prevents admission without a distinct signing secret, preserving recovery', (secret) => {
    vi.stubEnv('PAYSTACK_DVA_TEST_WEBHOOK_SIGNING_SECRET', secret);
    vi.stubEnv('TITAN_DVA_ENABLED', 'true');
    expect(titanDvaWebhookSigningSecret()).toBeNull();
    expect(titanDvaEntryEnabled()).toBe(false);
    expect(titanDvaStagingConfig()?.provider.integrationId).toBe(1234);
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
