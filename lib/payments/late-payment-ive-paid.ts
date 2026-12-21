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
import { formatCurrency } from '@/lib/constants';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { ivePaidText, lateDueDate, lw18, resolvedChatText, isResolvedLateState, type LateCustody, type LateReason } from './late-payment-words';

export type LateIvePaidAnswer = { text: string; confirmed?: { amount: number; referenceCode: string } } | { error: true } | null;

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
export async function lateIvePaidForOrder(supabase: SupabaseClient, orderId: string, expectedBusinessId?: string): Promise<LateIvePaidAnswer> {
  if (expectedBusinessId) {
    // A reclassified internal business_mismatch record can refer to this
    // order while retaining a different merchant. Do not hide it with a
    // tenant filter or render a different merchant's payment details.
    const foreign = await supabase.from('late_payments').select('id')
      .eq('order_id', orderId).neq('business_id', expectedBusinessId)
      .in('kind', ['late', 'payment_review']).in('state', ['open', 'refund_started'])
      .limit(1).maybeSingle();
    if (foreign.error || foreign.data !== null) return { error: true };
  }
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
  if (expectedBusinessId && (!Array.isArray(data) || data.some(row => row.business_id !== expectedBusinessId))) return { error: true };
  const rows = (data || []) as Row[];
  return rows[0] ? answerFor(supabase, rows[0]) : null;
}

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

/**
 * DVA review/return authority for a durably identified customer and order.
 * The service-only RPC owns linked-transfer state, W30 timestamp selection
 * and tenant authorization. Its lookup has no 24-hour cutoff and stays
 * available after the account-number feature is switched off.
 */
export async function checkDvaPaymentForOrder(
  supabase: SupabaseClient,
  scope: { orderId?: unknown; businessId?: string | null; customerId?: string | null },
): Promise<LateIvePaidAnswer> {
  const { orderId, businessId, customerId } = scope;
  // A valid order without a verified session identity may still be a durable
  // held order. Only an authoritative phone-only legacy order can bypass DVA.
  if (typeof orderId !== 'string' || !UUID.test(orderId)) return null;
  if (!businessId || !UUID.test(businessId)) return {error:true};
  const verifiedCustomerId = customerId && UUID.test(customerId) ? customerId : null;
  try {
    const result = await supabase.rpc('svc_dva_ive_paid', {
      p_order_id: orderId, p_business_id: businessId, p_customer_id: verifiedCustomerId,
    });
    if (result.error) {
      logger.withContext({ op: 'titan-dva.ive-paid', ...safeLogErrorContext(result.error) })
        .error('[TITAN-DVA] Review lookup failed');
      return { error: true };
    }
    const status = result.data?.status;
    if (status === 'none') return null;
    if (!verifiedCustomerId) return {error:true};
    if (status === 'finalized') {
      const amount=Number(result.data?.amount), referenceCode=result.data?.reference_code;
      if (!Number.isFinite(amount) || amount<=0 || typeof referenceCode!=='string' || !referenceCode.trim()) return {error:true};
      return {text:`✅ *Payment Confirmed!*\n\nYour order *${referenceCode}* for ${formatCurrency(amount,'NG')} is confirmed.\n\n💡 Type *my orders* to track, *receipt* for your receipt, or *Hi* to order again.`,confirmed:{amount,referenceCode}};
    }
    const reviewing = status === 'review' || status === 'returning';
    const settled = status === 'returned' || status === 'reversed';
    const createdAt = result.data?.created_at;
    if ((!reviewing && !settled) || typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt))) {
      logger.withContext({ op: 'titan-dva.ive-paid' }).error('[TITAN-DVA] Missing or invalid review authority');
      return { error: true };
    }

    const [biz, order] = await Promise.all([
      supabase.from('businesses').select('name').eq('id', businessId).maybeSingle(),
      supabase.from('orders').select('reference_code').eq('id', orderId)
        .eq('business_id', businessId).eq('user_id', verifiedCustomerId).maybeSingle(),
    ]);
    const name = biz.data?.name;
    const ref = order.data?.reference_code;
    if (biz.error || order.error || typeof name !== 'string' || !name.trim()
      || typeof ref !== 'string' || !ref.trim()) return { error: true };
    return { text: settled ? resolvedChatText(name) : lw18({ ref, biz: name, date: lateDueDate(createdAt) }) };
  } catch {
    logger.withContext({ op: 'titan-dva.ive-paid' }).error('[TITAN-DVA] Review lookup unavailable');
    return { error: true };
  }
}

/** Text for an answer: the LW5/LW18 text, or the retry text for a failed lookup. */
export function lateIvePaidMessage(answer: Exclude<LateIvePaidAnswer, null>): string {
  return 'text' in answer ? answer.text : LATE_IVE_PAID_RETRY;
}
