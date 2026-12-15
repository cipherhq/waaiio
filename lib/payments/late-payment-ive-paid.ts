/**
 * Late payment part 4 (L4), F18: the answer to "I've Paid" for a payment that is
 * held by a late or payment-review record. Used by every "I've Paid" lookup for
 * order payments (the ordering flow's await step, and the stale-button recovery by
 * payment reference and by order reference).
 *
 * - late → LW5 by reason and custody; payment review → LW18.
 * - a resolved late / payment-review case (refunded or closed by hand) → LW3d's words
 *   ("This payment has been settled…"): no refund promise, no "Tap I've Paid" loop.
 * - internal review or no record → null: the caller gives today's answer.
 * - a read error → { error: true }: the caller answers "try again", never
 *   "Get New Link", "Type *order*" or "Payment Confirmed".
 *
 * Reads only (service_role has SELECT on late_payments). English, like the L3
 * chat text for F19 (Q10b words; translations pending the coordinator's answer).
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { ivePaidText, lateDueDate, resolvedChatText, isResolvedLateState, type LateCustody, type LateReason } from './late-payment-words';

export type LateIvePaidAnswer = { text: string } | { error: true } | null;

/** The plain "try again" answer for a failed lookup (no new link, no new order). */
export const LATE_IVE_PAID_RETRY = 'Something went wrong. Please try again.';

type Row = { kind: string; state: string; reason: LateReason; custody: LateCustody; created_at: string; business_id: string; order_id: string | null };

async function answerFor(supabase: SupabaseClient, row: Row): Promise<LateIvePaidAnswer> {
  if (row.kind !== 'late' && row.kind !== 'payment_review') return null;
  const resolved = isResolvedLateState(row.state);
  if (!resolved && row.state !== 'open' && row.state !== 'refund_started') return null;
  const [biz, ord] = await Promise.all([
    supabase.from('businesses').select('name').eq('id', row.business_id).maybeSingle(),
    row.order_id
      ? supabase.from('orders').select('reference_code').eq('id', row.order_id).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
  ]);
  if (biz.error || ord.error) return { error: true };
  const name = ((biz.data as { name?: string } | null)?.name || '').trim() || 'the business';
  // LW5 promises a refund; once the case is settled, say so instead (LW3d).
  if (resolved) return { text: resolvedChatText(name) };
  const ref = (ord.data as { reference_code?: string } | null)?.reference_code || '';
  return {
    text: ivePaidText(row.kind, row.reason, row.custody, { ref, biz: name, date: lateDueDate(row.created_at) }),
  };
}

const FIELDS = 'kind, state, reason, custody, created_at, business_id, order_id';

/** The F18 answer for one payment, or null when no late / payment-review record holds it. */
export async function lateIvePaidForPayment(supabase: SupabaseClient, paymentId: string): Promise<LateIvePaidAnswer> {
  const { data, error } = await supabase.from('late_payments').select(FIELDS).eq('payment_id', paymentId).maybeSingle();
  if (error) {
    logger.withContext({ op: 'late-payment.ive-paid', ...safeLogErrorContext(error) }).error('[LATE-PAYMENT] I\'ve Paid lookup failed');
    return { error: true };
  }
  return data ? answerFor(supabase, data as Row) : null;
}

/**
 * The F18 answer for an order: its newest unresolved late / payment-review record.
 * Null when the order has none (internal review and resolved cases are ignored).
 */
export async function lateIvePaidForOrder(supabase: SupabaseClient, orderId: string): Promise<LateIvePaidAnswer> {
  const { data, error } = await supabase
    .from('late_payments')
    .select(FIELDS)
    .eq('order_id', orderId)
    .in('kind', ['late', 'payment_review'])
    .in('state', ['open', 'refund_started'])
    .order('created_at', { ascending: false })
    .limit(10);
  if (error) {
    logger.withContext({ op: 'late-payment.ive-paid-order', ...safeLogErrorContext(error) }).error('[LATE-PAYMENT] I\'ve Paid order lookup failed');
    return { error: true };
  }
  const rows = (data || []) as Row[];
  return rows[0] ? answerFor(supabase, rows[0]) : null;
}

/** Text for an answer: the LW5/LW18 text, or the retry text for a failed lookup. */
export function lateIvePaidMessage(answer: Exclude<LateIvePaidAnswer, null>): string {
  return 'text' in answer ? answer.text : LATE_IVE_PAID_RETRY;
}
