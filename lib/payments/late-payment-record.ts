/**
 * Late payment part 2 (requirements r6.1, L2): the app's side of the M601 Stage 1
 * function and the M607 Stage 2 function.
 *
 * Both run as one locked database step (order, then payment). A deadlock or
 * serialization failure ends that step with nothing written; it is tried at most
 * three times with a short random wait, then the caller answers "retry later"
 * (S8, S10).
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { VerifiedPaymentResult } from './authority';
import type { LateCustodyDecision } from './late-payment-custody';
import type { ReconciliationResult } from './reconcile';

export type LatePaymentKind = 'late' | 'payment_review' | 'internal_review';

/** A payment that was recorded as a late payment, a payment to check, or an internal review. */
export interface LatePaymentInfo {
  kind: LatePaymentKind;
  recordId: string;
  reason?: string;
}

/** Where the payment was seen; stored on the record (M601 detected_via). */
export type LateDetectedVia = 'webhook' | 'return_page' | 'ive_paid' | 'reconciliation';

/** What Stage 1 and Stage 2 need to write a record. */
export interface LateRecordContext {
  custody: LateCustodyDecision;
  providerTransactionId: string | null;
  providerFee: number | null;
  detectedVia: LateDetectedVia;
}

/** S10: retryable reason when Stage 2 could not record a late payment; answered retryable to the provider. */
export const LATE_RECORDING_FAILED = 'late_payment_recording_failed';

export const LATE_RPC_ATTEMPTS = 3;
const RETRYABLE_CODES = new Set(['40P01', '40001']);

/** The order a payment belongs to: payments.order_id, else metadata.order_id (§6.1). */
export function linkedOrderId(payment: { order_id?: string | null; metadata?: Record<string, unknown> | null }): string | null {
  if (payment.order_id) return payment.order_id;
  const meta = payment.metadata?.order_id;
  return typeof meta === 'string' && meta ? meta : null;
}

/**
 * The provider's own fee for this payment, to the cent, only when the verified
 * result carries it (F15): Paystack's verified fee, or Stripe's fee from the
 * balance transaction (#1233). Never guessed; null when unknown.
 */
export function lateProviderFee(verified: VerifiedPaymentResult | undefined): number | null {
  if (!verified) return null;
  let fee: number | undefined;
  if (verified.provider === 'paystack') {
    fee = verified.verifiedGatewayFee?.supplied ? verified.verifiedGatewayFee.value : undefined;
  } else if (verified.provider === 'stripe') {
    fee = verified.gatewayFee;
  }
  if (typeof fee !== 'number' || !Number.isFinite(fee) || fee < 0) return null;
  return Math.round(fee * 100) / 100;
}

type RpcResult = { data: Record<string, unknown> | null; error: { code?: string; message?: string } | null };

/**
 * Call a late payment database step; retry only a deadlock or serialization
 * failure, with jitter. A thrown error is returned as an error, never rethrown.
 */
export async function callLateStep(
  supabase: SupabaseClient,
  fn: 'svc_record_order_payment_stage1' | 'svc_record_order_payment_stage2',
  args: Record<string, unknown>,
  wait?: (ms: number) => Promise<void>,
): Promise<RpcResult> {
  return rpcWithLockRetry(supabase, fn, args, wait);
}

/**
 * S8: a function that takes the order and payment locks in the opposite order to
 * the payment path (the 5-argument confirm_order_transfer_atomic) is retried the
 * same way: only on 40P01/40001, at most three times, with jitter; then its error is answered.
 */
export async function rpcWithLockRetry(
  supabase: SupabaseClient,
  fn: string,
  args: Record<string, unknown>,
  wait: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms)),
): Promise<RpcResult> {
  let last: RpcResult = { data: null, error: { message: 'not_called' } };
  for (let attempt = 1; attempt <= LATE_RPC_ATTEMPTS; attempt++) {
    try {
      const { data, error } = await supabase.rpc(fn, args);
      last = { data: (data ?? null) as Record<string, unknown> | null, error: error ?? null };
    } catch (thrown) {
      last = { data: null, error: { message: thrown instanceof Error ? thrown.message : 'rpc_threw' } };
    }
    if (!last.error) return last;
    if (!RETRYABLE_CODES.has(last.error.code || '') || attempt === LATE_RPC_ATTEMPTS) return last;
    await wait(25 * attempt + Math.floor(Math.random() * 50));
  }
  return last;
}

export function latePaymentInfo(data: Record<string, unknown>, kindFallback?: LatePaymentKind): LatePaymentInfo | null {
  const kind = (data.kind ?? kindFallback ?? data.outcome) as string;
  const recordId = data.record_id as string | undefined;
  if (!recordId || !['late', 'payment_review', 'internal_review'].includes(kind)) return null;
  return { kind: kind as LatePaymentKind, recordId, ...(typeof data.reason === 'string' ? { reason: data.reason } : {}) };
}

/**
 * Late payment part 2 (S10): provider routes call this after `reconcilePayment`. When the
 * result must not be acknowledged it throws, so the route's catch answers 5xx, marks its
 * event row failed and never writes a completed de-duplication row; the provider redelivers.
 */
export class ReconcileRetryableError extends Error {
  constructor(public readonly result: ReconciliationResult) {
    super(`reconcile retryable: ${result.lifecycle?.reason || result.providerOutcome}`);
    this.name = 'ReconcileRetryableError';
  }
}

export function throwUnlessAcknowledged(result: ReconciliationResult): ReconciliationResult {
  // reconcilePayment always answers a boolean; only an explicit "do not acknowledge" throws.
  if (result?.acknowledgeSuccess === false) throw new ReconcileRetryableError(result);
  return result;
}
