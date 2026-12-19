import type { SupabaseClient } from '@supabase/supabase-js';
import { hashGenuineCode, hashGenuinePhone } from './crypto';
import { hashPromoCode } from '@/lib/promotions/crypto';
import { isRoutablePromoCode, normalizePromoCode } from '@/lib/promotions/normalize';
import { canonicalSavedCardPhone } from '@/lib/payments/saved-card-compat';
import { isUuid } from './service';

export type VerifyCheckMode = 'explicit' | 'bare' | 'ask_code';
export type VerifyAgeAnswer = 'yes' | 'no';

/** These digests resume an age-confirmed check inside an encrypted session draft. */
export interface VerifyCheckDigests {
  mode: VerifyCheckMode;
  genuineHash: string;
  promoHash: string | null;
}

/** Recognize typed VERIFY even if the requested code is malformed. The caller
 * can issue a Verify-specific reply without exposing the input to other flows. */
export function parseTypedVerify(text: string): { kind: 'ask' } | { kind: 'code'; code: string } | { kind: 'invalid' } | null {
  const match = /^VERIFY(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!match) return null;
  if (!match[1]?.trim()) return { kind: 'ask' };
  const code = normalizeCheckCandidate(match[1]);
  return code ? { kind: 'code', code } : { kind: 'invalid' };
}

function normalizeCheckCandidate(raw: string): string | null {
  if (!raw || raw.length > 64 || !/^[A-Za-z0-9 ._\-]+$/.test(raw)) return null;
  const normalized = normalizePromoCode(raw);
  return /^[A-Z0-9]{1,64}$/.test(normalized) ? normalized : null;
}

/** Bare candidates use the existing promo routing grammar. An explicit or
 * ask-code attempt can be a well-bounded invalid item code; it still reaches
 * the existing authoritative not-found and attempt limits. */
export function prepareVerifyCheck(raw: string, mode: VerifyCheckMode): VerifyCheckDigests | null {
  const code = normalizeCheckCandidate(raw);
  if (!code || (mode === 'bare' && !isRoutablePromoCode(code))) return null;
  return {
    mode,
    genuineHash: hashGenuineCode(code),
    promoHash: mode === 'explicit' ? null : hashPromoCode(code),
  };
}

const RESULTS = [
  'first', 'repeat_first_checker', 'first_checker_after_flag', 'repeat_below', 'repeat_warning',
  'not_found', 'voided', 'age_question', 'age_no', 'busy', 'too_many', 'pass_through',
  'promo_hit', 'unavailable', 'rollout_off',
] as const;
export type VerifyResultKind = typeof RESULTS[number];
export interface VerifyCheckResult {
  result: VerifyResultKind;
  replay: boolean;
  check_event_id?: string;
  campaign_id?: string;
  silent_miss?: boolean;
  send?: boolean;
  retry_minutes?: number;
  next_hour?: string;
  product_line_id?: string;
  product_name?: string;
  batch_label?: string | null;
  made_on?: string | null;
  made_at?: string | null;
  best_before?: string | null;
  best_before_precision?: string | null;
  note?: string | null;
  first_checked_at?: string;
  distinct_checkers?: number;
  checkers_since_dismissal?: number;
}

export class VerifyCheckUnavailable extends Error {
  constructor() { super('Product check unavailable'); }
}

/** The caller must already have bound the tenant from the authoritative bot
 * channel/session. Use only the inbound delivery identity, never a client
 * supplied or locally regenerated id. The DB applies rollout and rate limits. */
export async function runVerifyCheck(service: SupabaseClient, input: {
  businessId: string;
  from: string;
  inboundMessageId: string;
  digests: VerifyCheckDigests;
  ageAnswer?: VerifyAgeAnswer;
}): Promise<VerifyCheckResult> {
  const phone = canonicalSavedCardPhone(input.from);
  const { mode, genuineHash, promoHash } = input.digests;
  if (!isUuid(input.businessId) || !phone || !input.inboundMessageId || input.inboundMessageId.length > 256 ||
      !/^[0-9a-f]{64}$/.test(genuineHash) || !['explicit', 'bare', 'ask_code'].includes(mode) ||
      (mode === 'explicit' ? promoHash !== null : !promoHash || !/^[0-9a-f]{64}$/.test(promoHash) || promoHash === genuineHash)) {
    throw new VerifyCheckUnavailable();
  }
  try {
    const { data, error } = await service.rpc('svc_genuine_check_v2_649', {
      p_business_id: input.businessId,
      p_genuine_hash: genuineHash,
      p_promo_hash: promoHash,
      p_phone_key: hashGenuinePhone(phone),
      // The existing Instant Win handler uses the inbound representation. Do
      // not canonicalize this separate legacy promo attempt key.
      p_promo_phone: mode === 'ask_code' ? input.from : null,
      p_inbound_message_id: input.inboundMessageId,
      p_mode: mode,
      p_age_answer: input.ageAnswer ?? null,
    });
    if (error || !data || !RESULTS.includes(data.result) || typeof data.replay !== 'boolean') throw new VerifyCheckUnavailable();
    return data as VerifyCheckResult;
  } catch {
    // Do not expose raw code, phone, provider error details or retry via the old
    // function. A failed acknowledgement is not evidence of a silent miss.
    throw new VerifyCheckUnavailable();
  }
}
