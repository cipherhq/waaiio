import type { SupabaseClient } from '@supabase/supabase-js';
import { logger } from '@/lib/logger';
import { getCustomerHistory } from '@/lib/bot/customer-intelligence';
import { fireAutomationEvent } from './fire-event';

export const VISIT_RULE_EVENTS = ['customer_first_visit', 'customer_return_visit'] as const;
export const VISIT_SEQUENCE_EVENT = 'after_signup';

/**
 * Columns to add to the bot's existing new-session business read, so knowing
 * whether the shop uses a visit trigger costs no extra database call.
 */
export const VISIT_AUTOMATION_EMBED = 'bot_rules(trigger_event, is_active), bot_sequences(trigger_event, is_active)';

type Embedded = Array<{ trigger_event?: string | null; is_active?: boolean | null }> | null | undefined;

/** Does the shop have an active First/Return Visit rule or After Signup sequence? */
export function shopUsesVisitAutomation(business: { bot_rules?: Embedded; bot_sequences?: Embedded } | null | undefined): boolean {
  if (!business) return false;
  const rules = Array.isArray(business.bot_rules) ? business.bot_rules : [];
  const seqs = Array.isArray(business.bot_sequences) ? business.bot_sequences : [];
  return rules.some(r => r?.is_active && (VISIT_RULE_EVENTS as readonly string[]).includes(r.trigger_event || ''))
    || seqs.some(q => q?.is_active && q.trigger_event === VISIT_SEQUENCE_EVENT);
}

/**
 * Record that the bot just started a new session with this customer at this shop, and
 * say whether that is a conversation start (M625, svc_claim_bot_visit_start): true when
 * there was no earlier start or it was more than 24 hours ago; false for a repeated "hi",
 * a restart, or a re-greet after cancel, menu or start over. The record lives in
 * bot_visit_starts, not bot_sessions: the bot keeps one session row per number and shop
 * and deletes the old one before inserting the new one, so an older session is never
 * there to look at. The row lock makes two callers agree (only one gets true).
 * null = could not claim (callers fail closed: nothing fires).
 */
export async function claimConversationStart(
  supabase: SupabaseClient, businessId: string, phone: string,
): Promise<boolean | null> {
  const digits = phone.replace(/\D/g, '');
  const { data, error } = await supabase.rpc('svc_claim_bot_visit_start', {
    p_business_id: businessId, p_customer_phone: digits,
  });
  if (error || typeof data !== 'boolean') return null;
  return data;
}

/**
 * Has this number ever been enrolled (any status) in one of the shop's After Signup
 * sequences? Enrollments are kept (sessions are purged), so this is the durable
 * "first time ever" record. null = could not read (callers fail closed: no After Signup).
 */
export async function everEnrolledAfterSignup(
  supabase: SupabaseClient, businessId: string, phone: string,
): Promise<boolean | null> {
  const digits = phone.replace(/^\+/, '');
  const { data: seqs, error: seqErr } = await supabase.from('bot_sequences').select('id')
    .eq('business_id', businessId).eq('trigger_event', VISIT_SEQUENCE_EVENT);
  if (seqErr || !seqs) return null;
  if (seqs.length === 0) return false;
  const { data, error } = await supabase.from('bot_sequence_enrollments').select('id')
    .eq('business_id', businessId).in('sequence_id', seqs.map(r => r.id))
    .in('customer_phone', [digits, `+${digits}`]).limit(1);
  if (error || !data) return null;
  return data.length > 0;
}

/**
 * Rules "Customer First Visit" / "Customer Return Visit" and Sequences "After
 * Signup" (Owner decision 2026-12-14, Q1). The bot calls this when this request
 * created a new bot session with a shop that uses one of these triggers; it fires
 * only if that is a conversation start (claimConversationStart: no new session with
 * the shop in the 24 hours before).
 *   - isReturning false -> customer_first_visit + after_signup
 *   - isReturning true  -> customer_return_visit
 * "Returning" is getCustomerHistory's isReturning (the welcome-back greeting's
 * test), read in strict mode: if the history cannot be read nothing fires, so a
 * returning customer is never treated as a first visit. Never throws.
 */
export async function fireVisitAutomation(params: {
  supabase: SupabaseClient;
  businessId: string;
  businessName: string;
  customerPhone: string;
  sendMessage: (phone: string, text: string) => Promise<void>;
}): Promise<void> {
  const { supabase, businessId, businessName, customerPhone, sendMessage } = params;
  try {
    const start = await claimConversationStart(supabase, businessId, customerPhone);
    if (start !== true) {
      if (start === null) logger.warn('[AUTOMATION] Visit automation skipped: conversation-start claim failed', { businessId });
      return;
    }
    let returning: boolean;
    try {
      returning = (await getCustomerHistory(supabase, customerPhone, businessId, { strict: true })).isReturning;
    } catch (err) {
      logger.warn('[AUTOMATION] Visit automation skipped: history read failed', { businessId, err });
      return;
    }
    // After Signup: only the first time ever for this customer at this shop.
    let signup = false;
    if (!returning) {
      const enrolled = await everEnrolledAfterSignup(supabase, businessId, customerPhone);
      if (enrolled === null) logger.warn('[AUTOMATION] After Signup skipped: enrollment read failed', { businessId });
      signup = enrolled === false;
    }
    await fireAutomationEvent({
      supabase,
      businessId,
      ruleEvent: returning ? 'customer_return_visit' : 'customer_first_visit',
      sequenceEvent: signup ? VISIT_SEQUENCE_EVENT : undefined,
      context: { customer_phone: customerPhone, business_name: businessName },
      sendMessage,
    });
  } catch (err) {
    logger.error('[AUTOMATION] Visit automation error (non-critical):', err);
  }
}
