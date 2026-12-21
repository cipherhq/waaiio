import type { SupabaseClient } from '@supabase/supabase-js';

/** The database verifies the actual pinned sender and current canonical phone without exposing the account seed. */
export async function authorizeTitanDvaRecipient(
  db: SupabaseClient,
  paymentId: string,
  recipient: string | null | undefined,
  channelId: string | null | undefined,
  claimToken: string | null,
  followupId: string | null = null,
): Promise<boolean> {
  if (!recipient || !channelId || (!claimToken && !followupId)) return false;
  try {
    const { data, error } = await db.rpc('svc_dva_confirmation_recipient', {
      p_payment_id: paymentId,
      p_recipient: recipient,
      p_channel_id: channelId,
      p_claim_token: claimToken,
      p_followup_id: followupId,
    });
    return !error && data?.allowed === true;
  } catch {
    return false;
  }
}

/** A paid follow-up can be resumed independently of Stage 3; keep ordinary payments unchanged. */
export async function authorizeTitanDvaFollowup(
  db: SupabaseClient, paymentId: string | null, recipient: string, channelId: string, followupId: string,
): Promise<boolean> {
  if (!paymentId) return true;
  try {
    const { data, error } = await db.from('payments').select('payment_method,metadata').eq('id', paymentId).maybeSingle();
    if (error || !data) return false;
    if (data.payment_method !== 'dedicated_nuban') return true;
    const origin = data.metadata?._confirmation_origin;
    if (typeof origin === 'string' && origin && origin !== 'whatsapp') return true;
    return await authorizeTitanDvaRecipient(db, paymentId, recipient, channelId, null, followupId);
  } catch {
    return false;
  }
}
