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

/**
 * The one neutral reply a customer gets at a paused shop. Owner-approved copy (r26 F19);
 * the link points to the free WEB STOREFRONT (waaiio.com/s/<slug>), corrected per Owner
 * 2026-12-27: waaiio.com/m/<code> is the WhatsApp order deep-link and would loop a
 * paused-bot customer straight back to the paused bot. The storefront stays live and free.
 */
export function quietShopPointer(slug: string | null): string {
  const s = typeof slug === 'string' && slug.trim() ? slug.trim() : null;
  // No slug → no web page to point at: the approved sentence with the link clause removed,
  // never a dead waaiio.com/s/ URL and never invented copy (Reviewer A, 2026-12-27).
  return s
    ? `This shop isn't taking WhatsApp messages right now. You can still reach it at waaiio.com/s/${s}.`
    : "This shop isn't taking WhatsApp messages right now.";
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
  opts: { countryCode?: string | null; tier?: string | null } = {},
): Promise<boolean> {
  if (!businessId) return false;

  // Paying shops are never paused (is_starter_dormant requires the free tier), so the
  // common case skips all DB work using the tier already loaded on the serve path.
  if (opts.tier && opts.tier !== 'free') return false;

  // Cheap enablement gate. The commercial config is a process-wide cache table, so this
  // read is off the bot's per-step read budget; the per-shop is_starter_dormant check
  // below runs only where dormancy is actually switched on. While dormancy is off
  // everywhere (production default today) this adds no per-step counted call. Fails open.
  let featureLive: boolean;
  let enabledHere: boolean;
  try {
    const { data, error } = await db.from('platform_config_versions').select('config_snapshot')
      .lte('effective_from', new Date().toISOString()).order('effective_from', { ascending: false }).limit(1).maybeSingle();
    if (error) throw new Error(error.message);
    const snapshot = (data as { config_snapshot?: Record<string, unknown> } | null)?.config_snapshot ?? {};
    const dormancy = (snapshot.starter_dormancy ?? {}) as { enabled?: unknown; by_country?: Record<string, { enabled?: unknown } | undefined> };
    const byCountry = dormancy.by_country ?? {};
    featureLive = dormancy.enabled === true || Object.values(byCountry).some(c => c?.enabled === true);
    // Only read below when a country is known; the `false` default is never reached then.
    enabledHere = opts.countryCode ? ((byCountry[opts.countryCode]?.enabled ?? dormancy.enabled) === true) : false;
  } catch (err) {
    logger.error('[QUIET-SHOP] Dormancy config read failed; message allowed through');
    reportFailure(err, { area: 'bot', op: 'quiet_shop_config' });
    return false;
  }
  // Off everywhere → nothing to do. Live somewhere but this shop's country is known-off
  // → not paused. Country unknown → fall through to the authoritative per-shop resolver.
  if (!featureLive) return false;
  if (opts.countryCode && !enabledHere) return false;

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
    let slug: string | null = null;
    try {
      const { data } = await db.from('businesses').select('slug').eq('id', businessId).maybeSingle();
      slug = (data?.slug as string | null) ?? null;
    } catch { slug = null; }
    const msg = { to: from, text: quietShopPointer(slug) };
    try {
      if (sender.boundBusinessId || !sender.sendPlatformText) await sender.sendText({ ...msg, messageCategory: 'service' });
      else await sender.sendPlatformText(msg);
    } catch (err) {
      logger.warn('[QUIET-SHOP] Pointer not sent:', err instanceof Error ? err.message : 'unknown');
    }
  }
  return true;
}
