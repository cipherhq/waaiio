/**
 * Own number left by its shop (r5 §6.1, slice S7, M596): a customer may still message the old number during its
 * 30-day block. STOP and START sent there are recorded for that shop, exactly as the bot records them (the same
 * words and the same rows), so a broadcast from the shop's new number respects them. Nothing else is done and
 * nothing is sent. Server only. For the Meta webhook only, after its signature check, for a phone id that is
 * no active Waaiio channel. Never throws.
 */
import type { createServiceClient } from '@/lib/supabase/service';
import { START_WORDS, STOP_WORDS } from '@/lib/bot/consent-words';
import { ensurePlus } from '@/lib/utils/phone';
import { logger } from '@/lib/logger';

type Db = ReturnType<typeof createServiceClient>;
interface LeftNumber { channel_id: string; business_id: string }
interface InboundText { from?: string; type?: string; text?: { body?: string } }

export async function recordLeftNumberConsent(db: Db, phoneNumberId: string | undefined, messages: InboundText[]): Promise<void> {
  const consent = messages.filter(m => m.from && m.type === 'text' && wordOf(m.text?.body));
  if (!phoneNumberId || consent.length === 0) return;
  try {
    const { data, error } = await db.rpc('own_number_retired_number', { p_phone_number_id: phoneNumberId });
    if (error) throw error;
    const left = data as LeftNumber | null;
    if (!left?.business_id) return;
    for (const message of consent) {
      const recorded = wordOf(message.text?.body) === 'stop'
        ? await optOut(db, ensurePlus(message.from!), left.business_id)
        : await optIn(db, ensurePlus(message.from!), left.business_id);
      if (!recorded) logger.error('[OWN-NUMBER] STOP or START on a left number could not be recorded');
    }
  } catch {
    // Meta sends the message again when the webhook does not finish; this path answers 200, so it is logged.
    logger.error('[OWN-NUMBER] left number could not be looked up');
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
  const { count } = await db.from('messaging_opt_outs').select('id', { count: 'exact', head: true })
    .eq('phone', phone).eq('business_id', businessId).eq('channel', 'whatsapp').is('resubscribed_at', null);
  return (count ?? 0) > 0;
}

/** As BotService._handleStartRequest for a known shop: resubscribes an open opt-out, if there is one. */
async function optIn(db: Db, phone: string, businessId: string): Promise<boolean> {
  const { error } = await db.from('messaging_opt_outs').update({ resubscribed_at: new Date().toISOString() })
    .eq('phone', phone).eq('business_id', businessId).eq('channel', 'whatsapp').is('resubscribed_at', null);
  return !error;
}
