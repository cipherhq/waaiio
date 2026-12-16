import type { SupabaseClient } from '@supabase/supabase-js';
import { logger } from '@/lib/logger';
import { evaluateRules, type RuleContext } from './rules-engine';
import { triggerSequences } from './sequence-service';

/**
 * Fire one business event into the merchant's automation: the Rules trigger
 * (bot_rules.trigger_event) and the Sequences trigger (bot_sequences.trigger_event).
 *
 * The caller fires this once, after the event has really happened (the status
 * change or cancellation succeeded). It never throws: automation must not break
 * the action that caused it. Customer messages still go through the rules
 * engine's customer-suspension block and the sender's own gates.
 */
export async function fireAutomationEvent(params: {
  supabase: SupabaseClient;
  businessId: string;
  /** Rules trigger, e.g. 'booking_cancelled'. */
  ruleEvent?: string;
  /** Sequences trigger, e.g. 'after_cancellation'. */
  sequenceEvent?: string;
  context: RuleContext;
  sendMessage?: (phone: string, text: string) => Promise<void>;
}): Promise<void> {
  const { supabase, businessId, ruleEvent, sequenceEvent, context, sendMessage } = params;
  // Same phone form the bot passes (WhatsApp "from", no plus), so the
  // one-active-enrollment-per-sequence check sees one customer as one.
  const phone = typeof context.customer_phone === 'string' ? context.customer_phone.replace(/^\+/, '') : '';
  const ctx: RuleContext = { ...context, customer_phone: phone || undefined };

  if (sequenceEvent && phone) {
    try {
      await triggerSequences(supabase, businessId, sequenceEvent, phone, ctx);
    } catch (err) {
      logger.error('[AUTOMATION] Sequence trigger failed:', sequenceEvent, err);
    }
  }
  if (ruleEvent) {
    try {
      await evaluateRules(supabase, businessId, ruleEvent, ctx, sendMessage);
    } catch (err) {
      logger.error('[AUTOMATION] Rule trigger failed:', ruleEvent, err);
    }
  }
}
