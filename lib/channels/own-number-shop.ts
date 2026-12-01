/**
 * Does this shop send from its own WhatsApp number right now? Server only, for words.
 *
 * Follows the shop's live row, never `wa_method` alone: the row it points to is active, belongs to it, is a
 * dedicated Embedded Signup row and holds its own key (the rule that decides who pays, M564). Anything else,
 * and any failed read, is "no", so the words stay as they are for a shop on the shared number.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { MetaApiError } from '@/lib/channels/meta-api-error';

export async function usesOwnNumber(db: SupabaseClient, businessId: string): Promise<boolean> {
  try {
    const { data: shop, error } = await db.from('businesses')
      .select('assigned_channel_id, whatsapp_channel_id').eq('id', businessId).maybeSingle();
    const channelId = shop?.assigned_channel_id || shop?.whatsapp_channel_id;
    if (error || !channelId) return false;
    const { data: row, error: rowError } = await db.from('whatsapp_channels')
      .select('phone_number_id, meta_access_token')
      .eq('id', channelId).eq('business_id', businessId).eq('is_active', true)
      .eq('channel_type', 'dedicated').eq('connection_method', 'embedded_signup').maybeSingle();
    return !rowError && !!row?.phone_number_id && !!row.meta_access_token?.trim();
  } catch {
    return false;
  }
}

/** Meta: the customer is outside their 24-hour window on the number that sent. */
const META_WINDOW_CLOSED = 131047;

/**
 * Was this send refused because the customer has never written to the shop's own number? Only when Meta said
 * the window is closed AND no message from them to that number is recorded; a failed read is "no".
 */
export async function refusedBeforeFirstMessage(
  db: SupabaseClient, businessId: string, channelId: string, customerPhone: string, error: unknown,
): Promise<boolean> {
  if (!(error instanceof MetaApiError) || error.metaErrorCode !== META_WINDOW_CLOSED) return false;
  if (!await usesOwnNumber(db, businessId)) return false;
  const { data, error: readError } = await db.from('whatsapp_inbound_receipts').select('message_id')
    .eq('channel_id', channelId).eq('sender_phone', customerPhone.replace(/\D/g, '')).limit(1);
  return !readError && data.length === 0;
}
