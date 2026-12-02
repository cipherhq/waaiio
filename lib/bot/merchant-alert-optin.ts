import type { MessageSender } from '@/lib/channels/message-sender';
import { createServiceClient } from '@/lib/supabase/service';
import { hashInvitation, missingSchema, normalizeAddress } from '@/lib/merchant-notifications/enrollment';
import { formatAlertPrice, isMerchantNotificationsEnabled } from '@/lib/merchant-notifications/types';
import { parseAlertConfirmation } from '@/lib/whatsapp/prefill-messages';

/** Called only by the signature-verified Meta transport, never BotService recursion. */
export async function handleMerchantAlertOptIn(input: {
  db: ReturnType<typeof createServiceClient>;
  provenance: 'verified_meta_webhook';
  from: string; text: string; messageType: string;
  channel: {id:string; channel_type:string; is_active:boolean; provider:string};
  sendReply: (text:string) => Promise<unknown>;
}): Promise<boolean> {
  const {db,channel} = input;
  if (input.provenance !== 'verified_meta_webhook' || input.messageType !== 'text' || channel.channel_type !== 'shared' || !channel.is_active || channel.provider !== 'meta_cloud') return false;
  let address: string;
  try { address = normalizeAddress('whatsapp',`+${input.from.replace(/^\+/,'')}`); } catch { return false; }
  const text = input.text.trim();
  if (/^(STOP|UNSUBSCRIBE|OPT OUT|OPT-OUT)$/i.test(text)) {
    // Always preserve the existing customer STOP path, including during rollout-off.
    const result = await db.rpc('revoke_merchant_notification_whatsapp',{p_address:address,p_channel_id:channel.id})
      .then(value => value, () => ({error:{code:'unavailable'},data:null}));
    if (result.error && !missingSchema(result.error)) {
      // Do not hide a failed merchant opt-out behind a successful customer response.
      await input.sendReply('Business notification opt-out could not be saved. Please ask the business owner to remove this recipient in notification settings.').catch(() => undefined);
    }
    return false;
  }
  // New friendly "Hi Waaiio! … (Code: K7P2QX)" and the old "WAAIIO ALERTS <token>" links.
  const code = parseAlertConfirmation(text);
  if (!code) return false;
  if (!isMerchantNotificationsEnabled()) return true;
  const {data,error} = await db.rpc('consume_merchant_notification_invitation',{p_token_hash:hashInvitation(code),p_channel:'whatsapp',p_address:address,p_channel_id:channel.id});
  const verified = !error && data?.verified;
  const ownerWelcome = verified && data?.recipient_id ? await ownerWelcomeText(db, data.recipient_id as string) : null;
  await input.sendReply(ownerWelcome ?? (verified
    ? 'Business notifications are now enabled for this number. Reply STOP at any time to stop these alerts.'
    : 'This invitation is invalid, expired, or intended for another number. Ask the business owner for a new invitation.'));
  return true;
}

/**
 * #1193 F8b / W3 (Q3b = A): the owner's own number confirmed through the link gets the welcome as
 * the reply (the tap opened the 24-hour window, so no template is needed). Staff replies unchanged.
 */
async function ownerWelcomeText(db: ReturnType<typeof createServiceClient>, recipientId: string): Promise<string | null> {
  try {
    const { data: recipient } = await db.from('merchant_notification_recipients').select('business_id, is_owner').eq('id', recipientId).maybeSingle();
    if (!recipient?.is_owner) return null;
    const [{ data: business }, { data: price }] = await Promise.all([
      db.from('businesses').select('name').eq('id', recipient.business_id).maybeSingle(),
      db.rpc('svc_merchant_alert_price', { p_business_id: recipient.business_id }),
    ]);
    if (!business?.name || !price?.available) return null;
    return `Waaiio alerts are on for ${business.name}. We'll message this number about new orders, bookings and payments. Each alert costs ${formatAlertPrice(price.cost_minor, price.currency)} from your messaging balance. Reply STOP to stop these alerts.`;
  } catch { return null; }
}

/** Tenantless control reply; never clear a sender binding or fall back to business text. */
export function sendMerchantAlertControlReply(sender: Pick<MessageSender, 'sendPlatformText'>, to: string, text: string) {
  if (!sender.sendPlatformText) throw new Error('Platform control replies unavailable');
  return sender.sendPlatformText({to,text});
}
