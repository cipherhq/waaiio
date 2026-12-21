import { isStagingTestMode } from '@/lib/staging-test-mode';
import type { TitanDvaPaystackConfig } from './paystack';
import { isTitanDvaPaystackKey } from './key-format';

export interface TitanDvaStagingConfig {
  provider: TitanDvaPaystackConfig;
  emailHmacSecret: string;
}

/** No production key, default Paystack key, merchant credential or environment fallback. */
export function titanDvaStagingConfig(): TitanDvaStagingConfig | null {
  if (process.env.WAAIIO_ENVIRONMENT !== 'staging' || !isStagingTestMode()) return null;
  const secretKey = process.env.PAYSTACK_DVA_TEST_SECRET_KEY;
  const integration = process.env.PAYSTACK_DVA_TEST_INTEGRATION_ID;
  const emailHmacSecret = process.env.TITAN_DVA_EMAIL_HMAC_SECRET;
  if (!isTitanDvaPaystackKey('test', secretKey) || !integration || !/^[1-9]\d*$/.test(integration)
    || !Number.isSafeInteger(Number(integration)) || !emailHmacSecret
    || Buffer.byteLength(emailHmacSecret, 'utf8') < 32) return null;
  return { provider: { domain: 'test', integrationId: Number(integration), secretKey }, emailHmacSecret };
}

/** Paystack restricted API keys cannot authenticate the webhook. The test signing secret is separate. */
export function titanDvaWebhookSigningSecret(): string | null {
  if (process.env.WAAIIO_ENVIRONMENT !== 'staging' || !isStagingTestMode()) return null;
  const secret = process.env.PAYSTACK_DVA_TEST_WEBHOOK_SIGNING_SECRET;
  return secret && /^whsec_\S+$/.test(secret) ? secret : null;
}

/** Creation/display kill switch; receipt reconciliation can use the separate configuration reader. */
export function titanDvaEntryEnabled(): boolean {
  return process.env.TITAN_DVA_ENABLED === 'true' && titanDvaStagingConfig() !== null
    && titanDvaWebhookSigningSecret() !== null;
}
