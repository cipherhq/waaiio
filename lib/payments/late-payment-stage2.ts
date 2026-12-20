/**
 * Late payment part 2, Stage 2 for online order payments (requirements r6.1, S15–S15c).
 *
 * Stock first. Only when apply_order_stock_once applied this payment (fresh or
 * already) may the fee and the later effects run. When it refused:
 * - the order was cancelled, or another payment won it: the M607 step records a
 *   late payment (S15a) if nothing of a sale exists, otherwise an internal review;
 * - order_not_found, payment_order_mismatch, payment_not_successful,
 *   committed_no_winner: an internal review (S15c), instead of endless retries;
 * - a balance payment on a live order (P7): today's result, no fee;
 * - a database error or any other answer: nothing written, retry later.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { reportFailure } from '@/lib/observability/report-failure';
import type { FinalizationResult } from './authority';
import { isTitanDvaPayment } from './titan-dva/payment-marker';
import { callLateStep, rpcWithLockRetry, latePaymentInfo, type LateRecordContext } from './late-payment-record';

const CLOSED_ORDER_REASONS = new Set(['order_cancelled', 'payment_conflict', 'payment_link_conflict']);
const REVIEW_REASONS = new Set(['order_not_found', 'payment_order_mismatch', 'payment_not_successful', 'committed_no_winner']);

export type StockFirstResult =
  | { applied: true; balance?: undefined; reason?: undefined; stop?: undefined }
  /** P7: a balance payment on a live order (the only not-applied answer that continues). */
  | { applied: false; balance: true; reason: string; stop?: undefined }
  | { stop: FinalizationResult; applied?: undefined; balance?: undefined; reason?: undefined };

export interface StockFirstPayment {
  id: string;
  amount: number;
  claim_token?: string;
  late_context?: LateRecordContext;
  metadata?: Record<string, unknown> | null;
}

function stop(errors: string[], extra: Partial<FinalizationResult> = {}): StockFirstResult {
  return { stop: { criticalSuccess: false, errors, ...extra } };
}

export async function applyOrderStockFirst(
  supabase: SupabaseClient,
  payment: StockFirstPayment,
  orderId: string,
): Promise<StockFirstResult> {
  let stockResult: { applied?: boolean; already_applied?: boolean; reason?: string } | null = null;
  try {
    const { data, error } = await supabase.rpc('apply_order_stock_once', { p_order_id: orderId, p_payment_id: payment.id });
    if (error) {
      logger.withContext({ op: 'process-success.stock', ...safeLogErrorContext(error) }).error('[PROCESS-SUCCESS] apply_order_stock_once RPC error');
      return stop(['order_stock_failed']);
    }
    stockResult = data;
  } catch (err) {
    logger.withContext({ op: 'process-success.stock', ...safeLogErrorContext(err) }).error('[PROCESS-SUCCESS] apply_order_stock_once threw');
    return stop(['order_stock_failed']);
  }

  if (stockResult?.applied) {
    if (stockResult.already_applied) logger.info('[PROCESS-SUCCESS] Order stock already applied for payment ' + payment.id);
    return { applied: true };
  }

  const reason = stockResult?.reason || 'unknown';
  logger.error('[PROCESS-SUCCESS] apply_order_stock_once returned applied=false:', reason);
  if (!CLOSED_ORDER_REASONS.has(reason) && !REVIEW_REASONS.has(reason)) {
    return stop([`order_stock_semantic_failure:${reason}`]);
  }

  if (reason === 'payment_conflict' || reason === 'payment_link_conflict') {
    // P7 / S2: a balance payment on an order that is not cancelled keeps today's result.
    // Read without the order lock and not repeated in record_order_payment_stage2: a cancel
    // landing in between is picked up on the next run (no fee and no record either way).
    const { data: order, error } = await supabase.from('orders')
      .select('status, balance_amount, balance_paid_at').eq('id', orderId).maybeSingle();
    if (error) return stop(['order_balance_read_failed']);
    const balance = Number(order?.balance_amount ?? 0);
    if (order && order.status !== 'cancelled' && balance > 0 && !order.balance_paid_at && payment.amount === balance) {
      return { applied: false, balance: true, reason };
    }
  }

  if (!payment.claim_token || !payment.late_context) {
    // No claim to decide with: write nothing, retry later.
    return stop([`order_stock_semantic_failure:${reason}`]);
  }

  const ctx = payment.late_context;
  const dva = isTitanDvaPayment(payment.metadata);
  const step = dva
    ? await rpcWithLockRetry(supabase, 'svc_dva_record_stage2_late', {
      p_payment_id: payment.id, p_claim_token: payment.claim_token, p_stock_reason: reason,
    })
    : await callLateStep(supabase, 'svc_record_order_payment_stage2', {
    p_payment_id: payment.id,
    p_claim_token: payment.claim_token,
    p_stock_reason: reason,
    p_custody: ctx.custody.custody,
    p_custody_evidence: ctx.custody.evidence,
    p_provider_transaction_id: ctx.providerTransactionId,
    p_provider_fee: ctx.providerFee,
  });
  if (step.error || !step.data) {
    if (dva) {
      await rpcWithLockRetry(supabase, 'svc_dva_review_stage2_failure', {
        p_payment_id: payment.id, p_claim_token: payment.claim_token,
      });
    }
    reportFailure(new Error('late payment stage 2 record failed'), {
      area: 'payment_success', op: 'late_payment_stage2', paymentId: payment.id, errorCode: step.error?.code,
    });
    return stop(['late_payment_stage2_failed']);
  }

  const outcome = step.data.outcome;
  const info = latePaymentInfo(step.data);
  if (info && (outcome === 'late' || outcome === 'internal_review' || outcome === 'already_recorded')) {
    return stop([`late_payment:${info.kind}`], { latePayment: info });
  }
  if (outcome === 'claim_not_held') return stop(['late_payment_claim_not_held']);
  return stop([`order_stock_semantic_failure:${reason}`]);
}
