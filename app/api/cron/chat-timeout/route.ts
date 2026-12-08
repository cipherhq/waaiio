import { NextResponse, type NextRequest } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { verifyCronAuth } from '@/lib/cron-auth';
import { ChannelResolver } from '@/lib/channels/channel-resolver';
import { resolveProactiveLocalization } from '@/lib/payments/proactive-localization';
import { getFlowCopy } from '@/lib/bot/flows/flow-localization';
import { logger } from '@/lib/logger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const IDLE_MS = 4 * 60 * 60 * 1000;
const BATCH = 200;

/**
 * Hourly: closes live chats with no activity for 4 hours, ends the customer's bot session and tells the
 * customer, in their language, with the words the Resolve button sends (Owner 2026-12-07).
 * Replaces the chat-timeout edge function (own number S5). The message goes only through the app's channel
 * resolver and sender: an own number with its own key, never Waaiio's key or a shared number; a shop with no
 * usable number gets no message (the chat is still closed). Each chat is claimed by a conditional update, so
 * a chat closed by someone else meanwhile is never messaged.
 */
export async function GET(request: NextRequest) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;

  const supabase = createServiceClient();
  const resolver = new ChannelResolver(supabase);
  const now = new Date();
  let closed = 0, sent = 0, notSent = 0;

  const { data: stale, error } = await supabase
    .from('chat_conversations')
    .select('id, business_id, customer_phone')
    .eq('status', 'open')
    .lt('last_message_at', new Date(now.getTime() - IDLE_MS).toISOString())
    .limit(BATCH);
  if (error) {
    logger.error('[CHAT-TIMEOUT] Stale chats could not be read', { code: error.code });
    return NextResponse.json({ ok: false }, { status: 500 });
  }

  for (const conv of stale || []) {
    try {
      // 1. Claim: only the run that closes the chat goes on.
      const { data: claimed, error: claimError } = await supabase
        .from('chat_conversations')
        .update({ status: 'resolved', resolved_at: now.toISOString() })
        .eq('id', conv.id)
        .eq('status', 'open')
        .select('id');
      if (claimError || !claimed?.length) continue;
      closed++;

      // 2. Language first: it is read from the customer's live session, which step 3 ends.
      const language = (await resolveProactiveLocalization(supabase, conv.customer_phone, conv.business_id)).language;

      // 3. End the bot session for this customer and shop.
      await supabase.from('bot_sessions').update({ is_active: false })
        .eq('business_id', conv.business_id)
        .eq('whatsapp_number', conv.customer_phone)
        .eq('is_active', true);

      // 4. Tell the customer, on the shop's number only.
      const resolved = await resolver.resolveByBusinessId(conv.business_id);
      if (!resolved?.sender) {
        notSent++;
        logger.warn('[CHAT-TIMEOUT] No usable number, chat closed without a message', { businessId: conv.business_id });
        continue;
      }
      const to = conv.customer_phone.startsWith('+') ? conv.customer_phone.slice(1) : conv.customer_phone;
      try {
        await resolved.sender.sendText({ to, text: getFlowCopy(language, 'handoff.session_closed'), messageCategory: 'utility', noRetry: true });
        sent++;
      } catch (sendErr) {
        notSent++;
        logger.warn('[CHAT-TIMEOUT] Closing message not sent', { businessId: conv.business_id, error: (sendErr as Error).message });
      }
    } catch (err) {
      logger.error('[CHAT-TIMEOUT] Failed to close a stale chat', { conversationId: conv.id, error: (err as Error).message });
    }
  }

  return NextResponse.json({ ok: true, closed, sent, notSent });
}
