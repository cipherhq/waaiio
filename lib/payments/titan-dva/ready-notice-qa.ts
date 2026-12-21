/** Temporary, server-only staging acceptance seam for one genuine DVA create. */
import { logger } from '@/lib/logger';
import type { AccountProvider, TitanDvaCustomerScope } from './account-service';
import { titanDvaEntryEnabled, titanDvaStagingConfig, type TitanDvaStagingConfig } from './config';
import { TitanDvaProviderError } from './paystack';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const E164 = /^\+[1-9]\d{7,14}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const MAX_WINDOW_MS = 2 * 60 * 60 * 1000;

/** The pin is configured out of band for the one authorized synthetic customer. */
function currentPin(config: TitanDvaStagingConfig, scope: TitanDvaCustomerScope): string | null {
  const raw = process.env.TITAN_DVA_READY_QA_LOST_ACK_PIN;
  if (!raw || !E164.test(scope.phone) || !titanDvaEntryEnabled() || process.env.TITAN_DVA_READY_NOTICES_ENABLED !== 'true') return null;
  const current = titanDvaStagingConfig();
  if (!current || current.provider.domain !== 'test' || config.provider.domain !== 'test'
    || current.provider.integrationId !== config.provider.integrationId
    || current.provider.secretKey !== config.provider.secretKey || current.emailHmacSecret !== config.emailHmacSecret) return null;
  try {
    const pin = JSON.parse(raw);
    if (!pin || typeof pin !== 'object' || Array.isArray(pin) || Object.keys(pin).length !== 4
      || typeof pin.businessId !== 'string' || !UUID.test(pin.businessId)
      || pin.businessId !== scope.businessId || pin.businessId !== process.env.TITAN_DVA_STAGING_TEST_BUSINESS_ID
      || typeof pin.customerId !== 'string' || !UUID.test(pin.customerId) || pin.customerId !== scope.customerId
      || pin.integrationId !== config.provider.integrationId || typeof pin.expiresAt !== 'string' || !ISO_UTC.test(pin.expiresAt)) return null;
    const expiresAt = Date.parse(pin.expiresAt);
    const now = Date.now();
    if (!Number.isFinite(expiresAt) || new Date(expiresAt).toISOString() !== pin.expiresAt
      || expiresAt <= now || expiresAt - now > MAX_WINDOW_MS) return null;
    return raw;
  } catch { return null; }
}

/**
 * Leave ordinary provider behavior intact. Only after the genuine provider
 * validates one actual assignment may the exact still-armed QA scope lose
 * its response. M658's existing durable dispatch claim prevents another POST;
 * M670's normal read-only reconciliation owns any subsequent notice.
 */
export function withDvaReadyQaLostResponse(
  provider: AccountProvider,
  config: TitanDvaStagingConfig,
  scope: TitanDvaCustomerScope,
  currentPrivateScope: () => Promise<boolean>,
): AccountProvider {
  const armedPin = currentPin(config, scope);
  if (!armedPin || provider.domain !== 'test' || provider.integrationId !== config.provider.integrationId
    || provider.bankSlug !== 'test-bank') return provider;

  async function stillArmed(): Promise<boolean> {
    try {
      return currentPin(config, scope) === armedPin && await currentPrivateScope()
        && currentPin(config, scope) === armedPin;
    } catch { return false; }
  }

  return {
    domain: provider.domain,
    integrationId: provider.integrationId,
    bankSlug: provider.bankSlug,
    checkAvailability: provider.checkAvailability.bind(provider),
    findCustomer: provider.findCustomer.bind(provider),
    createCustomer: provider.createCustomer.bind(provider),
    fetchCustomerAccount: provider.fetchCustomerAccount.bind(provider),
    async createAccount(customerCode, authorizeDispatch, identity) {
      let armedBeforeDispatch = false;
      const result = await provider.createAccount(customerCode, async () => {
        // The original durable claim remains the last awaited authorization
        // before the normal provider POST; a failed QA check never blocks it.
        armedBeforeDispatch = identity.phone === scope.phone && await stillArmed();
        return authorizeDispatch();
      }, identity);
      if (armedBeforeDispatch && await stillArmed()) {
        logger.info('[Titan DVA QA] Validated sandbox assignment response withheld for one controlled reconciliation test');
        throw new TitanDvaProviderError('provider_unavailable');
      }
      return result;
    },
  };
}
