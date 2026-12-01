/**
 * Waaiio Payment Authority — Core Lifecycle
 *
 * GATEWAYS AUTHENTICATE MONEY. WAAIIO AUTHORIZES BUSINESS STATE.
 *
 * Three-stage state machine:
 *   Stage 1 — Provider-paid:        payment.status = 'success'
 *   Stage 2 — Business-finalized:   payment.finalization_completed_at IS NOT NULL
 *   Stage 3 — Customer-confirmed:   ConfirmationResult.status = 'completed'
 *
 * Two entry points:
 *   authorizeAndFinalize — full Stage 1→2→3 for provider-paid online payments
 *   resumeSuccessfulPaymentFinalization — Stage 2→3 for already-successful direct payments (M394)
 *
 * Both use the SAME internal Stage 2→3 executor.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import * as Sentry from '@sentry/nextjs';
import { logger } from '@/lib/logger';
import { reportFailure } from '@/lib/observability/report-failure';
import { safeLogErrorContext } from '@/lib/errors';
import type { ConfirmationResult } from './send-confirmation';

// ────────────────────────────────────────────────────────────────────────────
// Types
// ────────────────────────────────────────────────────────────────────────────

export type PaymentProviderName = 'paystack' | 'stripe' | 'flutterwave' | 'square' | 'paypal';
const SUPPORTED_PROVIDERS = new Set<string>(['paystack', 'stripe', 'flutterwave', 'square', 'paypal']);

/** Allowlisted, reusable Paystack authorization metadata (never PAN/CVV). */
export interface PaystackCardAuthorization {
  authorization_code: string;
  customer_code: string | null;
  email: string;
  last4: string | null;
  brand: string | null;
  exp_month: number | null;
  exp_year: number | null;
  card_type: string | null;
  bank: string | null;
  reusable: true;
}

/** Explicit provider observation. Absence is different from supplied zero. */
export type VerifiedGatewayFee =
  | { version: 1; supplied: false }
  | { version: 1; supplied: true; value: number };

/** Provider-agnostic verification result. Amount/currency from PROVIDER truth. */
export interface VerifiedPaymentResult {
  provider: PaymentProviderName;
  waaiioReference: string;
  providerTransactionId?: string;
  amount: number;
  currency: string;
  paymentMethod?: string;
  cardLast4?: string;
  cardBrand?: string;
  gatewayFee?: number;
  verifiedGatewayFee?: VerifiedGatewayFee;
  verifiedAt: string;
  providerStatus?: string;
  cardAuthorization?: PaystackCardAuthorization;
}

/** Result from processSuccessfulPayment indicating critical effect outcome. */
export interface FinalizationResult {
  criticalSuccess: boolean;
  errors?: string[];
}

/** Lifecycle result exposing stage completion state. */
export interface PaymentLifecycleResult {
  status: 'completed' | 'already_completed' | 'processing' | 'retryable_failed' | 'rejected' | 'not_deliverable';
  retryable: boolean;
  reason?: string;
  stages: {
    providerPaid: boolean;
    businessFinalized: boolean;
    customerConfirmed: boolean;
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Input validation
// ────────────────────────────────────────────────────────────────────────────

function validateInput(v: VerifiedPaymentResult): PaymentLifecycleResult | null {
  if (!v.waaiioReference?.trim()) return reject('Missing waaiioReference', 'invalid_input');
  if (!v.provider || !SUPPORTED_PROVIDERS.has(v.provider)) return reject(`Unsupported provider: '${v.provider}'`, 'invalid_input');
  if (typeof v.amount !== 'number' || !Number.isFinite(v.amount)) return reject(`Non-finite amount: ${v.amount}`, 'invalid_input');
  if (!v.currency?.trim()) return reject('Missing currency', 'invalid_input');
  // Only a missing property is legacy. A present malformed envelope must not downgrade.
  if ('verifiedGatewayFee' in v) {
    const fee = v.verifiedGatewayFee;
    if (v.provider !== 'paystack' || !fee || typeof fee !== 'object' ||
        fee.version !== 1 || typeof fee.supplied !== 'boolean' ||
        (fee.supplied
          ? !('value' in fee) || !Number.isFinite(fee.value) || Math.round(fee.value * 100) / 100 !== fee.value || fee.value < 0 || fee.value > 2147483647
          : 'value' in fee)) {
      return reject('Invalid verified gateway fee observation', 'invalid_gateway_fee');
    }
  }
  return null;
}

function reject(reason: string, code?: string): PaymentLifecycleResult {
  return {
    status: 'rejected', retryable: false, reason: code ? `${code}: ${reason}` : reason,
    stages: { providerPaid: false, businessFinalized: false, customerConfirmed: false },
  };
}

function retryable(reason: string, stages: PaymentLifecycleResult['stages']): PaymentLifecycleResult {
  return { status: 'retryable_failed', retryable: true, reason, stages };
}

function processing(reason: string, stages: PaymentLifecycleResult['stages']): PaymentLifecycleResult {
  return { status: 'processing', retryable: true, reason, stages };
}

// ────────────────────────────────────────────────────────────────────────────
// Core Authority: authorizeAndFinalize
// ────────────────────────────────────────────────────────────────────────────

/**
 * The single canonical payment completion engine.
 *
 * @param supabase - Service-role client
 * @param verified - Provider-verified payment result (read-only from provider)
 * @param processPayment - The canonical business-effect function (processSuccessfulPayment wrapper)
 * @param sendConfirmation - The canonical customer confirmation function
 */
export async function authorizeAndFinalize(
  supabase: SupabaseClient,
  verified: VerifiedPaymentResult,
  processPayment: (supabase: SupabaseClient, payment: {
    id: string; amount: number;
    booking_id: string | null; invoice_id: string | null; campaign_id: string | null;
    reservation_id: string | null; order_id: string | null;
    metadata: Record<string, unknown> | null; gateway_fee: number;
    fee_policy_version?: number; config_version_id?: string;
    transaction_category?: string; fee_basis?: Record<string, unknown>;
  }) => Promise<FinalizationResult>,
  sendConfirmation: (supabase: SupabaseClient, payment: {
    id: string; amount: number;
    booking_id: string | null; invoice_id: string | null; campaign_id: string | null;
    reservation_id?: string | null; order_id?: string | null;
  }, opts?: { exactEntityFamily?: boolean }) => Promise<ConfirmationResult>,
): Promise<PaymentLifecycleResult> {
  const logPrefix = `[PAY-AUTHORITY ${verified.provider}]`;

  // ── Input validation ──
  const inputError = validateInput(verified);
  if (inputError) return inputError;

  // ── Stage 1: Load and authorize payment ──
  const { data: payment, error: paymentError } = await supabase
    .from('payments')
    .select('id, amount, currency, gateway, status, booking_id, invoice_id, campaign_id, reservation_id, order_id, metadata, gateway_fee, finalization_completed_at, payment_authority_version, fee_policy_version, config_version_id, transaction_category, fee_basis')
    .eq('gateway_reference', verified.waaiioReference)
    .maybeSingle();

  if (paymentError) {
    logger.withContext({ op: 'authority.payment-lookup', ...safeLogErrorContext(paymentError) })
      .error(`${logPrefix} Payment lookup failed`);
    return retryable('payment_lookup_error', { providerPaid: false, businessFinalized: false, customerConfirmed: false });
  }
  if (!payment) {
    return reject('Payment not found for reference: ' + verified.waaiioReference, 'payment_not_found');
  }

  // Legacy fence: reject pre-authority ALREADY-SUCCESSFUL payments (unknown finalization state)
  if (payment.payment_authority_version == null && payment.status === 'success') {
    logger.info(`${logPrefix} Legacy pre-authority payment ${payment.id} — skipping`);
    return reject('Legacy pre-authority payment — finalization state unknown', 'legacy_finalization_unverified');
  }

  // Cutover adoption: pre-authority pending payment being paid now → adopt as version 0
  if (payment.payment_authority_version == null && payment.status !== 'success') {
    const { error: adoptErr } = await supabase.from('payments')
      .update({ payment_authority_version: 0 })
      .eq('id', payment.id)
      .is('payment_authority_version', null);
    if (adoptErr) {
      logger.withContext({ op: 'authority.cutover-adopt', ...safeLogErrorContext(adoptErr) })
        .error(`${logPrefix} Version-0 adoption failed — cannot proceed without durable version`);
      return retryable('cutover_adoption_failed', { providerPaid: false, businessFinalized: false, customerConfirmed: false });
    }
    payment.payment_authority_version = 0;
  }

  // Provider truth validation
  if (payment.gateway !== verified.provider) {
    return reject(`Provider mismatch: expected ${payment.gateway}, got ${verified.provider}`, 'provider_mismatch');
  }
  if (payment.amount !== verified.amount) {
    return reject(`Amount mismatch: expected ${payment.amount}, got ${verified.amount}`, 'amount_mismatch');
  }
  if (payment.currency !== verified.currency) {
    return reject(`Currency mismatch: expected ${payment.currency}, got ${verified.currency}`, 'currency_mismatch');
  }

  // Mark provider-paid if not already.
  // Require status='pending' — stale-order cleanup voids payments to 'failed',
  // and this gate prevents a late webhook from resurrecting a voided payment.
  if (payment.status !== 'success') {
    const { data: paidRows, error: updateError } = await supabase
      .from('payments')
      .update({ status: 'success', paid_at: new Date().toISOString(), gateway_status: verified.providerStatus || 'success' })
      .eq('id', payment.id)
      .eq('status', 'pending')
      .select('id');
    if (updateError) {
      logger.withContext({ op: 'authority.mark-paid', ...safeLogErrorContext(updateError) })
        .error(`${logPrefix} Failed to mark payment as provider-paid`);
      return retryable('mark_paid_error', { providerPaid: false, businessFinalized: false, customerConfirmed: false });
    }
    if (!paidRows?.length) {
      // No rows transitioned — either another authority worker already marked it
      // 'success' (safe to continue), or stale-order cleanup voided it to 'failed'
      const { data: refreshed } = await supabase
        .from('payments')
        .select('status')
        .eq('id', payment.id)
        .single();
      if (refreshed?.status === 'success') {
        // Concurrent authority already paid — continue to Stage 2
        logger.info(`${logPrefix} Payment ${payment.id} already marked success by concurrent authority`);
      } else {
        // Payment was voided by stale-order cleanup — order is cancelled.
        // Provider may have collected money; this needs reconciliation.
        logger.error(`${logPrefix} Payment ${payment.id} status is '${refreshed?.status}' — voided by stale-order cleanup, requires reconciliation`);
        Sentry.captureException(
          new Error(`Payment voided by stale cleanup: ${payment.id}, status=${refreshed?.status}`),
          { tags: { component: 'payment-authority', operation: 'stale-voided' } },
        );
        return reject(`Payment voided by order cleanup — status: ${refreshed?.status}`, 'payment_voided_stale_cleanup');
      }
    }
  }
  const stagesPaid = { providerPaid: true, businessFinalized: false, customerConfirmed: false };

  // ── Stage 2→2.5→3: Delegate to common executor ──
  return executeStage2Through3(supabase, payment, processPayment, sendConfirmation, logPrefix, stagesPaid, verified);
}

// ────────────────────────────────────────────────────────────────────────────
// Phase 2D: resumeSuccessfulPaymentFinalization
// ────────────────────────────────────────────────────────────────────────────

type ProcessPaymentCallback = (supabase: SupabaseClient, payment: {
  id: string; amount: number;
  booking_id: string | null; invoice_id: string | null; campaign_id: string | null;
  reservation_id: string | null; order_id: string | null;
  metadata: Record<string, unknown> | null; gateway_fee: number;
  fee_policy_version?: number; config_version_id?: string;
  transaction_category?: string; fee_basis?: Record<string, unknown>;
  gateway?: string;
  payment_authority_version?: number | null;
}) => Promise<FinalizationResult>;

type SendConfirmationCallback = (supabase: SupabaseClient, payment: {
  id: string; amount: number;
  booking_id: string | null; invoice_id: string | null; campaign_id: string | null;
  reservation_id?: string | null; order_id?: string | null;
}, opts?: { exactEntityFamily?: boolean }) => Promise<ConfirmationResult>;

/**
 * Resume Stage 2→3 for an already-successful direct bank-transfer payment.
 * Skips Stage 1 (provider-paid) — payment.status is already 'success'.
 *
 * Fails closed unless ALL conditions are met:
 * - payment.status = 'success'
 * - payment.payment_authority_version IS NOT NULL
 * - payment.gateway = 'direct'
 * - payment.order_id IS NOT NULL
 * - payment.metadata._direct_transfer = true
 * - payment.metadata.pending_transfer_id present
 */
export async function resumeSuccessfulPaymentFinalization(
  supabase: SupabaseClient,
  paymentId: string,
  processPayment: ProcessPaymentCallback,
  sendConfirmation: SendConfirmationCallback,
): Promise<PaymentLifecycleResult> {
  const logPrefix = '[PAY-AUTHORITY direct-resume]';

  // Load payment by ID
  const { data: payment, error: paymentError } = await supabase
    .from('payments')
    .select('id, amount, currency, gateway, status, booking_id, invoice_id, campaign_id, reservation_id, order_id, metadata, gateway_fee, finalization_completed_at, payment_authority_version, fee_policy_version, config_version_id, transaction_category, fee_basis')
    .eq('id', paymentId)
    .single();

  if (paymentError || !payment) {
    logger.withContext({ op: 'authority.direct-resume.load', ...safeLogErrorContext(paymentError) })
      .error(`${logPrefix} Payment load failed for ${paymentId}`);
    return retryable('payment_load_error', { providerPaid: false, businessFinalized: false, customerConfirmed: false });
  }

  // Fail-closed validation
  if (payment.status !== 'success') {
    return reject(`Direct resume: payment ${paymentId} status is '${payment.status}', not 'success'`, 'not_successful');
  }
  if (payment.payment_authority_version == null) {
    return reject(`Direct resume: payment ${paymentId} has no authority version`, 'no_authority_version');
  }
  if (payment.gateway !== 'direct') {
    return reject(`Direct resume: payment ${paymentId} gateway is '${payment.gateway}', not 'direct'`, 'not_direct_gateway');
  }
  if (!payment.order_id) {
    return reject(`Direct resume: payment ${paymentId} has no order_id`, 'no_order_id');
  }
  const meta = (payment.metadata || {}) as Record<string, unknown>;
  if (!meta._direct_transfer) {
    return reject(`Direct resume: payment ${paymentId} missing _direct_transfer provenance`, 'no_direct_transfer_provenance');
  }
  if (!meta.pending_transfer_id) {
    return reject(`Direct resume: payment ${paymentId} missing pending_transfer_id`, 'no_pending_transfer_id');
  }

  const stagesPaid = { providerPaid: true, businessFinalized: false, customerConfirmed: false };

  return executeStage2Through3(supabase, payment, processPayment, sendConfirmation, logPrefix, stagesPaid);
}

// ────────────────────────────────────────────────────────────────────────────
// Common Stage 2→2.5→3 Executor (private)
// ────────────────────────────────────────────────────────────────────────────

async function executeStage2Through3(
  supabase: SupabaseClient,
  payment: {
    id: string; amount: number; currency?: string; gateway?: string; status?: string;
    booking_id: string | null; invoice_id: string | null; campaign_id: string | null;
    reservation_id: string | null; order_id: string | null;
    metadata: Record<string, unknown> | null; gateway_fee: number;
    finalization_completed_at?: string | null;
    payment_authority_version?: number | null;
    fee_policy_version?: number;
    config_version_id?: string;
    transaction_category?: string;
    fee_basis?: unknown;
  },
  processPayment: ProcessPaymentCallback,
  sendConfirmation: SendConfirmationCallback,
  logPrefix: string,
  stagesPaid: PaymentLifecycleResult['stages'],
  verified?: VerifiedPaymentResult,
): Promise<PaymentLifecycleResult> {

  // ── Stage 2: Business finalization ──
  // Check if already finalized
  if (payment.finalization_completed_at) {
    // Stage 2.5: Exact-origin session terminalization (already-finalized path)
    const { terminalizeOriginatingSession } = await import('./session-terminalization');
    const termResult = await terminalizeOriginatingSession(supabase, {
      bookingId: payment.booking_id,
      orderId: payment.order_id,
      reservationId: payment.reservation_id,
      invoiceId: payment.invoice_id,
      campaignId: payment.campaign_id,
    });
    if (termResult.status === 'error') {
      return retryable('session_terminalization_failed', { ...stagesPaid, businessFinalized: true });
    }
    const exactEntityFamily = termResult.status !== 'no_origin';

    const confirmResult = await sendConfirmation(supabase, {
      id: payment.id, amount: payment.amount,
      booking_id: payment.booking_id, invoice_id: payment.invoice_id,
      campaign_id: payment.campaign_id, reservation_id: payment.reservation_id,
      order_id: payment.order_id,
    }, { exactEntityFamily });
    return mapConfirmationResult(supabase, payment.id, confirmResult, { ...stagesPaid, businessFinalized: true });
  }

  // The verified-fee claim is Paystack-only. Stripe's fee is stored first, so that the
  // claim below seals it. Once any claim has started, the database ignores this write.
  if (verified?.provider === 'stripe' && verified.gatewayFee !== undefined) {
    const { error } = await supabase.from('payments')
      .update({ gateway_fee: verified.gatewayFee })
      .eq('id', payment.id)
      .is('gateway_fee_claim_sealed_at', null);
    if (error) {
      logger.withContext({ op: 'authority.stripe-fee', ...safeLogErrorContext(error) })
        .error(`${logPrefix} Stripe fee could not be stored`);
      return retryable('gateway_fee_store_error', stagesPaid);
    }
  }

  // Claim finalization
  const observation = verified?.verifiedGatewayFee;
  let claim: { claimed?: boolean; already_completed?: boolean; reason?: string; claim_token?: string; gateway_fee?: number; booking_id?: string; invoice_id?: string; campaign_id?: string; reservation_id?: string; order_id?: string } | null = null;
  let claimError: unknown = null;
  try {
    const claimWithFee = (provider: VerifiedPaymentResult, fee: number | null) =>
      supabase.rpc('claim_payment_finalization_with_verified_fee', {
        p_payment_id: payment.id,
        p_provider: provider.provider,
        p_reference: provider.waaiioReference,
        p_amount: provider.amount,
        p_currency: provider.currency,
        p_fee_supplied: fee !== null,
        p_gateway_fee: fee,
      });
    let result = observation && verified
      ? await claimWithFee(verified, observation.supplied ? observation.value : null)
      : await supabase.rpc('claim_payment_finalization', { p_payment_id: payment.id });
    // Fees used to be sealed rounded to whole units. A payment sealed that way keeps
    // its stored fee: claim once more with the rounded value, only when the stored
    // (immutable) value is exactly that. Any other difference stays a conflict.
    if (verified && observation?.supplied && !result.error
        && ['fee_conflict', 'legacy_fee_reconciliation_required'].includes(result.data?.reason)) {
      const roundedFee = Math.round(observation.value);
      const { data: sealed, error } = await supabase.from('payments')
        .select('gateway_fee, verified_gateway_fee, gateway_fee_contract_version')
        .eq('id', payment.id).single();
      if (error) throw error;
      const storedFee = sealed.gateway_fee_contract_version === null ? sealed.gateway_fee : sealed.verified_gateway_fee;
      if (storedFee === roundedFee) result = await claimWithFee(verified, roundedFee);
    }
    claim = result.data;
    claimError = result.error;
  } catch (error) {
    claimError = error;
  }

  if (claimError) {
    logger.withContext({ op: 'authority.finalization-claim', ...safeLogErrorContext(claimError) })
      .error(`${logPrefix} Finalization claim RPC error`);
    if (observation) {
      // The RPC may have committed before its response was lost. Reread state,
      // never execute effects using a token whose ownership was not acknowledged.
      try {
        const { data: current, error } = await supabase.from('payments')
          .select('finalization_completed_at, finalization_processing_at, gateway_fee_claim_sealed_at, gateway_fee_claim_snapshot, verified_gateway_fee')
          .eq('id', payment.id).single();
        if (!error && current?.finalization_completed_at) {
          return executeStage2Through3(supabase, { ...payment, finalization_completed_at: current.finalization_completed_at },
            processPayment, sendConfirmation, logPrefix, stagesPaid);
        }
        if (!error && current?.finalization_processing_at &&
            Date.parse(current.finalization_processing_at) > Date.now() - 5 * 60 * 1000) {
          return processing('finalization_claim_response_unknown', stagesPaid);
        }
      } catch { /* Unknown state remains retryable without financial effects. */ }
    }
    return retryable('finalization_claim_error', stagesPaid);
  }
  if (!claim?.claimed) {
    if (claim?.already_completed) {
      const { terminalizeOriginatingSession } = await import('./session-terminalization');
      const termResult = await terminalizeOriginatingSession(supabase, {
        bookingId: payment.booking_id,
        orderId: payment.order_id,
        reservationId: payment.reservation_id,
        invoiceId: payment.invoice_id,
        campaignId: payment.campaign_id,
      });
      if (termResult.status === 'error') {
        return retryable('session_terminalization_failed', { ...stagesPaid, businessFinalized: true });
      }
      const exactEntityFamily = termResult.status !== 'no_origin';

      const confirmResult = await sendConfirmation(supabase, {
        id: payment.id, amount: payment.amount,
        booking_id: payment.booking_id, invoice_id: payment.invoice_id,
        campaign_id: payment.campaign_id, reservation_id: payment.reservation_id,
        order_id: payment.order_id,
      }, { exactEntityFamily });
      return mapConfirmationResult(supabase, payment.id, confirmResult, { ...stagesPaid, businessFinalized: true });
    }
    const reason = typeof claim?.reason === 'string' ? claim.reason : 'finalization_claim_not_granted';
    if (observation && ['invalid_gateway_fee', 'payment_tuple_mismatch', 'fee_conflict',
      'fee_snapshot_sealed', 'legacy_fee_reconciliation_required'].includes(reason)) {
      return { status: 'rejected', retryable: false, reason, stages: stagesPaid };
    }
    return processing(reason, stagesPaid);
  }

  const claimToken = claim.claim_token as string;

  // Execute critical business effects
  let finalizationResult: FinalizationResult;
  try {
    finalizationResult = await processPayment(supabase, {
      id: payment.id,
      amount: payment.amount,
      booking_id: claim.booking_id || null,
      invoice_id: claim.invoice_id || null,
      campaign_id: claim.campaign_id || null,
      reservation_id: claim.reservation_id || null,
      order_id: claim.order_id || null,
      metadata: (payment.metadata || null) as Record<string, unknown> | null,
      gateway_fee: claim.gateway_fee || 0,
      fee_policy_version: payment.fee_policy_version,
      config_version_id: payment.config_version_id,
      transaction_category: payment.transaction_category,
      fee_basis: payment.fee_basis as Record<string, unknown> | undefined,
      gateway: payment.gateway,
      payment_authority_version: payment.payment_authority_version,
    });
  } catch (err) {
    logger.withContext({ op: 'authority.process-payment', ...safeLogErrorContext(err) })
      .error(`${logPrefix} processSuccessfulPayment threw`);
    Sentry.captureException(err, { tags: { component: 'payment-authority', operation: 'process-payment' } });
    try { await supabase.rpc('release_payment_finalization', { p_payment_id: payment.id, p_claim_token: claimToken }); } catch { /* release is best-effort */ }
    return retryable('process_payment_threw', stagesPaid);
  }

  if (!finalizationResult.criticalSuccess) {
    logger.error(`${logPrefix} Critical business effects failed: ${finalizationResult.errors?.join(', ')}`);
    reportFailure(new Error('critical business effects failed'), {
      area: 'payment_success', op: 'critical_effects', paymentId: payment.id, gateway: payment.gateway,
      errorCode: typeof finalizationResult.errors?.[0] === 'string' ? finalizationResult.errors[0].split(':')[0] : undefined,
    });
    try { await supabase.rpc('release_payment_finalization', { p_payment_id: payment.id, p_claim_token: claimToken }); } catch { /* release is best-effort */ }
    return retryable('critical_effects_failed', stagesPaid);
  }

  // Mark Stage 2 complete
  const { data: completeResult, error: completeError } = await supabase.rpc('complete_payment_finalization', {
    p_payment_id: payment.id, p_claim_token: claimToken,
  });

  if (completeError) {
    logger.withContext({ op: 'authority.complete-finalization', ...safeLogErrorContext(completeError) })
      .error(`${logPrefix} complete_payment_finalization RPC error`);
    reportFailure(completeError, { area: 'payment_success', op: 'complete_finalization_rpc', paymentId: payment.id, gateway: payment.gateway });
    return retryable('finalization_complete_rpc_error', stagesPaid);
  }
  if (!completeResult?.completed && !completeResult?.already_completed) {
    logger.warn(`${logPrefix} Finalization complete returned false: ${completeResult?.reason}`);
    return processing(completeResult?.reason || 'finalization_not_completed', stagesPaid);
  }

  const stagesFinalized = { ...stagesPaid, businessFinalized: true };

  // ── Stage 2.5: Exact-origin session terminalization ──
  const { terminalizeOriginatingSession } = await import('./session-terminalization');
  const termResult = await terminalizeOriginatingSession(supabase, {
    bookingId: payment.booking_id,
    orderId: payment.order_id,
    reservationId: payment.reservation_id,
    invoiceId: payment.invoice_id,
    campaignId: payment.campaign_id,
  });
  if (termResult.status === 'error') {
    return retryable('session_terminalization_failed', stagesFinalized);
  }
  const exactEntityFamily = termResult.status !== 'no_origin';

  // ── Stage 3: Customer confirmation ──
  const confirmResult = await sendConfirmation(supabase, {
    id: payment.id, amount: payment.amount,
    booking_id: payment.booking_id, invoice_id: payment.invoice_id,
    campaign_id: payment.campaign_id, reservation_id: payment.reservation_id,
    order_id: payment.order_id,
  }, { exactEntityFamily });

  return mapConfirmationResult(supabase, payment.id, confirmResult, stagesFinalized);
}

async function mapConfirmationResult(
  supabase: SupabaseClient,
  paymentId: string,
  result: ConfirmationResult,
  stages: PaymentLifecycleResult['stages'],
): Promise<PaymentLifecycleResult> {
  // not_deliverable termination is now handled atomically by
  // terminate_payment_confirmation RPC in send-confirmation.ts.
  // No unfenced UPDATE needed here — the RPC validates the claim token
  // and sets confirmation_terminal_reason in one transaction.
  switch (result.status) {
    case 'completed':
      return { status: 'completed', retryable: false, stages: { ...stages, customerConfirmed: true } };
    case 'already_completed':
      return { status: 'already_completed', retryable: false, stages: { ...stages, customerConfirmed: true } };
    case 'processing':
      return processing('confirmation_processing', stages);
    case 'retryable_failed':
      return retryable(`confirmation_failed: ${result.reason}`, stages);
    case 'not_deliverable':
      // Customer has no contact info — Stage 3 cannot complete but business state IS safe.
      // Not retryable (no contact info to retry with). Not completed (customer not confirmed).
      return { status: 'not_deliverable', retryable: false, reason: result.reason, stages: { ...stages, customerConfirmed: false } };
    default:
      return retryable('confirmation_unknown_status', stages);
  }
}
