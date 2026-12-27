/**
 * Starter quiet-shop pause (F19/F16, Owner-approved master r26 F19 + Q10, 2026-12-23).
 *
 * A Starter (free) shop that takes no payment and buys no messaging credit for the
 * country's dormancy window (a country setting, default off) has its WhatsApp BOT
 * paused: an inbound customer message gets ONE neutral reply pointing to the shop's
 * free web link, and no flow/menu/greeting is served. The online shop, share links
 * and the merchant dashboard are untouched — this gates the bot only.
 *
 * The pause is COMPUTED, not stored: migration 713's is_starter_dormant() resolves it
 * from the shop's tier, sign-up / downgrade anchor, payments and top-ups, against the
 * per-country setting. INERT until the Owner switches dormancy on per country, so this
 * gate resolves to "not paused" everywhere in production today.
 *
 * Storage for the once-per-window reply dedup: migration 713's starter_dormancy_notices,
 * written only through the SECURITY DEFINER recorder (record_dormancy_notice).
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { logger } from '@/lib/logger';
import { reportFailure } from '@/lib/observability/report-failure';
import { lookupKey } from '@/lib/customer-suspension';

/** The one neutral reply a customer gets at a paused shop. Owner-approved copy (r26 F19). */
export function quietShopPointer(botCode: string | null): string {
  const code = typeof botCode === 'string' && botCode.trim() ? botCode.trim() : null;
  return code
    ? `This shop isn't taking WhatsApp messages right now. You can still reach it at waaiio.com/m/${code}.`
    : "This shop isn't taking WhatsApp messages right now. Please try again later.";
}

interface NeutralReplySender {
  sendText(msg: { to: string; text: string; messageCategory?: 'service' }): Promise<unknown>;
  sendPlatformText?(msg: { to: string; text: string }): Promise<unknown>;
  readonly boundBusinessId?: string;
}

/**
 * Inbound gate. Returns true when the shop is paused: the caller must stop (serve no
 * flow, menu or greeting). The customer gets the neutral pointer at most once per
 * 24-hour window per (shop, customer), rate-limited in the database.
 *
 * Fails open: an unreadable pause status lets the message through (logged and
 * reported), so a database problem never pauses every shop's bot. The pointer itself
 * is best-effort — if the resolver says paused but the reply can't be sent, the shop
 * is still (correctly) not served.
 */
export async function gateQuietShop(
  db: SupabaseClient, businessId: string | null | undefined, from: string, sender: NeutralReplySender,
): Promise<boolean> {
  if (!businessId) return false;

  let paused: boolean;
  let anchor: string | null;
  try {
    const { data, error } = await db.rpc('is_starter_dormant', { p_business_id: businessId });
    if (error) throw new Error(error.message);
    const state = (data ?? {}) as { paused?: unknown; episode_anchor?: unknown };
    paused = state.paused === true;
    anchor = typeof state.episode_anchor === 'string' ? state.episode_anchor : null;
  } catch (err) {
    logger.error('[QUIET-SHOP] Pause status read failed; message allowed through');
    reportFailure(err, { area: 'bot', op: 'quiet_shop_check' });
    return false;
  }
  if (!paused) return false;

  // Claim this window's pointer: record_dormancy_notice is a CAS in the DB, so two
  // concurrent (or redispatched) messages send the pointer at most once per 24h.
  const subject = lookupKey(from);
  let claimed = false;
  if (subject && anchor) {
    try {
      const { data, error } = await db.rpc('record_dormancy_notice', {
        p_business_id: businessId, p_notice_kind: 'customer_pointer',
        p_subject_key: subject, p_episode_anchor: anchor, p_window: '24 hours',
      });
      claimed = !error && data === true;
    } catch { claimed = false; }
  }

  if (claimed) {
    let botCode: string | null = null;
    try {
      const { data } = await db.from('businesses').select('bot_code').eq('id', businessId).maybeSingle();
      botCode = (data?.bot_code as string | null) ?? null;
    } catch { botCode = null; }
    const msg = { to: from, text: quietShopPointer(botCode) };
    try {
      if (sender.boundBusinessId || !sender.sendPlatformText) await sender.sendText({ ...msg, messageCategory: 'service' });
      else await sender.sendPlatformText(msg);
    } catch (err) {
      logger.warn('[QUIET-SHOP] Pointer not sent:', err instanceof Error ? err.message : 'unknown');
    }
  }
  return true;
}
