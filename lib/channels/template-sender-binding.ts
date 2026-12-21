import type { SupabaseClient } from '@supabase/supabase-js';
import { ChannelResolver, type ResolvedChannel } from './channel-resolver';
import { channelAccessToken, isOwnNumber } from './channel-key';
import type { CountryCode } from '@/lib/constants';

const META_ID = /^[1-9][0-9]*$/;
const BUSINESS_FIELDS = 'id,name,country_code,status,assigned_channel_id,whatsapp_channel_id,wa_method';
const CHANNEL_FIELDS = 'id,country_code,phone_number,channel_type,business_id,is_active,connection_status,connection_method,provider,waba_id,phone_number_id,meta_access_token,meta_token_expires_at,shared_routing_priority';

export type Business = { id: string; name: string; country_code: string | null; status: string;
  assigned_channel_id: string | null; whatsapp_channel_id: string | null; wa_method: string | null;
  owner_id?: string; messaging_suspended?: boolean };
type Channel = ResolvedChannel['channel'];
export type Binding = { business: Business; channel: Channel; credential: string; resolved: ResolvedChannel };

function usableCredential(channel: Channel): string | null {
  if (!channel.waba_id || !channel.phone_number_id || !META_ID.test(channel.waba_id) || !META_ID.test(channel.phone_number_id)
    || (channel.meta_token_expires_at && !(Date.parse(channel.meta_token_expires_at) > Date.now()))) return null;
  if (channel.meta_access_token || isOwnNumber(channel)) return channelAccessToken(channel);
  const platformToken = process.env.META_CLOUD_ACCESS_TOKEN?.trim();
  if (!platformToken) return null;
  if (channel.channel_type === 'shared') return platformToken;
  return channel.connection_method === 'waaiio_hosted' && channel.waba_id === process.env.META_CLOUD_WABA_ID
    ? platformToken : null;
}

function sameChannel(a: Channel, b: Channel): boolean {
  return a.id === b.id && a.channel_type === b.channel_type && a.provider === b.provider
    && (a.channel_type === 'shared' || a.business_id === b.business_id)
    && a.is_active === b.is_active && a.connection_status === b.connection_status
    && a.connection_method === b.connection_method && a.waba_id === b.waba_id
    && a.phone_number_id === b.phone_number_id && a.meta_access_token === b.meta_access_token
    && a.meta_token_expires_at === b.meta_token_expires_at;
}

export function sameBinding(a: Binding, b: Binding): boolean {
  return a.business.id === b.business.id && a.business.status === b.business.status
    && a.business.assigned_channel_id === b.business.assigned_channel_id
    && a.business.whatsapp_channel_id === b.business.whatsapp_channel_id && a.business.wa_method === b.business.wa_method
    && a.business.name === b.business.name && a.business.country_code === b.business.country_code
    && a.business.owner_id === b.business.owner_id && a.business.messaging_suspended === b.business.messaging_suspended
    && a.credential === b.credential && sameChannel(a.channel, b.channel);
}

interface OwnerBoundInvoiceOptions { ownerId: string; allowUnassignedSharedFallback: true }

/** Resolve a new transport each time; never reuse a cached stale credential. */
export async function readBinding(db: SupabaseClient, businessId: string, options?: OwnerBoundInvoiceOptions): Promise<Binding | null> {
  const resolver = new ChannelResolver(db);
  const [businessResult, initialResolved] = await Promise.all([
    db.from('businesses').select(options ? `${BUSINESS_FIELDS},owner_id,messaging_suspended` : BUSINESS_FIELDS).eq('id', businessId).maybeSingle(),
    resolver.resolveByBusinessId(businessId, true),
  ]);
  const business = businessResult.data as Business | null;
  if (businessResult.error || !business || business.id !== businessId || business.status !== 'active') return null;
  if (options && (business.owner_id !== options.ownerId || business.messaging_suspended !== false)) return null;
  const assigned = business.assigned_channel_id || business.whatsapp_channel_id;
  let resolved = initialResolved;
  if (options && !assigned && (!resolved || resolved.channel.channel_type === 'shared')) {
    // The invoice's historical country fallback remains available only for a genuinely unassigned shop
    // with no owned channel; a missing/invalid dedicated key never becomes a shared send.
    if (business.wa_method && !['coexist', 'own_phone'].includes(business.wa_method)) return null;
    const owned = await db.from('whatsapp_channels').select('id').eq('business_id', businessId).eq('channel_type', 'dedicated').limit(1);
    if (owned.error || !Array.isArray(owned.data) || owned.data.length) return null;
    if (!resolved) resolved = await resolver.getSharedChannelForUnassignedBusiness(businessId, (business.country_code || 'NG') as CountryCode);
    if (resolved?.channel.channel_type !== 'shared') return null;
    resolved.sender.bindBusiness?.(businessId);
  }
  if (!resolved || resolved.retiredPass || (assigned && resolved.channel.id !== assigned)) return null;
  const { data, error } = await db.from('whatsapp_channels').select(CHANNEL_FIELDS)
    .eq('id', resolved.channel.id).maybeSingle();
  const channel = data as Channel | null;
  if (error || !channel || !sameChannel(channel, resolved.channel) || !channel.is_active
    || channel.connection_status !== 'active' || channel.provider !== 'meta_cloud'
    || (channel.channel_type === 'dedicated' ? channel.business_id !== businessId : channel.channel_type !== 'shared')) return null;
  const credential = usableCredential(channel);
  if (!credential || (resolved.sender.sendTemplate && !resolved.cloud)) return null;
  if (options && !resolved.cloud?.matchesCredentials({
    accessToken: credential, phoneNumberId: channel.phone_number_id!, wabaId: channel.waba_id!,
  })) return null;
  return { business, channel, credential, resolved };
}
