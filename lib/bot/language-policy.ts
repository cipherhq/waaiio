/**
 * CAS-004 — Canonical language entitlement policy.
 * One shared decision for all language-dependent behavior:
 * intent LLM use, translation, language activation, language switching.
 *
 * Feature flags remain additional kill switches — NOT entitlement.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { logger } from '@/lib/logger';
import {
  CERTIFIED_LANGUAGES,
  SUPPORTED_LANGUAGES,
  type SupportedLanguage,
} from './languages';

export { CERTIFIED_LANGUAGES, SUPPORTED_LANGUAGES };
export type { SupportedLanguage };

/**
 * Production-certified languages — passed linguistic quality certification.
 * Architecture may support more codes, but only certified languages are
 * selectable in UI and activatable in production.
 * Expand one language at a time after controlled certification and human QA.
 * Current certification: English + Nigerian Pidgin (pcm).
 */

/** Maximum additional languages for Growth tier (beyond English) */
const GROWTH_MAX_ADDITIONAL = 2;

/** Tiers explicitly recognized as eligible for paid LLM fallback */
const RECOGNIZED_LLM_TIERS = ['growth', 'business'];

/**
 * ONE authority for LLM eligibility by subscription tier.
 * Unknown/null/undefined → not eligible (Free behavior).
 * Feature flags are additional kill switches, not entitlement.
 */
export function isTierLLMEligible(tier: string | null | undefined): boolean {
  return !!tier && RECOGNIZED_LLM_TIERS.includes(tier);
}

export interface LanguageEntitlement {
  /**
   * Languages the business is entitled to ACTIVELY RESPOND/translate in.
   * This is not an inbound-comprehension allowlist: supported customer
   * messages may still be understood without enabling translated replies.
   */
  allowedLanguages: string[];
  /** Whether paid LLM services are available */
  llmAllowed: boolean;
  /** Whether translation is available */
  translationAllowed: boolean;
}

/**
 * Determine effective allowed languages for a business.
 * Single canonical function — use everywhere.
 */
export function getEffectiveLanguages(
  subscriptionTier: string,
  configuredLanguages?: string[] | null,
  // Refund-request rejection notice only (Owner Q9 = B, 2026-12-08): Premium may
  // use all 8 languages. Starter and Growth are unchanged either way.
  opts?: { allowUncertified?: boolean },
): LanguageEntitlement {
  const tier = subscriptionTier || 'free';

  if (tier === 'free') {
    return {
      allowedLanguages: ['en'],
      llmAllowed: false,
      translationAllowed: false,
    };
  }

  if (tier === 'growth') {
    // Growth: English + up to 2 configured CERTIFIED languages
    const configured = (configuredLanguages || ['en']).filter(
      l => CERTIFIED_LANGUAGES.includes(l)
    );
    // Always include English
    const langs = new Set(['en', ...configured]);
    // Enforce max: en + 2 additional
    const allowed = ['en'];
    for (const l of langs) {
      if (l === 'en') continue;
      if (allowed.length >= 1 + GROWTH_MAX_ADDITIONAL) break;
      allowed.push(l);
    }
    return {
      allowedLanguages: allowed,
      llmAllowed: true,
      translationAllowed: true,
    };
  }

  // Only explicitly recognized Business tier gets all certified languages.
  // Unknown/malformed tiers fail closed to Free.
  if (tier === 'business') {
    return {
      allowedLanguages: opts?.allowUncertified ? [...SUPPORTED_LANGUAGES] : [...CERTIFIED_LANGUAGES],
      llmAllowed: true,
      translationAllowed: true,
    };
  }

  // Unknown tier → fail closed to Free
  return {
    allowedLanguages: ['en'],
    llmAllowed: false,
    translationAllowed: false,
  };
}

/**
 * Check if a specific language is allowed for this business.
 */
export function isLanguageEntitled(
  language: string,
  entitlement: LanguageEntitlement,
): boolean {
  return entitlement.allowedLanguages.includes(language);
}

/**
 * Load the business's configured languages from ai_conversation_config.
 * Returns null if no config exists (business uses defaults).
 */
export async function loadBusinessLanguages(
  supabase: SupabaseClient,
  businessId: string,
): Promise<string[] | null> {
  try {
    const { data } = await supabase
      .from('ai_conversation_config')
      .select('enabled_languages')
      .eq('business_id', businessId)
      .maybeSingle();
    return data?.enabled_languages || null;
  } catch (err) {
    logger.warn('[LANGUAGE-POLICY] Failed to load business languages:', err);
    return null;
  }
}

// Detection moved to ./language-detect (2026-11-29) so callers can use it
// without loading this module; re-exported here unchanged.
export { detectLanguageDeterministic } from './language-detect';
