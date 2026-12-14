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

/** A bot session lives 24 hours; a session this recent means the chat is ongoing. */
const CONVERSATION_MS = 24 * 60 * 60 * 1000;

/**
 * Another bot session of this number with this shop, created BEFORE the new one and
 * active in the last 24 hours: a repeated "hi", a restart, or a re-greet after cancel,
 * menu or start over. Then this is not a conversation start. Created-before (the
 * database's insert time) makes two sessions racing each other agree: the earlier one
 * fires, the later one does not. null = could not read (callers fail closed).
 */
export async function hasOngoingConversation(
  supabase: SupabaseClient, businessId: string, phone: string, newSessionId: string,
  newSessionCreatedAt?: string | null, now = Date.now(),
): Promise<boolean | null> {
  const digits = phone.replace(/^\+/, '');
  let q = supabase.from('bot_sessions').select('id')
    .eq('business_id', businessId).in('whatsapp_number', [digits, `+${digits}`])
    .neq('id', newSessionId).gte('updated_at', new Date(now - CONVERSATION_MS).toISOString());
  if (newSessionCreatedAt) q = q.lt('created_at', newSessionCreatedAt);
  const { data, error } = await q.limit(1);
  if (error || !data) return null;
  return data.length > 0;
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
 * only if that is a conversation start (no other session with the shop in the
 * last 24 hours).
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
  /** The session this request just inserted, and its insert time. */
  newSessionId: string;
  newSessionCreatedAt?: string | null;
  sendMessage: (phone: string, text: string) => Promise<void>;
}): Promise<void> {
  const { supabase, businessId, businessName, customerPhone, newSessionId, newSessionCreatedAt, sendMessage } = params;
  try {
    const ongoing = await hasOngoingConversation(supabase, businessId, customerPhone, newSessionId, newSessionCreatedAt);
    if (ongoing !== false) {
      if (ongoing === null) logger.warn('[AUTOMATION] Visit automation skipped: session read failed', { businessId });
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
