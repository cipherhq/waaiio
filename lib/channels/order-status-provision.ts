import type { SupabaseClient } from '@supabase/supabase-js';
import { channelAccessToken } from '@/lib/channels/channel-key';
import { REQUIRED_TEMPLATES } from '@/lib/channels/capability-template-definitions';
import { MetaCloudService, TemplateCreateError, type CreateTemplateInput, type MessageTemplate } from '@/lib/channels/meta-cloud';
import { observeTemplateReadiness, readCompleteTemplateInventory } from '@/lib/channels/template-inventory';

const NAME = 'order_status_update';
const LANG = 'en_US';
const META_ID = /^[1-9]\d{0,31}$/;
const MAX_OWNERSHIP_PAGES = 20;

/** The identity and destination came from the already authenticated, committed connect or capability action. */
export interface OrderProvisionScope {
  db: SupabaseClient;
  businessId: string;
  ownerId: string;
  channelId: string;
  wabaId: string;
  phoneId: string;
  /** Credential handed to the existing post-connect work from its verified account. */
  token: string;
  expectedStoredToken?: string;
  deadline: number;
  signal?: AbortSignal;
}

interface Pin {
  stored: string;
  expiresAt: string | null;
}

export interface OrderProvisionResult {
  name: typeof NAME;
  status: string;
  action: 'created' | 'skipped' | 'needs_attention';
  readiness: 'approved_full' | 'approved_legacy' | 'pending' | 'needs_attention';
  reason?: 'scope_unavailable' | 'ownership_unavailable' | 'inventory_unavailable' | 'existing_incompatible' | 'create_unverified' | 'duplicate_unverified' | 'readback_unavailable';
}

function unavailable(reason: NonNullable<OrderProvisionResult['reason']>): OrderProvisionResult {
  return { name: NAME, status: 'UNKNOWN', action: 'needs_attention', readiness: 'needs_attention', reason };
}

function checkDeadline(scope: OrderProvisionScope, signal: AbortSignal): void {
  signal.throwIfAborted();
  if (Date.now() >= scope.deadline) throw new Error('Order provisioning deadline');
}

/** Pin the exact tenant, current binding, usable own credential, and known platform exclusions. */
async function readPin(scope: OrderProvisionScope, signal: AbortSignal): Promise<Pin | null> {
  checkDeadline(scope, signal);
  const { db, businessId, ownerId, channelId, wabaId, phoneId, token } = scope;
  const configuredWaba = process.env.META_CLOUD_WABA_ID;
  if (!businessId || !ownerId || !channelId || !META_ID.test(wabaId) || !META_ID.test(phoneId)
    || !token.trim() || !configuredWaba || !META_ID.test(configuredWaba) || configuredWaba === wabaId) return null;
  const [shop, channel, platform] = await Promise.all([
    db.from('businesses').select('id,owner_id,status,messaging_suspended,assigned_channel_id,whatsapp_channel_id').eq('id', businessId).maybeSingle(),
    db.from('whatsapp_channels').select('id,business_id,provider,channel_type,connection_method,connection_status,is_active,waba_id,phone_number_id,meta_access_token,meta_token_expires_at')
      .eq('id', channelId).eq('business_id', businessId).maybeSingle(),
    db.from('whatsapp_channels').select('id').eq('waba_id', wabaId)
      .or('channel_type.eq.shared,connection_method.eq.waaiio_hosted').limit(1),
  ]);
  checkDeadline(scope, signal);
  const b = shop.data, c = channel.data;
  if (shop.error || channel.error || platform.error || !Array.isArray(platform.data) || platform.data.length
    || !b || b.id !== businessId || b.owner_id !== ownerId || b.status !== 'active' || b.messaging_suspended !== false
    || (b.assigned_channel_id || b.whatsapp_channel_id) !== channelId
    || !c || c.id !== channelId || c.business_id !== businessId || c.provider !== 'meta_cloud'
    || c.channel_type !== 'dedicated' || c.connection_method !== 'embedded_signup' || c.connection_status !== 'active' || c.is_active !== true
    || c.waba_id !== wabaId || c.phone_number_id !== phoneId
    || !c.meta_access_token || (scope.expectedStoredToken !== undefined && c.meta_access_token !== scope.expectedStoredToken)
    || (c.meta_token_expires_at && !(Date.parse(c.meta_token_expires_at) > Date.now()))
    || channelAccessToken(c) !== token) return null;
  return { stored: c.meta_access_token, expiresAt: c.meta_token_expires_at };
}

function samePin(a: Pin, b: Pin | null): boolean {
  return !!b && a.stored === b.stored && a.expiresAt === b.expiresAt;
}

/** Complete read-only relationship inventory on the configured platform portfolio; never follow provider URLs. */
export async function clientOwnershipConfirmed(
  cloud: Pick<MetaCloudService, 'getClientWhatsAppBusinessAccounts'>,
  portfolioId: string,
  wabaId: string,
  signal: AbortSignal,
): Promise<boolean> {
  if (!META_ID.test(portfolioId) || !META_ID.test(wabaId)) return false;
  const found = new Map<string, string>();
  const cursors = new Set<string>();
  let after: string | undefined;
  try {
    for (let page = 0; page < MAX_OWNERSHIP_PAGES; page++) {
      signal.throwIfAborted();
      const result = await cloud.getClientWhatsAppBusinessAccounts(portfolioId, { after, signal }) as {
        data?: Array<{ id?: unknown; ownership_type?: unknown }>;
        paging?: { next?: unknown; cursors?: { after?: unknown } };
      };
      signal.throwIfAborted();
      if (!Array.isArray(result?.data)) return false;
      for (const item of result.data) {
        if (typeof item?.id !== 'string' || !META_ID.test(item.id) || typeof item.ownership_type !== 'string'
          || !/^[A-Z_]{1,32}$/.test(item.ownership_type) || found.has(item.id)) return false;
        found.set(item.id, item.ownership_type);
      }
      if (result.paging != null && (typeof result.paging !== 'object' || Array.isArray(result.paging))) return false;
      if (result.paging?.next != null && (typeof result.paging.next !== 'string' || !result.paging.next.trim())) return false;
      if (!result.paging?.next) return found.get(wabaId) === 'CLIENT_OWNED';
      const cursor = result.paging.cursors?.after;
      if (typeof cursor !== 'string' || !cursor.trim() || cursor.length > 4096 || !result.data.length || cursors.has(cursor)) return false;
      cursors.add(cursor);
      after = cursor;
    }
  } catch { /* A refused, incomplete or unavailable provider read never authorizes a create. */ }
  return false;
}

function observed(templates: MessageTemplate[], action: OrderProvisionResult['action']): OrderProvisionResult | null {
  const row = observeTemplateReadiness(templates).rows.find(item => item.name === NAME && item.language === LANG);
  if (!row) return null;
  const result: OrderProvisionResult = { name: NAME, status: row.providerStatus, action, readiness: 'needs_attention' };
  if (row.category === 'UTILITY' && row.contractMatch === 'matching_definition') {
    const full = row.matches.includes('capability_definition') && row.matches.includes('shared_approved_reference');
    const legacy = row.matches.includes('legacy_definition');
    if (row.providerStatus === 'APPROVED' && (full || legacy)) return { ...result, readiness: full ? 'approved_full' : 'approved_legacy' };
    if (row.providerStatus === 'PENDING' && (full || legacy)) return { ...result, readiness: 'pending' };
  }
  return { ...result, reason: 'existing_incompatible' };
}

/** No new submission is possible until the separately verified deployment configuration enables ownership proof. */
async function externalOwnership(scope: OrderProvisionScope, signal: AbortSignal): Promise<boolean> {
  const portfolio = process.env.META_PLATFORM_BUSINESS_ID;
  const platformToken = process.env.META_CLOUD_ACCESS_TOKEN;
  const version = process.env.META_GRAPH_API_VERSION || 'v22.0';
  if (!portfolio || !META_ID.test(portfolio) || !/^v[1-9]\d*\.\d+$/.test(version)
    || process.env.META_ORDER_STATUS_OWNERSHIP_CERTIFIED_FOR !== `${portfolio}:${version}`
    || !platformToken?.trim() || platformToken.trim() === scope.token) return false;
  const platform = new MetaCloudService({ accessToken: platformToken, phoneNumberId: '', wabaId: process.env.META_CLOUD_WABA_ID });
  return clientOwnershipConfirmed({ getClientWhatsAppBusinessAccounts: (id, params) => {
    checkDeadline(scope, signal);
    return platform.getClientWhatsAppBusinessAccounts(id, params);
  } }, portfolio, scope.wabaId, signal);
}

/** Only the current own account can create the exact approved canonical definition, once per invocation. */
export async function provisionOrderStatus(scope: OrderProvisionScope): Promise<OrderProvisionResult> {
  const remaining = scope.deadline - Date.now();
  if (!Number.isFinite(remaining) || remaining <= 0 || scope.signal?.aborted) return unavailable('scope_unavailable');
  const timeout = AbortSignal.timeout(Math.ceil(remaining));
  const signal = scope.signal ? AbortSignal.any([scope.signal, timeout]) : timeout;
  let pin: Pin | null;
  try { pin = await readPin(scope, signal); } catch { return unavailable('scope_unavailable'); }
  if (!pin) return unavailable('scope_unavailable');
  const cloud = new MetaCloudService({ accessToken: scope.token, phoneNumberId: scope.phoneId, wabaId: scope.wabaId });
  const checkPin = async () => samePin(pin!, await readPin(scope, signal));
  const inventory = () => readCompleteTemplateInventory({ getTemplates: async params => {
    if (!await checkPin()) throw new Error('Order provisioning scope changed');
    checkDeadline(scope, signal);
    return cloud.getTemplates(params);
  } }, signal);
  const checkOwnership = async () => await checkPin() && await externalOwnership(scope, signal) && await checkPin();

  try {
    if (!await checkPin()) return unavailable('scope_unavailable');
    const existing = observed(await inventory(), 'skipped');
    if (!await checkPin()) return unavailable('scope_unavailable');
    if (existing) return existing;
  } catch { return unavailable('inventory_unavailable'); }

  const definition = REQUIRED_TEMPLATES.ordering.find(template => template.name === NAME && template.language === LANG);
  if (!definition || definition.category !== 'UTILITY') return unavailable('inventory_unavailable');
  // The immutable shared-approved reference and canonical capability contract must agree before creation.
  const canonical = observed([{ ...definition, id: 'canonical', status: 'APPROVED' } as MessageTemplate], 'skipped');
  if (canonical?.readiness !== 'approved_full') return unavailable('inventory_unavailable');
  try { if (!await checkOwnership()) return unavailable('ownership_unavailable'); } catch { return unavailable('ownership_unavailable'); }

  let acknowledged = false;
  let duplicate = false;
  try {
    checkDeadline(scope, signal);
    const result = await cloud.createTemplate({ ...definition, components: definition.components as CreateTemplateInput['components'], allow_category_change: false }, { signal, safeErrors: true });
    acknowledged = typeof result?.id === 'string' && META_ID.test(result.id);
  } catch (err) {
    duplicate = err instanceof TemplateCreateError && err.code === 100 && err.subcode === 2388024;
    if (err instanceof TemplateCreateError && ([401, 403, 429].includes(err.httpStatus)
      || (err.httpStatus === 400 && err.code !== undefined && ([10, 190].includes(err.code) || (err.code >= 200 && err.code <= 299))))) {
      return unavailable('create_unverified');
    }
  }
  const action = acknowledged ? 'created' : 'needs_attention';
  const uncertainty = duplicate ? 'duplicate_unverified' : 'create_unverified';
  try {
    if (!await checkOwnership()) return { ...unavailable('readback_unavailable'), action };
    const current = observed(await inventory(), action);
    if (!await checkPin()) return { ...unavailable('readback_unavailable'), action };
    return current ?? { ...unavailable(uncertainty), action };
  } catch { return { ...unavailable('readback_unavailable'), action }; }
}
