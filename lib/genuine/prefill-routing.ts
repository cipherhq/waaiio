import type { SupabaseClient } from '@supabase/supabase-js';
import { parseVerifyPrefill } from './links';

export type VerifyPrefillResolution =
  | { kind: 'not_prefill' }
  | { kind: 'switch_hint' | 'switch_hint_pin' }
  | { kind: 'unknown_business' | 'wrong_chat' | 'unavailable' }
  | { kind: 'bound'; businessId: string; code: string | null };

interface VerifyPrefillContext {
  channel: 'shared' | 'dedicated';
  /** Taken only from the already authenticated dedicated inbound channel. */
  fixedBusiness?: { id: string; botCode: string | null };
  protectedStep?: 'staff_chat' | 'card_pin';
  /** Provider text only. Transcriptions and button payloads must not rebind. */
  isTypedText: boolean;
}

/** Resolve the exact reserved prefill without touching session state, invoking
 * a provider, or reading item inventory. The normal BotService binding CAS and
 * merchant guard chain remains authoritative after this decision. */
export async function resolveVerifyPrefill(
  service: SupabaseClient,
  text: string,
  context: VerifyPrefillContext,
): Promise<VerifyPrefillResolution> {
  if (!context.isTypedText) return { kind: 'not_prefill' };
  const prefill = parseVerifyPrefill(text);
  if (!prefill) return { kind: 'not_prefill' };

  if (context.protectedStep === 'staff_chat') return { kind: 'switch_hint' };
  if (context.protectedStep === 'card_pin') return { kind: 'switch_hint_pin' };
  if (!prefill.botCode) return { kind: 'unknown_business' };

  if (context.channel === 'dedicated') {
    if (!context.fixedBusiness) return { kind: 'unavailable' };
    if (context.fixedBusiness.botCode?.toUpperCase() !== prefill.botCode) return { kind: 'wrong_chat' };
    return { kind: 'bound', businessId: context.fixedBusiness.id, code: prefill.code };
  }

  try {
    // Safe exact case-insensitive key, including inactive merchants so that
    // their established inactive/suspended guards can handle the reply.
    const { data, error } = await service.from('businesses')
      .select('id').ilike('bot_code', prefill.botCode).maybeSingle();
    if (error) return { kind: 'unavailable' };
    if (!data) return { kind: 'unknown_business' };
    return { kind: 'bound', businessId: data.id, code: prefill.code };
  } catch {
    // Ambiguous lookup or transport failure must not try fuzzy matching.
    return { kind: 'unavailable' };
  }
}
