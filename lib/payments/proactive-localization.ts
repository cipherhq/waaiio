/**
 * Proactive Localization Helper — Slice 5A (#524)
 *
 * Resolves the customer's response language and builds a TranslationContext
 * for proactive/webhook-triggered sends that occur outside the live bot session.
 *
 * Language precedence (Owner decision A, 2026-12-14 — the same order the live bot uses):
 *   1. sessionLanguage: _detected_language from an active, non-expired session
 *      matching the EXACT (whatsapp_number, business_id) pair ('en' after a switch to English)
 *   2. the customer's pick at this shop: customer_profiles.preferred_language
 *   3. Fallback: English (zero LLM calls)
 * The customer-wide profiles.preferred_response_language never selects the language here:
 * a pick at another shop must not change what this shop sends.
 *
 * Every candidate must pass:
 *   - current business subscription tier entitlement
 *   - configured languages
 *   - CERTIFIED_LANGUAGES
 *
 * Language never selects/disambiguates a business.
 *
 * Option (off by default; used only by the refund-request rejection notice,
 * Owner Q9 = B, 2026-12-08):
 *   - allowUncertified: a Premium shop may use all 8 languages (plan limits stay).
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { translateBotResponse, type TranslationContext, type TranslateOptions } from '@/lib/bot/translate';
import { getEffectiveLanguages, loadBusinessLanguages, CERTIFIED_LANGUAGES, SUPPORTED_LANGUAGES } from '@/lib/bot/language-policy';
import { resolveEffectiveResponseLanguage } from '@/lib/bot/language-preference';
import { sanitizeFilterValue } from '@/lib/utils/sanitize';
import { logger } from '@/lib/logger';

export interface ProactiveLocalizationOptions {
  allowUncertified?: boolean;
}

export interface ProactiveLocalization {
  /** Resolved response language code (e.g. 'en', 'fr', 'pcm') */
  language: string;
  /** Translation context with entitlement — reuse with translateBotResponse */
  translationContext: TranslationContext;
  /**
   * Convenience: translate a string with explicit protected values.
   * Falls back to original text on any failure (fail-closed).
   */
  translate: (text: string, protectedValues?: string[]) => Promise<string>;
}

/**
 * Resolve proactive response language + build TranslationContext for a customer.
 *
 * Safe for webhook/cron/proactive paths where no live bot session exists in memory.
 * All DB lookups are scoped to the exact (customerPhone, businessId) pair.
 */
export async function resolveProactiveLocalization(
  supabase: SupabaseClient,
  customerPhone: string,
  businessId: string,
  opts: ProactiveLocalizationOptions = {},
): Promise<ProactiveLocalization> {
  // 1. Load business tier + configured languages
  let tier = 'free';
  try {
    const { data: biz } = await supabase
      .from('businesses')
      .select('subscription_tier')
      .eq('id', businessId)
      .single();
    tier = biz?.subscription_tier || 'free';
  } catch { /* fail closed to free */ }

  const configuredLangs = await loadBusinessLanguages(supabase, businessId);
  const entitlement = getEffectiveLanguages(tier, configuredLangs, opts);
  const allowedSet = opts.allowUncertified ? SUPPORTED_LANGUAGES : CERTIFIED_LANGUAGES;
  const tCtx: TranslationContext = { entitlement, businessId, supabase };

  // 2. Look up session language from EXACT (phone, business_id) active non-expired session
  let sessionLanguage: string | null = null;
  try {
    const phoneP = customerPhone.startsWith('+') ? customerPhone : `+${customerPhone}`;
    const phoneN = customerPhone.startsWith('+') ? customerPhone.slice(1) : customerPhone;
    const now = new Date().toISOString();
    const { data: session } = await supabase
      .from('bot_sessions')
      .select('session_data')
      .or(`whatsapp_number.eq.${sanitizeFilterValue(phoneP)},whatsapp_number.eq.${sanitizeFilterValue(phoneN)}`)
      .eq('business_id', businessId)
      .eq('is_active', true)
      .gte('expires_at', now)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (session?.session_data) {
      sessionLanguage = (session.session_data as Record<string, unknown>)._detected_language as string || null;
    }
  } catch (err) {
    logger.warn('[PROACTIVE-L10N] Session language lookup failed (non-fatal):', err);
  }

  // 3. The language the customer picked at this shop (always read; Owner decision A, 2026-12-14)
  const rememberedLanguage = await readShopLanguage(supabase, customerPhone, businessId);

  // 4. Resolve effective language via existing precedence engine
  const resolved = resolveEffectiveResponseLanguage({
    explicitLanguage: null,
    sessionLanguage,
    rememberedLanguage,
    entitlement,
    certifiedLanguages: allowedSet,
  });

  const language = resolved.language;

  // 5. Build convenience translate function
  const translate = async (text: string, protectedValues?: string[]): Promise<string> => {
    if (!language || language === 'en') return text;
    const opts: TranslateOptions | undefined = protectedValues?.length
      ? { protectedValues }
      : undefined;
    return translateBotResponse(text, language, tCtx, opts);
  };

  return { language, translationContext: tCtx, translate };
}

/** customer_profiles.preferred_language for this shop, both phone forms; '+digits' wins as the bot reads it. A failed read is no pick. */
async function readShopLanguage(supabase: SupabaseClient, customerPhone: string, businessId: string): Promise<string | null> {
  const digits = customerPhone.replace(/^\+/, '');
  const phoneP = `+${digits}`;
  try {
    const { data, error } = await supabase
      .from('customer_profiles')
      .select('phone, preferred_language')
      .eq('business_id', businessId)
      .in('phone', [phoneP, digits])
      .limit(2);
    if (error) throw error;
    const rows = (data ?? []) as Array<{ phone: string; preferred_language: string | null }>;
    const pick = rows.find(r => r.phone === phoneP)?.preferred_language ?? rows.find(r => r.phone === digits)?.preferred_language;
    return pick || null;
  } catch (err) {
    logger.warn('[PROACTIVE-L10N] Shop language lookup failed (non-fatal):', err);
    return null;
  }
}
