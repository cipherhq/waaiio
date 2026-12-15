import type { SupabaseClient } from '@supabase/supabase-js';
import { ChannelResolver } from '@/lib/channels/channel-resolver';
import { businessChatWindowState } from '@/lib/forms/form-send';
import { ruleOptOutState } from './opt-out-state';

export { ruleOptOutState };

export type ProactiveSend = (to: string, text: string) => Promise<void>;

/** #1396: the category M598 bills as a service reply (598_fair_use_replies.sql). */
export const SERVICE_REPLY_CATEGORY = 'service';

/**
 * Sender for rule and sequence messages that fire outside a live chat: dashboard
 * status changes, payment webhooks and the sequence cron. Rule text is free-form,
 * so it may only go out as a reply inside the customer's 24-hour WhatsApp window
 * with THIS business, and never to a number that sent STOP. Both checks fail
 * closed: an unreadable state means no send. (The customer-suspension block is
 * applied by the rules engine itself.) Each refusal throws, so the rules engine
 * logs it per rule. The channel is resolved on the first send only, so an event
 * with no matching rule costs no channel lookup.
 *
 * #1396 (Owner, "Yes, free reply"): every send is a free service reply
 * (messageCategory 'service'), counted toward the shop's M598 reply allowance like
 * any other reply. Without a category the financial gate refuses the send
 * (missing_message_category). strictReads (the sequence cron) makes a channel read
 * error throw instead of resolving to no channel; both refuse the send.
 */
export function proactiveRuleSender(
  supabase: SupabaseClient, businessId: string, opts: { strictReads?: boolean } = {},
): ProactiveSend {
  let resolvedPromise: ReturnType<ChannelResolver['resolveByBusinessId']> | null = null;
  return async (to: string, text: string) => {
    resolvedPromise ||= new ChannelResolver(supabase).resolveByBusinessId(businessId, opts.strictReads === true);
    let resolved: Awaited<typeof resolvedPromise>;
    try {
      resolved = await resolvedPromise;
    } catch {
      throw new Error('no_channel');
    }
    if (!resolved?.sender) throw new Error('no_channel');
    const optOut = await ruleOptOutState(supabase, to, businessId);
    if (optOut !== 'none') throw new Error(optOut === 'opted_out' ? 'customer_opted_out' : 'opt_out_check_failed');
    const window = await businessChatWindowState(supabase, businessId, resolved.channel, to);
    if (window !== 'open') throw new Error(window === 'closed' ? 'outside_service_window' : 'service_window_check_failed');
    await resolved.sender.sendText({ to, text, messageCategory: SERVICE_REPLY_CATEGORY });
  };
}

