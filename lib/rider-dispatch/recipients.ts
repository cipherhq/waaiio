/**
 * Rider dispatch slice C: who may get a WhatsApp message, and on which number.
 *
 * Read-only helpers. Every check fails closed: on a read error nothing is sent (the shop still sees each step
 * in its dashboard).
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { ChannelResolver } from '@/lib/channels/channel-resolver';
import { isPhoneBlockedByShop } from '@/lib/bot/card-pin-guard';
import { customerSuspensionStatus } from '@/lib/customer-suspension';
import { buildShortMerchantLink } from '@/lib/url';
import { sanitizeFilterValue } from '@/lib/utils/sanitize';

export const WINDOW_MS = 24 * 60 * 60_000;
/** S26: a window is treated as closed 2 minutes before Meta closes it. */
export const WINDOW_MARGIN_MS = 2 * 60_000;

/**
 * S26: the end of the customer's 24-hour window on this number, from Meta's own timestamp of their last
 * message (a late or repeated webhook can't move it). null = no message in the last 24 hours.
 */
export async function windowEnd(db: SupabaseClient, channelId: string, phone: string, now = Date.now()): Promise<Date | null | 'unknown'> {
  try {
    const { data, error } = await db.from('whatsapp_inbound_receipts').select('provider_timestamp')
      .eq('channel_id', channelId).eq('sender_phone', phone.replace(/\D/g, ''))
      .gte('provider_timestamp', new Date(now - WINDOW_MS).toISOString())
      .lte('provider_timestamp', new Date(now).toISOString())
      .order('provider_timestamp', { ascending: false }).limit(1).maybeSingle();
    if (error) return 'unknown';
    if (!data) return null;
    return new Date(new Date((data as { provider_timestamp: string }).provider_timestamp).getTime() + WINDOW_MS);
  } catch { return 'unknown'; }
}

/** Open iff now < last message + 24 h − 2 min (S26). Unknown counts as closed. */
export function windowOpen(end: Date | null | 'unknown', now = Date.now()): boolean {
  return end instanceof Date && now < end.getTime() - WINDOW_MARGIN_MS;
}

/**
 * F41 / F76 / S15: a customer who sent STOP (to this shop or to all), whom the shop blocked, or whom Waaiio
 * suspended gets no delivery update. Any read error counts as "no".
 */
export async function customerMayGetUpdates(db: SupabaseClient, businessId: string, phone: string): Promise<boolean> {
  const digits = phone.replace(/\D/g, '');
  if (!digits) return false;
  try {
    const { count, error } = await db.from('messaging_opt_outs')
      .select('id', { count: 'exact', head: true }).in('phone', [digits, `+${digits}`])
      .or(`business_id.eq.${sanitizeFilterValue(businessId)},business_id.is.null`)
      .eq('channel', 'whatsapp').is('resubscribed_at', null);
    if (error || count === null || count === undefined || count > 0) return false;
    const { data: shop, error: shopErr } = await db.from('businesses').select('id, metadata').eq('id', businessId).maybeSingle();
    if (shopErr || !shop) return false;
    if (await isPhoneBlockedByShop(db, digits, shop as { id: string; metadata?: unknown })) return false;
    return (await customerSuspensionStatus(db, digits)) === 'clear';
  } catch { return false; }
}

export interface RiderLink {
  staffId: string;
  businessId: string;
  shopName: string;
  botCode: string | null;
  riderStatus: string;
  isActive: boolean;
  /** The shop's messages go out on this inbound number (CH-001: resolveByBusinessId at this moment). */
  onThisChannel: boolean;
}

/**
 * Every rider link of this number (any status), with whether the shop's resolved number is the inbound one.
 * S19: rider rows only (is_rider = true).
 */
export async function riderLinks(db: SupabaseClient, phone: string, channelId: string): Promise<RiderLink[] | 'error'> {
  const { data, error } = await db.from('business_staff')
    .select('id, business_id, rider_status, is_active, businesses(name, bot_code)')
    .eq('is_rider', true).eq('rider_phone', phone).limit(50);
  if (error) return 'error';
  const resolver = new ChannelResolver(db);
  const rows = (data || []) as unknown as Array<{ id: string; business_id: string; rider_status: string; is_active: boolean;
    businesses: { name: string; bot_code: string | null } | Array<{ name: string; bot_code: string | null }> }>;
  return Promise.all(rows.map(async r => {
    const biz = Array.isArray(r.businesses) ? r.businesses[0] : r.businesses;
    let onThisChannel = false;
    try {
      const resolved = await resolver.resolveByBusinessId(r.business_id);
      onThisChannel = resolved?.channel?.id === channelId;
    } catch { onThisChannel = false; }
    return { staffId: r.id, businessId: r.business_id, shopName: biz?.name ?? 'the shop', botCode: biz?.bot_code ?? null,
      riderStatus: r.rider_status, isActive: r.is_active, onThisChannel };
  }));
}

/** The shop's public chat link (S-W8, S-W9d, S-W45c): always waaiio.com/m/<BOTCODE>, never wa.me. */
export function shopLink(botCode: string | null, businessId: string): string {
  return buildShortMerchantLink(botCode, businessId);
}
