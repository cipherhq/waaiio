/**
 * Send a shop's reply to customer feedback on WhatsApp, and record whether it went (M621).
 * Server only. Called by POST /api/feedback/reply after the ownership check.
 *
 * Same send rules as the Chat inbox (/api/chat/send): the customer must not be suspended (#1103, fails
 * closed), must not have opted out, and must have utility consent (hasRecipientPermission). The message
 * goes through the shop's resolved channel as a free-form service message. WhatsApp itself decides the
 * 24-hour window: outside it Meta refuses, and the reply is recorded as not sent with the Chat inbox's
 * reason. No template is used, because no approved template fits a reply to feedback.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { ResolvedChannel } from '@/lib/channels/channel-resolver';
import { sendRefusalReason } from '@/lib/channels/own-number-shop';
import { MetaApiError } from '@/lib/channels/meta-api-error';
import { hasRecipientPermission } from '@/lib/merchants/recipient-permission';
import { blocksReminder } from '@/lib/customer-suspension';
import { isReplyLimitRefusal } from '@/lib/messaging/reply-fair-use';
import { logger } from '@/lib/logger';
import type { ReplyFailure } from './reply-words';

/** WhatsApp's own text limit. */
export const MAX_REPLY_LENGTH = 4096;

/** A 'sending' claim older than this was left by a request that died; another request may take it. */
export const SENDING_STALE_MS = 10 * 60_000;

/** Meta: the customer is outside their 24-hour window on the number that sent. */
const META_WINDOW_CLOSED = 131047;

export type SendReplyResult =
  | { outcome: 'sent' }
  | { outcome: 'not_sent'; failure: ReplyFailure }
  | { outcome: 'not_found' }
  | { outcome: 'already_sent' }
  | { outcome: 'in_progress' };

export interface SendReplyInput {
  businessId: string;
  feedbackId: string;
  reply: string;
}

export async function sendFeedbackReply(
  db: SupabaseClient,
  resolveChannel: (businessId: string) => Promise<ResolvedChannel | null>,
  input: SendReplyInput,
  now: () => Date = () => new Date(),
): Promise<SendReplyResult> {
  const { businessId, feedbackId, reply } = input;

  // The row must belong to this business: the business id was checked against the signed-in owner.
  const { data: row, error: readError } = await db.from('customer_feedback')
    .select('id, customer_phone, response_status')
    .eq('id', feedbackId).eq('business_id', businessId).maybeSingle();
  if (readError) throw new Error(`customer_feedback read failed: ${readError.message}`);
  if (!row) return { outcome: 'not_found' };
  if (row.response_status === 'sent') return { outcome: 'already_sent' };

  // Claim the row, so two clicks or two tabs never send the same reply twice.
  const claimedAt = now();
  const staleBefore = new Date(claimedAt.getTime() - SENDING_STALE_MS).toISOString();
  const { data: claimed, error: claimError } = await db.from('customer_feedback')
    .update({
      business_response: reply,
      response_status: 'sending',
      response_failure: null,
      response_status_at: claimedAt.toISOString(),
    })
    .eq('id', feedbackId).eq('business_id', businessId)
    .or(`response_status.is.null,response_status.eq.not_sent,and(response_status.eq.sending,response_status_at.lt."${staleBefore}")`)
    .select('id');
  if (claimError) throw new Error(`customer_feedback claim failed: ${claimError.message}`);
  if (!claimed || claimed.length === 0) {
    const { data: latest } = await db.from('customer_feedback')
      .select('response_status').eq('id', feedbackId).eq('business_id', businessId).maybeSingle();
    return latest?.response_status === 'sent' ? { outcome: 'already_sent' } : { outcome: 'in_progress' };
  }

  const record = async (status: 'sent' | 'not_sent', failure: ReplyFailure | null) => {
    const at = now().toISOString();
    const update = status === 'sent'
      ? { response_status: 'sent', response_failure: null, response_status_at: at, responded_at: at }
      : { response_status: 'not_sent', response_failure: failure, response_status_at: at };
    for (let attempt = 0; attempt < 2; attempt++) {
      const { error } = await db.from('customer_feedback').update(update)
        .eq('id', feedbackId).eq('business_id', businessId).eq('response_status', 'sending');
      if (!error) return;
      logger.error(`[FEEDBACK-REPLY] Recording ${status} failed (attempt ${attempt + 1})`);
    }
  };
  const notSent = async (failure: ReplyFailure): Promise<SendReplyResult> => {
    await record('not_sent', failure);
    return { outcome: 'not_sent', failure };
  };

  const phone = String(row.customer_phone || '').replace(/\D/g, '');

  // #1103: a suspended customer is never messaged. Same answer as no consent, so no reason leaks.
  if (await blocksReminder(db, phone)) return notSent('not_permitted');
  // Opt-out and utility consent, exactly as the Chat inbox checks them.
  if (!await hasRecipientPermission(db, businessId, phone, 'utility')) return notSent('not_permitted');

  const resolved = await resolveChannel(businessId);
  if (!resolved?.sender) return notSent('no_channel');

  let delivery: { success?: boolean };
  try {
    delivery = await resolved.sender.sendText({
      to: phone, text: reply, messageCategory: 'service', billingPurpose: 'staff_chat',
    });
  } catch (error) {
    if (isReplyLimitRefusal(error)) return notSent('reply_limit');
    const reason = await sendRefusalReason(db, businessId, resolved.channel.id, phone, error);
    if (reason) return notSent(reason);
    if (error instanceof MetaApiError && error.metaErrorCode === META_WINDOW_CLOSED) return notSent('window_closed');
    logger.error('[FEEDBACK-REPLY] Send failed');
    return notSent('send_failed');
  }
  if (delivery?.success === false) return notSent('send_failed');

  await record('sent', null);
  return { outcome: 'sent' };
}
