/**
 * M598: the exact text an admin step-up is bound to for the reply top-up and per-shop price actions.
 * The database builds the same text (private.add_business_reply_topup, private.set_business_reply_rate,
 * private.remove_business_reply_rate); a mismatch refuses the action as step_up_invalid.
 */
import { stableStringify } from '@/lib/admin-step-up';

/**
 * Trims exactly what the database trims: btrim(reason, E' \t\n\r\f\013'), the ASCII spaces and controls.
 * String.prototype.trim() also strips Unicode spaces (such as U+00A0) that the database keeps, so a reason
 * ending in one would refuse the action as step_up_invalid.
 */
export function trimReason(reason: string): string {
  return reason.replace(/^[ \t\n\r\f\v]+|[ \t\n\r\f\v]+$/g, '');
}

/** Step-up text for an admin top-up of free replies (action 'reply_topup', target business id). */
export function replyTopupCanonical(p: { replies: number; reason: string }): string {
  return stableStringify({ reason: trimReason(p.reason), replies: p.replies });
}

/**
 * Step-up text for setting a shop's extra-reply price (action 'reply_rate_set', target business id).
 * Times are whole seconds in UTC, written YYYY-MM-DDTHH:MM:SSZ.
 */
export function replyRateCanonical(p: { currency: string; rateMinor: number; reason: string; startsAt: string; endsAt: string }): string {
  return stableStringify({
    currency: p.currency, ends_at: replyRateTimestamp(p.endsAt), rate_minor: p.rateMinor,
    reason: trimReason(p.reason), starts_at: replyRateTimestamp(p.startsAt),
  });
}

/** Step-up text for removing a shop's extra-reply price (action 'reply_rate_remove', target override id). */
export function replyRateRemoveCanonical(p: { reason: string }): string {
  return stableStringify({ reason: trimReason(p.reason) });
}

/** Whole seconds, UTC, no milliseconds: the form the database binds the step-up to. */
export function replyRateTimestamp(value: string | Date): string {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new Error('invalid timestamp');
  return new Date(Math.floor(d.getTime() / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}
