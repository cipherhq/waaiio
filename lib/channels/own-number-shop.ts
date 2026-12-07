/**
 * Does this shop send from its own WhatsApp number right now? Server only, for words and the conversation limit.
 *
 * Follows the shop's live row, never `wa_method` alone: the row it points to is active, belongs to it, is an
 * own number (`isOwnNumber`, S3) and holds its own key (the rule that decides who pays, M564). Anything else is
 * "no", so the words stay as they are for a shop on the shared number.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { MetaApiError } from '@/lib/channels/meta-api-error';
import { isOwnNumber } from '@/lib/channels/channel-key';

/** 'unknown' when a read failed: the caller decides what that means. */
type OwnNumberState = 'own' | 'not_own' | 'unknown';

async function ownNumberState(db: SupabaseClient, businessId: string): Promise<OwnNumberState> {
  try {
    const { data: shop, error } = await db.from('businesses')
      .select('assigned_channel_id, whatsapp_channel_id').eq('id', businessId).maybeSingle();
    if (error) return 'unknown';
    const channelId = shop?.assigned_channel_id || shop?.whatsapp_channel_id;
    if (!channelId) return 'not_own';
    const { data: row, error: rowError } = await db.from('whatsapp_channels')
      .select('phone_number_id, meta_access_token, channel_type, connection_method')
      .eq('id', channelId).eq('business_id', businessId).eq('is_active', true).maybeSingle();
    if (rowError) return 'unknown';
    return row && isOwnNumber(row) && !!row.phone_number_id && !!row.meta_access_token?.trim() ? 'own' : 'not_own';
  } catch {
    return 'unknown';
  }
}

/** Any failed read is "no". */
export async function usesOwnNumber(db: SupabaseClient, businessId: string): Promise<boolean> {
  return await ownNumberState(db, businessId) === 'own';
}

/** Meta: the customer is outside their 24-hour window on the number that sent. */
const META_WINDOW_CLOSED = 131047;

/** Why a staff send was refused, for the words staff see (Q7, interpretation I3). */
export type SendRefusal = 'not_messaged_yet' | 'window_closed';

/**
 * In this order: (1) Meta said the window is closed, the shop is on its own number and no message from this
 * customer to that number is recorded: 'not_messaged_yet'; (2) any other window-closed refusal, shared or own:
 * 'window_closed'; (3) anything else, or any failed read: null (the caller shows the generic text).
 */
export async function sendRefusalReason(
  db: SupabaseClient, businessId: string, channelId: string, customerPhone: string, error: unknown,
): Promise<SendRefusal | null> {
  if (!(error instanceof MetaApiError) || error.metaErrorCode !== META_WINDOW_CLOSED) return null;
  const state = await ownNumberState(db, businessId);
  if (state === 'unknown') return null;
  if (state === 'not_own') return 'window_closed';
  try {
    const { data, error: readError } = await db.from('whatsapp_inbound_receipts').select('message_id')
      .eq('channel_id', channelId).eq('sender_phone', customerPhone.replace(/\D/g, '')).limit(1);
    if (readError || !data) return null;
    return data.length === 0 ? 'not_messaged_yet' : 'window_closed';
  } catch {
    return null;
  }
}
