/**
 * Own number left by its shop (r5 §6.1, slice S7, M596): what a customer who messages the old number gets during
 * its 30-day block. Server only. For the Meta webhook only, after its signature check, for a phone id that is no
 * active Waaiio channel. Never throws.
 *
 * - STOP and START are recorded for that shop, with the same words and rows as the bot, for the whole 30 days.
 * - While the number's receipt window is open (M593), they get today's STOP / START answer (W11), and any other
 *   message gets "{Shop} has moved: {link}" (W10) once per customer and shop in 24 hours, counted only when Meta
 *   accepts it (M600: a reply not sent gives the slot back). The link is
 *   waaiio.com/m/<BOTCODE> only: never the new number, never wa.me. Sent from the left number itself, as a service
 *   reply on the shop's Meta account (Meta may charge).
 * - A blocked customer, or one who opted out of this shop, gets no "has moved" reply. Nothing else happens:
 *   no bot, no session, no inbound receipt.
 */
import type { createServiceClient } from '@/lib/supabase/service';
import type { ChannelForBusinessOptions, ResolvedChannel } from '@/lib/channels/channel-resolver';
import { START_WORDS, STOP_WORDS } from '@/lib/bot/consent-words';
import { AmbiguousSendError, WamidPersistenceError } from '@/lib/channels/attempt-recording';
import { giveBackMovedReply, takeMovedReplySlot } from '@/lib/channels/own-number-moved';
import { customerSuspensionStatus } from '@/lib/customer-suspension';
import { buildShortMerchantLink } from '@/lib/url';
import { ensurePlus } from '@/lib/utils/phone';
import { logger } from '@/lib/logger';

type Db = ReturnType<typeof createServiceClient>;
interface Resolver {
  resolveByChannelIdForBusiness(channelId: string, businessId: string, options?: ChannelForBusinessOptions): Promise<ResolvedChannel | null>;
}
interface LeftNumber { channel_id: string; business_id: string; window: 'open' | 'closed' | 'none' }
export interface LeftInbound { id?: string; from?: string; type?: string; text?: { body?: string } }

/** W10, Owner-approved 2026-12-08. */
export const leftNumberMovedText = (shop: { id: string; name: string; bot_code: string | null }) =>
  `${shop.name} has moved: ${buildShortMerchantLink(shop.bot_code, shop.id)}`;
/** W11: today's texts (bot.service). */
const STOPPED = (name: string) => `You have been unsubscribed from *${name}*. You will no longer receive their messages. Send START to resubscribe.`;
const STOP_FAILED = 'Something went wrong recording your unsubscribe. Please try again.';
const STARTED = 'You have been resubscribed. You will receive messages from this business again.';
const ALREADY = 'You are already subscribed. No action needed.';
const START_FAILED = 'Something went wrong. Please try again.';

export async function handleLeftNumberMessages(
  db: Db, resolver: Resolver, phoneNumberId: string | undefined, messages: LeftInbound[],
): Promise<void> {
  const inbound = messages.filter(m => m.id && m.from && m.type && m.type !== 'reaction');
  if (!phoneNumberId || inbound.length === 0) return;
  let left: LeftNumber | null;
  try {
    const { data, error } = await db.rpc('own_number_retired_number', { p_phone_number_id: phoneNumberId });
    if (error) throw error;
    left = data as LeftNumber | null;
  } catch {
    logger.error('[OWN-NUMBER] left number could not be looked up');
    return;
  }
  if (!left?.business_id) return;

  const shop = await db.from('businesses').select('id, name, bot_code').eq('id', left.business_id).maybeSingle();
  let sender: ResolvedChannel['sender'] | null | undefined;
  /** True only when Meta accepted it. */
  const reply = async (to: string, text: string): Promise<boolean> => {
    if (left!.window !== 'open' || !shop.data) return false;
    // The left number itself, only while the database says its window is open (svc_own_number_pass).
    sender ??= (await resolver.resolveByChannelIdForBusiness(left!.channel_id, left!.business_id, { allowRetired: true }))?.sender ?? null;
    if (!sender) return false;
    const sent = await sender.sendText({ to, text, messageCategory: 'service' });
    return sent?.success === true;
  };

  for (const message of inbound) {
    const eventId = `meta-${message.id}`;
    const claim = await db.rpc('claim_webhook_event', { p_event_id: eventId, p_gateway: 'meta_cloud', p_event_type: message.type });
    if (claim.error || !claim.data?.claimed) continue; // Meta sent it again, or it is being handled
    const phone = ensurePlus(message.from!);
    try {
      const word = message.type === 'text' ? wordOf(message.text?.body) : null;
      // A blocked customer is still recorded, but answered nothing (#1103); unreadable counts as blocked.
      const blocked = async () => (await customerSuspensionStatus(db, message.from!)) !== 'clear';
      if (word === 'stop') {
        const recorded = await optOut(db, phone, left.business_id);
        if (!recorded) logger.error('[OWN-NUMBER] STOP on a left number could not be recorded');
        if (!await blocked()) await reply(message.from!, recorded ? STOPPED(shop.data?.name ?? 'this business') : STOP_FAILED);
      } else if (word === 'start') {
        const resubscribed = await optIn(db, phone, left.business_id);
        if (resubscribed === null) logger.error('[OWN-NUMBER] START on a left number could not be recorded');
        if (!await blocked()) await reply(message.from!, resubscribed === null ? START_FAILED : resubscribed ? STARTED : ALREADY);
      } else if (left.window === 'open' && shop.data && !await blocked() && !await optedOut(db, phone, left.business_id)) {
        // r5: the 24-hour slot counts only when Meta accepts the reply; otherwise it is given back (M600).
        // Kept when Meta may have accepted it: the answer was lost (AmbiguousSendError) or Meta accepted it and
        // only our record of that failed (WamidPersistenceError). As lib/admin-broadcast/whatsapp.ts treats them.
        const slot = await takeMovedReplySlot(db, message.from!, left.business_id);
        if (slot) {
          let accepted = false, maybeSent = false;
          try { accepted = await reply(message.from!, leftNumberMovedText(shop.data)); }
          catch (err) { maybeSent = err instanceof AmbiguousSendError || err instanceof WamidPersistenceError; throw err; }
          finally { if (!accepted && !maybeSent) await giveBackMovedReply(db, slot); }
        }
      }
    } catch {
      logger.error('[OWN-NUMBER] message to a left number could not be answered');
    } finally {
      await db.rpc('complete_webhook_event', { p_event_id: eventId, p_claim_token: claim.data.claim_token });
    }
  }
}

function wordOf(text: string | undefined): 'stop' | 'start' | null {
  const normalized = text?.toLowerCase().trim() || '';
  if (STOP_WORDS.includes(normalized)) return 'stop';
  if (START_WORDS.includes(normalized)) return 'start';
  return null;
}

/** As BotService._recordMerchantOptOut: true only when the opt-out row provably exists. */
async function optOut(db: Db, phone: string, businessId: string): Promise<boolean> {
  const { data, error } = await db.from('messaging_opt_outs')
    .insert({ phone, business_id: businessId, channel: 'whatsapp', opt_out_type: 'all', opted_out_at: new Date().toISOString() })
    .select('id');
  if (!error && data && data.length > 0) return true;
  if (error?.code !== '23505') return false;
  return optedOut(db, phone, businessId);
}

/** As BotService._handleStartRequest for a known shop: true when an opt-out was reopened, false when there was
 * none, null on error. */
async function optIn(db: Db, phone: string, businessId: string): Promise<boolean | null> {
  const { data, error } = await db.from('messaging_opt_outs').update({ resubscribed_at: new Date().toISOString() })
    .eq('phone', phone).eq('business_id', businessId).eq('channel', 'whatsapp').is('resubscribed_at', null).select('id');
  return error ? null : (data?.length ?? 0) > 0;
}

/** Unreadable counts as opted out, so nothing is sent. */
async function optedOut(db: Db, phone: string, businessId: string): Promise<boolean> {
  const { count, error } = await db.from('messaging_opt_outs').select('id', { count: 'exact', head: true })
    .eq('phone', phone).eq('business_id', businessId).eq('channel', 'whatsapp').is('resubscribed_at', null);
  return error ? true : (count ?? 0) > 0;
}
