/**
 * Fair-use limit on WhatsApp replies (M598, requirements r4.2).
 *
 * The billing interface every sender uses: a reply's purpose (which ones are never counted)
 * and the per-turn facts the webhook supplies. No imports: the sender loads this module.
 */

/**
 * Why a message is sent. Stored on message_send_attempts.billing_purpose (CHECK-constrained) and
 * read by check_or_authorize_send. NULL (no purpose) is an ordinary counted reply.
 *   - never counted (exempt): payment_receipt, paid_check, refund, security, delivery_update, bill_sent
 *   - payment_step: exempt up to the daily cap per customer, then counted
 *   - staff_chat: counted like any reply; past the limit with no credit it may use the grace allowance
 */
export const BILLING_PURPOSES = [
  'payment_receipt', 'paid_check', 'payment_step', 'refund', 'security', 'staff_chat', 'delivery_update', 'bill_sent',
] as const;
export type BillingPurpose = typeof BILLING_PURPOSES[number];

export function isBillingPurpose(value: unknown): value is BillingPurpose {
  return typeof value === 'string' && (BILLING_PURPOSES as readonly string[]).includes(value);
}

/** The refusal reason check_or_authorize_send returns when a counted reply has no free reply, no credit and no grace. */
export const REPLY_LIMIT_NO_CREDIT = 'reply_limit_no_credit';

/** True for the sender's refusal of a reply over the limit with no credit (also when FlowExecutor wrapped it). */
export function isReplyLimitRefusal(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.startsWith(`Financial authorization denied: ${REPLY_LIMIT_NO_CREDIT}`);
}

/** What the webhook knows about the customer for one inbound message (R-C2a). */
export interface ReplyTurnFacts {
  /** At a payment step or with a payment under way (isPayingSession). */
  paying: boolean;
  /** A transaction is in progress (not menu browsing): may use the grace replies. */
  flowActive: boolean;
}

/** Set on the sender for one inbound message (installReplyTurn). */
export interface ReplyTurnHooks {
  /** Facts for a send to `recipientPhone` from `businessId`; null when the send is not to this turn's customer. */
  facts(businessId: string, recipientPhone: string): Promise<ReplyTurnFacts | null>;
  /** A reply to `recipientPhone` was refused with reply_limit_no_credit. */
  refused(businessId: string, recipientPhone: string): void;
}
