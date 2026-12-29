import type { SupabaseClient } from '@supabase/supabase-js';
import { logger } from '@/lib/logger';
import type { AceLogSkill } from './settings';

/**
 * Shared monthly Ace allowance (#1641 S3/S3a, M714). One counter for drafts,
 * the setup chat and the photo reader (Owner Q2-A). Only successful tries
 * count (Owner Q6-B):
 *   admit   → counts the try and creates its log row in one transaction;
 *   finish  → marks the row ok (the try stays counted);
 *   release → marks a failed try and gives it back, once.
 * Call only with the service client, after authenticating and checking that
 * the caller owns the business.
 */
export type AceFailure = 'invalid' | 'unsafe' | 'provider_error' | 'timeout';

export type AceAdmission =
  | { status: 'admitted'; logId: string }
  | { status: 'limit' }
  | { status: 'unavailable' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function admitAceRequest(
  service: SupabaseClient,
  businessId: string,
  monthlyLimit: number,
  skill: AceLogSkill,
  model: string,
): Promise<AceAdmission> {
  try {
    const { data, error } = await service.rpc('admit_ace_request', {
      p_business_id: businessId,
      p_monthly_limit: monthlyLimit,
      p_skill: skill,
      p_model: model,
    });
    if (error) {
      logger.error('[ACE] admission error:', error.message);
      return { status: 'unavailable' };
    }
    // Only an explicit null means "at the limit"; anything else unexpected fails closed as unavailable.
    if (data === null) return { status: 'limit' };
    if (typeof data !== 'string' || !UUID.test(data)) return { status: 'unavailable' };
    return { status: 'admitted', logId: data };
  } catch (err) {
    logger.error('[ACE] admission error:', (err as Error).message);
    return { status: 'unavailable' };
  }
}

export interface AceTokens { input: number | null; output: number | null }

/** Marks a successful try. A failure here is logged and never blocks the draft (the row stays pending and counted). */
export async function finishAceRequest(service: SupabaseClient, logId: string, businessId: string, tokens: AceTokens): Promise<void> {
  try {
    const { error } = await service.rpc('finish_ace_request', {
      p_log_id: logId,
      p_business_id: businessId,
      p_input_tokens: tokens.input,
      p_output_tokens: tokens.output,
    });
    if (error) logger.error('[ACE] finish error:', error.message);
  } catch (err) {
    logger.error('[ACE] finish error:', (err as Error).message);
  }
}

/** Gives a failed try back. A second release, or a release after finish, changes nothing (M714). */
export async function releaseAceRequest(
  service: SupabaseClient,
  logId: string,
  businessId: string,
  outcome: AceFailure,
  tokens: AceTokens = { input: null, output: null },
): Promise<void> {
  try {
    const { error } = await service.rpc('release_ace_request', {
      p_log_id: logId,
      p_business_id: businessId,
      p_outcome: outcome,
      p_input_tokens: tokens.input,
      p_output_tokens: tokens.output,
    });
    if (error) logger.error('[ACE] release error:', error.message);
  } catch (err) {
    logger.error('[ACE] release error:', (err as Error).message);
  }
}

/** Maps a provider SDK error to the logged failure kind. */
export function providerFailure(err: unknown): AceFailure {
  const name = (err as { name?: string; constructor?: { name?: string } })?.constructor?.name ?? (err as { name?: string })?.name ?? '';
  return /Timeout/i.test(name) || (err as { name?: string })?.name === 'AbortError' ? 'timeout' : 'provider_error';
}

export const AT_LIMIT_MESSAGE = "You've used this month's Ace drafts. They come back on the 1st, or upgrade for more.";
export const UNAVAILABLE_MESSAGE = 'Ace is unavailable right now. Please try again in a moment.';
