import type { OrderProvisionScope } from '@/lib/channels/order-status-provision';
import { channelAccessToken } from '@/lib/channels/channel-key';
import { MetaCloudService, type MessageTemplate } from '@/lib/channels/meta-cloud';
import { observeTemplateReadiness, readCompleteTemplateInventory } from '@/lib/channels/template-inventory';

// These definitions remain available to existing senders and readiness inspection.
// Automatic submission is withheld until their copy, provider category and usage are reviewed.
const WITHHELD_NAMES = new Set([
  'rider_invite',
  'delivery_on_the_way',
  'promo_pickup_verification_v2',
  'promo_winner_status_v1',
  'promo_fulfillment_status_v1',
]);

const META_ID = /^[1-9]\d{0,31}$/;
const INVENTORY_TIMEOUT_MS = 8_000;

export function isWithheldTemplateName(name: string): boolean {
  return WITHHELD_NAMES.has(name);
}

export type TemplateInventoryScope =
  | { kind: 'platform_legacy'; deadline?: number; signal?: AbortSignal }
  | { kind: 'dedicated'; scope: OrderProvisionScope };

type Pin = {
  stored: string | null;
  expiresAt: string | null;
  connectionMethod: string | null;
};

function checkDeadline(signal: AbortSignal, deadline: number): void {
  signal.throwIfAborted();
  if (Date.now() >= deadline) throw new Error('Template inventory deadline');
}

async function currentDedicatedPin(scope: OrderProvisionScope, signal: AbortSignal, deadline: number): Promise<Pin | null> {
  checkDeadline(signal, deadline);
  const { db, businessId, ownerId, channelId, wabaId, phoneId, token } = scope;
  if (!businessId || !ownerId || !channelId || !META_ID.test(wabaId) || !META_ID.test(phoneId) || !token.trim()) return null;
  const [shop, channel] = await Promise.all([
    db.from('businesses').select('id,owner_id,status,messaging_suspended,assigned_channel_id,whatsapp_channel_id')
      .eq('id', businessId).abortSignal(signal).maybeSingle(),
    db.from('whatsapp_channels').select('id,business_id,provider,channel_type,connection_method,connection_status,is_active,waba_id,phone_number_id,meta_access_token,meta_token_expires_at')
      .eq('id', channelId).eq('business_id', businessId).abortSignal(signal).maybeSingle(),
  ]);
  checkDeadline(signal, deadline);
  const b = shop.data, c = channel.data;
  if (shop.error || channel.error || !b || b.id !== businessId || b.owner_id !== ownerId
    || b.status !== 'active' || b.messaging_suspended !== false || (b.assigned_channel_id || b.whatsapp_channel_id) !== channelId
    || !c || c.id !== channelId || c.business_id !== businessId || c.provider !== 'meta_cloud'
    || c.channel_type !== 'dedicated' || c.connection_status !== 'active' || c.is_active !== true
    || c.waba_id !== wabaId || c.phone_number_id !== phoneId
    || (scope.expectedStoredToken !== undefined && scope.expectedStoredToken !== c.meta_access_token)
    || (c.meta_token_expires_at && !(Date.parse(c.meta_token_expires_at) > Date.now()))) return null;

  const platformWaba = process.env.META_CLOUD_WABA_ID;
  const platformToken = process.env.META_CLOUD_ACCESS_TOKEN;
  if (c.connection_method === 'waaiio_hosted') {
    if (wabaId !== platformWaba || token !== platformToken
      || (c.meta_access_token && channelAccessToken(c) !== token)) return null;
  } else {
    if (!platformWaba || !META_ID.test(platformWaba) || wabaId === platformWaba || token === platformToken
      || channelAccessToken(c) !== token) return null;
    // A stale dedicated row must never inspect a known platform account.
    const platform = await db.from('whatsapp_channels').select('id').eq('waba_id', wabaId)
      .abortSignal(signal).or('channel_type.eq.shared,connection_method.eq.waaiio_hosted').limit(1);
    checkDeadline(signal, deadline);
    if (platform.error || !Array.isArray(platform.data) || platform.data.length) return null;
  }
  return { stored: c.meta_access_token, expiresAt: c.meta_token_expires_at, connectionMethod: c.connection_method };
}

function samePin(before: Pin, after: Pin | null): boolean {
  return !!after && before.stored === after.stored && before.expiresAt === after.expiresAt
    && before.connectionMethod === after.connectionMethod;
}

/** Read only the exact authorized account, once, with a bounded shared inventory pager. */
export async function readWithheldTemplateInventory(
  wabaId: string,
  token: string,
  context?: TemplateInventoryScope,
): Promise<MessageTemplate[] | null> {
  if (!context || !META_ID.test(wabaId) || !token.trim()) return null;
  const scope = context.kind === 'dedicated' ? context.scope : null;
  if (scope && (scope.wabaId !== wabaId || scope.token !== token)) return null;
  const now = Date.now();
  const requestedDeadline = context.kind === 'dedicated' ? context.scope.deadline : context.deadline;
  const deadline = Math.min(now + INVENTORY_TIMEOUT_MS, requestedDeadline ?? now + INVENTORY_TIMEOUT_MS);
  const remaining = deadline - now;
  const requestSignal = context.kind === 'dedicated' ? context.scope.signal : context.signal;
  if (!Number.isFinite(remaining) || remaining <= 0 || requestSignal?.aborted) return null;
  const timeout = AbortSignal.timeout(Math.ceil(remaining));
  const signal = requestSignal ? AbortSignal.any([requestSignal, timeout]) : timeout;
  try {
    const initialPin = scope ? await currentDedicatedPin(scope, signal, deadline) : null;
    if (scope && !initialPin) return null;
    const checkPin = async () => {
      checkDeadline(signal, deadline);
      if (scope && initialPin) return samePin(initialPin, await currentDedicatedPin(scope, signal, deadline));
      return wabaId === process.env.META_CLOUD_WABA_ID && token === process.env.META_CLOUD_ACCESS_TOKEN;
    };
    if (!await checkPin()) return null;
    const cloud = new MetaCloudService({ accessToken: token, phoneNumberId: scope?.phoneId || '', wabaId });
    const inventory = await readCompleteTemplateInventory({
      getTemplates: async params => {
        if (!await checkPin()) throw new Error('Template inventory scope changed');
        checkDeadline(signal, deadline);
        const page = await cloud.getTemplates(params);
        checkDeadline(signal, deadline);
        return page;
      },
    }, signal);
    return await checkPin() ? inventory : null;
  } catch {
    // Do not expose raw provider responses or a credential in a readiness result.
    return null;
  }
}

export function withheldTemplateResult(
  definition: { name: string; language: string },
  inventory: readonly MessageTemplate[] | null,
) {
  const template = inventory?.find(t => t.name === definition.name && t.language === definition.language);
  if (!template) {
    return { name: definition.name, status: inventory ? 'MISSING' : 'UNKNOWN',
      action: 'needs_attention', readiness: 'needs_attention' };
  }

  const observed = observeTemplateReadiness([template]).rows[0];
  const matchingCallerDefinition = observed.matches.includes('legacy_definition') || observed.matches.includes('capability_definition');
  const waitingOrApproved = template.status === 'APPROVED' || template.status === 'PENDING';
  return {
    name: template.name,
    status: template.status,
    action: waitingOrApproved ? 'skipped' : 'needs_attention',
    readiness: matchingCallerDefinition && waitingOrApproved
      ? (template.status === 'APPROVED' ? 'approved_existing' : 'pending') : 'needs_attention',
    contractMatch: observed.contractMatch,
    matches: observed.matches,
  };
}
