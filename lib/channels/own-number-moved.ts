/**
 * Own number: what a shared number answers about a shop that now has its own number (r5 section 4).
 * Server only. The words are Owner-approved (r5 section 13, texts 1 and 3) and sent in English.
 */
import { createHmac } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { logger } from '@/lib/logger';
import { buildShortMerchantLink } from '@/lib/url';

export interface MovedShop {
  id: string;
  name: string;
  bot_code: string | null;
  wa_method: string | null;
  assigned_channel_id: string | null;
  whatsapp_channel_id: string | null;
}

export const movedShopText = (shop: Pick<MovedShop, 'id' | 'name' | 'bot_code'>) =>
  `*${shop.name}* now has its own WhatsApp number. Message them here: ${buildShortMerchantLink(shop.bot_code, shop.id)}`;

export const blockedShopText = (shop: Pick<MovedShop, 'name'>) =>
  `${shop.name}'s WhatsApp isn't working right now. Please try again later.`;

/**
 * The reply for this shop, or null when it has no own number (nothing changes for it). A shop on a
 * shared number costs no read. Throws when the number cannot be read.
 */
export async function movedShopReply(db: SupabaseClient, shop: MovedShop): Promise<string | null> {
  if (!shop.wa_method || shop.wa_method === 'shared') return null;
  // The same pointer the /m link follows, so the link in the reply opens the number checked here.
  const channelId = shop.assigned_channel_id || shop.whatsapp_channel_id;
  if (!channelId) return null;
  const [{ data: channel, error }, { data: health, error: healthError }] = await Promise.all([
    db.from('whatsapp_channels').select('channel_type, business_id, is_active, connection_status').eq('id', channelId).maybeSingle(),
    db.from('own_number_health').select('status').eq('channel_id', channelId).maybeSingle(),
  ]);
  if (error || healthError) throw new Error(`own number lookup failed: ${(error || healthError)!.message}`);
  if (channel?.channel_type !== 'dedicated' || channel.business_id !== shop.id) return null;
  const working = channel.is_active && channel.connection_status === 'active' && health?.status !== 'blocked';
  return working ? movedShopText(shop) : blockedShopText(shop);
}

const MOVED_WINDOW = '24 hours';

/** The counter key: a keyed hash, so no phone number is stored. Null without the key. */
function movedReplyKey(phone: string, shopId: string): string | null {
  const secret = process.env.TOKEN_ENCRYPTION_KEY;
  if (!secret) {
    logger.error('[OWN-NUMBER] moved-shop reply not sent: TOKEN_ENCRYPTION_KEY is missing');
    return null;
  }
  return `moved_reply:${createHmac('sha256', secret).update(`own_number:moved_reply:${phone.replace(/\D/g, '')}:${shopId}`).digest('hex')}`;
}

/** A taken slot, bound to the exact hit the database recorded (M600). */
export interface MovedReplySlot { key: string; hit: string }

/** As takeMovedShopReply, but the slot can be given back if the reply is not accepted (M600). Null: no slot. */
export async function takeMovedReplySlot(db: SupabaseClient, phone: string, shopId: string): Promise<MovedReplySlot | null> {
  const key = movedReplyKey(phone, shopId);
  if (!key) return null;
  const { data, error } = await db.rpc('own_number_take_hit', { p_key: key, p_limit: 1, p_window: MOVED_WINDOW });
  if (error) logger.error('[OWN-NUMBER] moved reply not sent: limit could not be read:', error.message);
  return !error && typeof data === 'string' ? { key, hit: data } : null;
}

/** The reply was not accepted: the customer may get it on their next message. Never throws. */
export async function giveBackMovedReply(db: SupabaseClient, slot: MovedReplySlot): Promise<void> {
  try {
    const { error } = await db.rpc('own_number_give_back', { p_key: slot.key, p_hit: slot.hit, p_window: MOVED_WINDOW });
    if (error) throw error;
  } catch {
    logger.error('[OWN-NUMBER] moved reply slot could not be given back');
  }
}

/** Once per customer and shop in any 24 hours. The key is a keyed hash: no phone number is stored. Refuses on error. */
export async function takeMovedShopReply(db: SupabaseClient, phone: string, shopId: string): Promise<boolean> {
  const key = movedReplyKey(phone, shopId);
  if (!key) return false;
  const { data, error } = await db.rpc('own_number_take', { p_key: key, p_limit: 1, p_window: MOVED_WINDOW });
  if (error) logger.error('[OWN-NUMBER] moved-shop reply not sent: limit could not be read:', error.message);
  else if (data !== true) logger.info('[OWN-NUMBER] moved-shop reply already sent in the last 24 hours', { businessId: shopId, phone: `...${phone.slice(-4)}` });
  return !error && data === true;
}
