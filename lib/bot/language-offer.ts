/**
 * Which reply languages a business offers its customers, and the notice a
 * customer sees when they ask for (or write in) one it does not offer.
 *
 * Owner decision 2026-11-29: the notice names the business and what it does
 * offer, and never mentions the business's plan.
 */
import { CERTIFIED_LANGUAGES, getLanguageName } from './languages';
import { detectLanguageDeterministic } from './language-detect';
import { fillFlowCopy } from './flows/flow-localization';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { LanguageEntitlement } from './language-policy';
import { logger } from '@/lib/logger';

/** Main-menu row that opens the language picker (handled in bot.service). */
export const CHANGE_LANGUAGE_POSTBACK = 'change_language';

/**
 * English first, then each certified language the business may reply in.
 * Same rule as the language picker's activation check (lang_pick_ handler):
 * a non-English language needs translation and the LLM allowed.
 */
export function offeredLanguages(entitlement: LanguageEntitlement): string[] {
  const others = entitlement.translationAllowed && entitlement.llmAllowed
    ? entitlement.allowedLanguages.filter(code => code !== 'en' && CERTIFIED_LANGUAGES.includes(code))
    : [];
  return ['en', ...others];
}

/** "English", "English and Pidgin", "English, Pidgin and Yoruba". */
function listNames(codes: string[]): string {
  const names = codes.map(code => getLanguageName(code));
  if (names.length <= 1) return names[0] || 'English';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** The notice for a language the business does not offer, in the customer's current reply language. */
export function notOfferedNotice(params: {
  copyLang: string;
  requested: string;
  businessName: string;
  offered: string[];
}): string {
  const { copyLang, requested, businessName, offered } = params;
  if (offered.length <= 1) {
    return fillFlowCopy(copyLang, 'lang.not_offered_english', { businessName });
  }
  return fillFlowCopy(copyLang, 'lang.not_offered', {
    langName: getLanguageName(requested),
    businessName,
    languages: listNames(offered),
  });
}

/**
 * Marker words that are also everyday English ("im outside", "I have a
 * comment", the name "Ina"). Ignored when deciding whether to send the
 * not-offered notice, so an English message never triggers it; the shared
 * detector itself is unchanged.
 */
const ENGLISH_LOOKALIKES = /\b(im|dem|sha|dis|dat|nor|una|ina|comment|salut|abi|sef|oga|bros|omo)\b/gi;

/** The language a message is clearly written in, or null (English or unsure). */
export function clearlyWrittenIn(text: string): string | null {
  return detectLanguageDeterministic(text.replace(ENGLISH_LOOKALIKES, ' '));
}

/**
 * Save the customer's reply language for one business (customer_profiles,
 * the row the first-visit picker writes), so the next visit opens in it.
 * Owner 2026-11-29: any switch sticks. Non-fatal: the switch for this chat
 * has already happened.
 */
export async function saveBusinessLanguage(
  supabase: SupabaseClient,
  businessId: string | null | undefined,
  from: string,
  language: string,
): Promise<void> {
  if (!businessId) return;
  try {
    const phone = from.startsWith('+') ? from : `+${from}`;
    const { error } = await supabase.from('customer_profiles').upsert({
      business_id: businessId,
      phone,
      preferred_language: language,
    }, { onConflict: 'business_id,phone' });
    if (error) logger.warn('[LANGUAGE] customer_profiles preferred_language upsert failed:', error.message);
  } catch (err) {
    logger.warn('[LANGUAGE] customer_profiles preferred_language upsert failed:', err);
  }
}
