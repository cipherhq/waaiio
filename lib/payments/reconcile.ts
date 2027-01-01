/**
 * Shared payment reconciliation orchestrator.
 *
 * ALL payment completion entrypoints converge here:
 *   provider verification → Payment Authority → lifecycle result
 *
 * This layer is provider-neutral. Provider-specific authentication
 * (webhook signatures, event parsing) happens in the caller.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { managedAttempt, verifyManagedCard } from '@/lib/shop/web-bank-card';
import { isTitanDvaPayment } from './titan-dva/payment-marker';
import { verifyWithProvider, type ProviderVerificationOutcome } from './provider-adapters';
import { authorizeAndFinalize, type PaymentLifecycleResult, type FinalizationResult } from './authority';
import { processSuccessfulPayment } from './process-success';
import { sendProactiveConfirmation, type ConfirmationResult } from './send-confirmation';
import { persistPaystackCardAuthorization } from './paystack-card-authorization';
import { fetchHeldStripeFee } from './stripe-held-fee';
import { latePaymentInfo, LATE_RECORDING_FAILED, type LateDetectedVia, type LateRecordContext } from './late-payment-record';
// Kept importable from here as before; defined with the late payment helpers.
export { ReconcileRetryableError, throwUnlessAcknowledged } from './late-payment-record';

export type ReconciliationSource = 'webhook' | 'payment_success' | 'ive_paid' | 'saved_card' | 'cron';

export interface ReconciliationResult {
  /** Provider verification outcome */
  providerOutcome: 'verified' | 'not_paid' | 'retryable_error' | 'config_error' | 'skipped';
  /** Payment Authority lifecycle result (null if provider not verified) */
  lifecycle: PaymentLifecycleResult | null;
  /** Whether the caller should acknowledge success to the provider */
  acknowledgeSuccess: boolean;
  /** Provider-specific reason string when not verified (e.g., 'paystack_status: abandoned') */
  providerReason?: string;
}

/** Late payment part 2 (S1): where the confirmation came from, stored on the late record. */
const DETECTED_VIA: Record<ReconciliationSource, LateDetectedVia> = {
  webhook: 'webhook',
  payment_success: 'return_page',
  ive_paid: 'ive_paid',
  saved_card: 'reconciliation',
  cron: 'reconciliation',
};

/**
 * Late payment part 2 (S15d): a payment that already has a late, payment-review or
 * internal-review record is never reprocessed. Answers the lifecycle to return, or
 * null when there is no record. A read error is retryable (never processed blind).
 */
async function existingLateRecord(
  supabase: SupabaseClient,
  paymentId: string,
): Promise<{ lifecycle: PaymentLifecycleResult | null; error: boolean }> {
  const { data, error } = await supabase
    .from('late_payments')
    .select('id, kind, reason')
    .eq('payment_id', paymentId)
    .maybeSingle();
  if (error) return { lifecycle: null, error: true };
  if (!data) return { lifecycle: null, error: false };
  const info = latePaymentInfo({ outcome: 'already_recorded', record_id: data.id, kind: data.kind, reason: data.reason });
  if (!info) return { lifecycle: null, error: true };
  return {
    error: false,
    lifecycle: {
      status: 'late_payment', retryable: false, reason: `late_payment: ${info.kind}`, latePayment: info,
      stages: { providerPaid: info.kind === 'internal_review', businessFinalized: false, customerConfirmed: false },
    },
  };
}

/**
 * Reconcile a payment through provider verification and the canonical Payment Authority.
 *
 * @param supabase Service-role client
 * @param paymentId The Waaiio payment ID
 * @param source Which entrypoint triggered this reconciliation
 * @param providerOverride Optional pre-verified provider result (for webhook paths that already have provider data)
 */
export async function reconcilePayment(
  supabase: SupabaseClient,
  paymentId: string,
  source: ReconciliationSource,
  providerOverride?: ProviderVerificationOutcome,
): Promise<ReconciliationResult> {
  const logPrefix = `[RECONCILE ${source}]`;

  // 1. Load the canonical payment
  const { data: payment, error: paymentError } = await supabase
    .from('payments')
    .select('id, amount, currency, gateway, gateway_reference, status, business_id, booking_id, invoice_id, campaign_id, reservation_id, order_id, metadata, gateway_fee, payment_authority_version, finalization_completed_at, confirmation_terminal_reason, fee_policy_version, config_version_id, transaction_category, fee_basis')
    .eq('id', paymentId)
    .single();

  if (paymentError || !payment) {
    logger.withContext({ op: 'reconcile.payment-load', ...safeLogErrorContext(paymentError) })
      .error(`${logPrefix} Payment load failed for ${paymentId}`);
    return { providerOutcome: 'config_error', lifecycle: null, acknowledgeSuccess: false };
  }

  // Terminal predicate guard (v13): payments with a terminal reason cannot be reconciled
  if ((payment as Record<string, unknown>).confirmation_terminal_reason) {
    logger.info(`${logPrefix} Payment ${paymentId} already terminally resolved: ${(payment as Record<string, unknown>).confirmation_terminal_reason}`);
    return { providerOutcome: 'skipped', lifecycle: null, acknowledgeSuccess: true };
  }

  // Late payment part 2 (S15d): a recorded payment is never reprocessed.
  const recorded = await existingLateRecord(supabase, paymentId);
  if (recorded.error) {
    logger.error(`${logPrefix} Late record lookup failed for ${paymentId}`);
    return { providerOutcome: 'retryable_error', lifecycle: null, acknowledgeSuccess: false };
  }
  if (recorded.lifecycle) {
    logger.info(`${logPrefix} Payment ${paymentId} already recorded (${recorded.lifecycle.reason})`);
    return { providerOutcome: 'skipped', lifecycle: recorded.lifecycle, acknowledgeSuccess: true };
  }

  // The DVA receipt/claim worker owns these payments, including recovery.
  if (isTitanDvaPayment(payment.metadata)) {
    return { providerOutcome: 'skipped', lifecycle: null, acknowledgeSuccess: false, providerReason: 'dva_managed' };
  }

  // 2. Provider verification (or use override from webhook)
  let providerResult: ProviderVerificationOutcome;
  let attempt;
  try { attempt = (payment.order_id || payment.metadata?.order_id) ? await managedAttempt(supabase, payment.id) : null; }
  catch { return { providerOutcome: 'retryable_error', lifecycle: null, acknowledgeSuccess: false }; }
  if (attempt) {
    // Existing authenticated webhook metadata is not sufficient for managed provider authority.
    providerResult = await verifyManagedCard(supabase, attempt);
  } else if (providerOverride) {
    providerResult = providerOverride;
  } else {
    const meta = (payment.metadata || {}) as Record<string, unknown>;
    providerResult = await verifyWithProvider(supabase, {
      provider: payment.gateway,
      gatewayReference: payment.gateway_reference,
      expectedAmount: payment.amount,
      expectedCurrency: payment.currency,
      paymentMetadata: meta,
      businessId: payment.business_id,
      isNewAuthority: payment.payment_authority_version === 1,
    });
  }

  // 3. Map provider outcome
  if (providerResult.status !== 'verified') {
    const providerReason = 'reason' in providerResult ? providerResult.reason : undefined;
    logger.info(`${logPrefix} Provider outcome: ${providerResult.status} — ${providerReason || ''}`);
    return {
      providerOutcome: providerResult.status,
      lifecycle: null,
      acknowledgeSuccess: providerResult.status !== 'retryable_error',
      providerReason,
    };
  }

  // 4. Provider verified → canonical Payment Authority
  const verified = providerResult.result;

  // Persist reusable Paystack authorization before Payment Authority can run
  // Stage 3 confirmation and its Save Card offer. The RPC independently checks
  // this result against the canonical payment row and a platform or own-account origin.
  if (verified.provider === 'paystack' && verified.cardAuthorization) {
    await persistPaystackCardAuthorization(
      supabase,
      payment.id,
      verified.amount,
      verified.currency,
      verified.cardAuthorization,
    );
  }

  if (verified.provider === 'stripe' && !payment.finalization_completed_at) {
    verified.gatewayFee = await fetchHeldStripeFee(payment, verified.providerTransactionId);
  }

  const processPayment = async (
    sb: SupabaseClient,
    pay: { id: string; amount: number; business_id?: string | null; booking_id: string | null; invoice_id: string | null; campaign_id: string | null; reservation_id: string | null; order_id: string | null; metadata: Record<string, unknown> | null; gateway_fee: number; claim_token?: string; late_context?: LateRecordContext },
  ): Promise<FinalizationResult> => {
    return processSuccessfulPayment(sb, pay);
  };

  const sendConfirm = async (
    sb: SupabaseClient,
    pay: { id: string; amount: number; booking_id: string | null; invoice_id: string | null; campaign_id: string | null; reservation_id?: string | null; order_id?: string | null },
    opts?: { exactEntityFamily?: boolean },
  ): Promise<ConfirmationResult> => {
    return sendProactiveConfirmation(sb, pay, { logPrefix, exactEntityFamily: opts?.exactEntityFamily });
  };

  const lifecycle = await authorizeAndFinalize(supabase, verified, processPayment, sendConfirm, {
    detectedVia: DETECTED_VIA[source],
    ordinaryPaystackVerify: !attempt && !providerOverride && verified.provider === 'paystack'
      ? { paymentId: payment.id, businessId: payment.business_id }
      : undefined,
  });

  // Late payment part 2 (S10): a retryable failure before the payment is recorded as
  // paid (Stage 1 error, lock retries used up), or a Stage 2 recording failure, must be
  // redelivered by the provider. Other failures after providerPaid keep today's answer:
  // acknowledge, and the job finishes them.
  const unrecorded = lifecycle.status === 'retryable_failed'
    && (!lifecycle.stages.providerPaid || lifecycle.reason === LATE_RECORDING_FAILED);

  return {
    providerOutcome: 'verified',
    lifecycle,
    acknowledgeSuccess: !unrecorded,
  };
}
