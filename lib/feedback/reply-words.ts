/**
 * Feedback page: why a shop's reply to customer feedback was not sent (M621 `response_failure`).
 * Reuses the Chat inbox's wording, so a shop sees the same reason in both places.
 */
import { NOT_MESSAGED_YET, REPLY_LIMIT_TOP_UP, SEND_FAILED, WINDOW_CLOSED } from '@/lib/own-number-words';
import { RECIPIENT_POLICY } from '@/lib/merchants/recipient-permission';

/** Must equal the CHECK customer_feedback_response_failure_valid in migration 621. */
export const REPLY_FAILURES = [
  'not_permitted', 'no_channel', 'window_closed', 'not_messaged_yet', 'reply_limit', 'send_failed',
] as const;
export type ReplyFailure = typeof REPLY_FAILURES[number];

/**
 * A suspended customer (#1103) reads as 'not_permitted', the same as no consent or an opt-out,
 * so the shop is never told that a customer is suspended.
 */
export const REPLY_FAILURE_TEXT: Record<ReplyFailure, string> = {
  not_permitted: RECIPIENT_POLICY,
  no_channel: 'No messaging channel configured',
  window_closed: WINDOW_CLOSED,
  not_messaged_yet: NOT_MESSAGED_YET,
  reply_limit: REPLY_LIMIT_TOP_UP,
  send_failed: SEND_FAILED,
};

export function replyFailureText(failure: string | null | undefined): string {
  return (REPLY_FAILURES as readonly string[]).includes(failure || '')
    ? REPLY_FAILURE_TEXT[failure as ReplyFailure]
    : SEND_FAILED;
}

export const REPLY_ALREADY_SENT = 'This reply has already been sent.';
export const REPLY_IN_PROGRESS = 'This reply is being sent. Refresh the page in a moment.';
