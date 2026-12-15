import type { SupabaseClient } from '@supabase/supabase-js';
import { ChannelResolver } from '@/lib/channels/channel-resolver';
import { businessChatWindowState } from '@/lib/forms/form-send';

export type ProactiveSend = (to: string, text: string) => Promise<void>;

/**
 * Has this number sent STOP to this business (or to every business) and not
 * resubscribed? Same rows broadcasts and the updates opt-in check. 'error'
 * means the read failed: callers must not send.
 */
export async function ruleOptOutState(
  supabase: SupabaseClient, phone: string, businessId: string,
): Promise<'none' | 'opted_out' | 'error'> {
  const digits = phone.replace(/\D/g, '');
  if (!digits) return 'none';
  try {
    const { data, error } = await supabase.from('messaging_opt_outs')
      .select('business_id')
      .in('phone', [digits, `+${digits}`])
      .in('channel', ['whatsapp', 'all'])
      .is('resubscribed_at', null);
    if (error || !data) return 'error';
    return (data as Array<{ business_id: string | null }>)
      .some(r => r.business_id === null || r.business_id === businessId) ? 'opted_out' : 'none';
  } catch {
    return 'error';
  }
}

/**
 * Sender for rule messages that fire outside a live chat: dashboard status
 * changes and payment webhooks. Rule text is free-form, so it may only go out
 * as a reply inside the customer's 24-hour WhatsApp window with THIS business,
 * and never to a number that sent STOP. Both checks fail closed: an unreadable
 * state means no send. (The customer-suspension block is applied by the rules
 * engine itself.) Each refusal throws, so the rules engine logs it per rule.
 * The channel is resolved on the first send only, so an event with no matching
 * rule costs no channel lookup.
 */
export function proactiveRuleSender(supabase: SupabaseClient, businessId: string): ProactiveSend {
  let resolvedPromise: ReturnType<ChannelResolver['resolveByBusinessId']> | null = null;
  return async (to: string, text: string) => {
    resolvedPromise ||= new ChannelResolver(supabase).resolveByBusinessId(businessId);
    const resolved = await resolvedPromise;
    if (!resolved?.sender) throw new Error('no_channel');
    const optOut = await ruleOptOutState(supabase, to, businessId);
    if (optOut !== 'none') throw new Error(optOut === 'opted_out' ? 'customer_opted_out' : 'opt_out_check_failed');
    const window = await businessChatWindowState(supabase, businessId, resolved.channel, to);
    if (window !== 'open') throw new Error(window === 'closed' ? 'outside_service_window' : 'service_window_check_failed');
    await resolved.sender.sendText({ to, text });
  };
}
