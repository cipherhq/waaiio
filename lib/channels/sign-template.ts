import type { MetaCloudService } from './meta-cloud';
import { isStagingWhatsAppRouting } from './staging-whatsapp-routing';
import { matchesTemplateDefinition, readCompleteTemplateInventory } from './template-inventory';
import { SHARED_APPROVED_TEMPLATE_REFERENCE } from './shared-approved-template-reference';
import { logger } from '@/lib/logger';

/**
 * #1719: which WhatsApp template carries an e-signature request.
 *
 * The approved `document_signature_request` template has a fixed button address on the
 * production site, so on staging its "Review & Sign" button opens production. Staging uses a
 * staging-only copy with the same words whose button opens the staging site, the pattern the
 * invoice notice already uses (`invoice_payment_request_staging_v1`, lib/channels/invoice-template.ts).
 *
 * The copy is chosen only on staging infrastructure and only when the sending account's complete
 * template inventory holds it APPROVED, UTILITY and exactly as defined here. Otherwise (production,
 * not yet approved, changed, or the inventory can't be read) the caller's usual template is used,
 * so nothing changes until the staging copy is approved.
 */
export const SIGN_TEMPLATE = 'document_signature_request';
export const SIGN_STAGE_TEMPLATE = 'document_signature_request_staging_v1';
const LANGUAGE = 'en_US';
const STAGING_ORIGIN = 'https://staging.waaiio.com';
const INVENTORY_TIMEOUT_MS = 8_000;

const canonical = SHARED_APPROVED_TEMPLATE_REFERENCE.find(t => t.name === SIGN_TEMPLATE && t.language === LANGUAGE);

/** The staging copy: the canonical template with only its name and button address changed. */
export const SIGN_STAGE_DEFINITION = canonical ? {
  ...canonical,
  name: SIGN_STAGE_TEMPLATE,
  components: canonical.components.map(c => c.type === 'BUTTONS'
    ? { ...c, buttons: c.buttons.map(button => ({ ...button, url: `${STAGING_ORIGIN}/sign/{{1}}` })) }
    : c),
} : null;

// One inventory read per channel account object (one request), shared by every signer it sends to.
const stageReady = new WeakMap<object, Promise<boolean>>();

async function stageTemplateApproved(cloud: Pick<MetaCloudService, 'getTemplates'>): Promise<boolean> {
  if (!SIGN_STAGE_DEFINITION) return false;
  try {
    const inventory = await readCompleteTemplateInventory(cloud, AbortSignal.timeout(INVENTORY_TIMEOUT_MS));
    return inventory.some(t => t.status === 'APPROVED' && t.category === 'UTILITY'
      && matchesTemplateDefinition(t, SIGN_STAGE_DEFINITION));
  } catch (err) {
    logger.warn('[CONTRACT] Staging sign template inventory could not be read; using the usual template:', err);
    return false;
  }
}

/**
 * The template name to send a signing request with. `usual` is the caller's configured name
 * (WHATSAPP_CONTRACT_TEMPLATE or `document_signature_request`), returned unchanged outside staging.
 */
export async function signRequestTemplateName(
  cloud: Pick<MetaCloudService, 'getTemplates'> | null | undefined,
  usual: string,
): Promise<string> {
  if (!cloud || !isStagingWhatsAppRouting() || usual !== SIGN_TEMPLATE) return usual;
  let ready = stageReady.get(cloud);
  if (!ready) { ready = stageTemplateApproved(cloud); stageReady.set(cloud, ready); }
  return (await ready) ? SIGN_STAGE_TEMPLATE : usual;
}
