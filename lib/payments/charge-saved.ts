import { admitOrderPaymentDispatch } from './titan-dva/dispatch-guard';
import { reserveTaxPayment, confirmTaxPaymentFailure } from '@/lib/payments/tax-authority';
import type { SupabaseClient } from '@supabase/supabase-js';
import { logger } from '@/lib/logger';
import { reportFailure } from '@/lib/observability/report-failure';
import { safeLogErrorContext } from '@/lib/errors';
import { getPlatformFees } from '@/lib/getPlatformFees';
import type { SubscriptionTier } from '@/lib/constants';
import { observeProvider, logSplitResolved, logSplitMissing } from '@/lib/observability';
import { normalizeError } from '@/lib/errors';
import { resolveTrialStatus } from '@/lib/trial-status';
import { paystackByoSplit, paystackMerchantSplit } from './paystack-split';
import { paystackSplitMarker } from './provider-split';
import { findOrderLateBlock } from './late-payment-guard';
import { CUSTOMER_FEE_TOTAL_CHANGED } from '@/lib/payments/customerFeeLabels';

const paystackSecretKey = process.env.PAYSTACK_SECRET_KEY || '';

function normalizePhone(phone: string): string {
  return phone.startsWith('+') ? phone : `+${phone}`;
}

export type SplitResult =
  | { mode: 'no_split' }
  | { mode: 'split'; subaccount: string; transactionChargeKobo: number }
  | { mode: 'split_required_but_missing'; reason: string; businessId: string };

/**
 * Resolve split configuration for a business and a specific payment gateway.
 *
 * Fail-closed for direct_split:
 *   If payout_mode === 'direct_split' but the subaccount or payout account
 *   is missing/invalid for the specified gateway, returns split_required_but_missing
 *   — the caller MUST NOT charge.
 *
 * For platform_managed or businesses without payout_mode set:
 *   Returns no_split — the charge proceeds without split params.
 */
export async function resolveGatewaySplit(
  supabase: SupabaseClient,
  businessId: string,
  amount: number,
  gateway: 'paystack' | 'flutterwave',
): Promise<SplitResult> {
  const { data: biz, error: bizErr } = await supabase
    .from('businesses')
    .select('payout_mode, subscription_tier, trial_ends_at, custom_fee_percentage, custom_fee_flat, country_code')
    .eq('id', businessId)
    .single();

  if (bizErr) {
    return { mode: 'split_required_but_missing', reason: `Business lookup failed: ${bizErr.message}`, businessId };
  }

  if (!biz) {
    return { mode: 'split_required_but_missing', reason: 'Business not found', businessId };
  }

  if (biz.payout_mode !== 'direct_split') {
    return { mode: 'no_split' };
  }

  const { data: payout, error: payoutErr } = await supabase
    .from('payout_accounts')
    .select('subaccount_code')
    .eq('business_id', businessId)
    .eq('gateway', gateway)
    .eq('is_active', true)
    .not('subaccount_code', 'is', null)
    .maybeSingle();

  if (payoutErr) {
    return { mode: 'split_required_but_missing', reason: `Payout account lookup failed: ${payoutErr.message}`, businessId };
  }

  if (!payout?.subaccount_code) {
    logSplitMissing({ gateway, businessId, reason: `No active ${gateway} payout account with subaccount code` });
    return { mode: 'split_required_but_missing', reason: `No active ${gateway} payout account with subaccount code`, businessId };
  }

  const tier = (biz.subscription_tier || 'free') as SubscriptionTier;
  const isInTrial = await resolveTrialStatus(supabase, businessId, tier);
  const feeResult = await getPlatformFees(amount, tier, isInTrial, {
    feePercentage: biz.custom_fee_percentage ?? undefined,
    feeFlat: biz.custom_fee_flat ?? undefined,
  }, biz.country_code ?? null);

  const feeTotal = feeResult.feeTotal;

  // Validate fee bounds — reject invalid, negative, NaN, or excessive fees
  if (!Number.isFinite(feeTotal) || feeTotal < 0) {
    return { mode: 'split_required_but_missing', reason: `Invalid platform fee calculation: ${feeTotal}`, businessId };
  }
  if (feeTotal >= amount) {
    return { mode: 'split_required_but_missing', reason: `Platform fee (${feeTotal}) exceeds transaction amount (${amount})`, businessId };
  }

  const transactionChargeKobo = Math.round(feeTotal * 100);

  logSplitResolved({ gateway, businessId, amount, splitFee: feeTotal });

  return {
    mode: 'split',
    subaccount: payout.subaccount_code,
    transactionChargeKobo,
  };
}

/** Paystack-specific split resolution (delegates to resolveGatewaySplit). */
export async function resolvePaystackSplit(
  supabase: SupabaseClient,
  businessId: string,
  amount: number,
): Promise<SplitResult> {
  return resolveGatewaySplit(supabase, businessId, amount, 'paystack');
}

interface SavedMethod {
  id: string;
  gateway: string;
  authorization_code: string | null;
  customer_code: string | null;
  authorization_email: string | null;
  stripe_payment_method_id: string | null;
  stripe_customer_id: string | null;
  card_last4: string | null;
  card_brand: string | null;
  /** Set when the card lives on a merchant's own Paystack account (#1065); null = Waaiio shared account. */
  byo_business_id?: string | null;
}

/**
 * Get a customer's global saved payment method (customer-scoped, not business-scoped).
 * Returns null if the current business is not in a compatible shared-platform Paystack domain.
 */
export async function getSavedPaymentMethod(
  supabase: SupabaseClient,
  businessId: string,
  customerPhone: string,
): Promise<SavedMethod | null> {
  // Positive compatibility check: the shared-account card at shared-account businesses,
  // or this merchant's own-account card at a merchant using its own Paystack (#1065).
  const { resolvePaystackSavedCardScope, withSavedCardScope } = await import('./saved-card-scope');
  const scope = await resolvePaystackSavedCardScope(supabase, businessId);
  if (!scope.eligible) return null;

  const { canonicalSavedCardPhone } = await import('./saved-card-compat');
  const phoneP = canonicalSavedCardPhone(customerPhone);
  if (!phoneP) return null; // Invalid phone — fail closed
  const phoneN = phoneP.slice(1);

  // Customer-scoped query: no business_id filter (global saved card), fenced to the scope's account
  const { data, error } = await withSavedCardScope(supabase
    .from('saved_payment_methods')
    .select('id, gateway, authorization_code, customer_code, authorization_email, stripe_payment_method_id, stripe_customer_id, card_last4, card_brand, customer_phone, byo_business_id')
    .in('customer_phone', [phoneP, phoneN])
    .eq('is_active', true)
    .eq('gateway', 'paystack'), scope)
    .limit(2);

  if (error) {
    logger.withContext({ op: 'payment.saved-method-lookup', ...safeLogErrorContext(error) })
      .error('[PAYMENT] Saved method lookup failed');
    return null;
  }

  if (!data || data.length === 0) return null;

  // Deterministic selection: prefer canonical +E.164 form
  const canonical = data.find(row => row.customer_phone === phoneP);
  const selected = canonical || data[0];
  const { customer_phone: _, ...method } = selected;
  return method;
}

/** Explicit saved-card charge outcomes for safe canonical convergence. */
export type SavedCardOutcome =
  | { outcome: 'charged'; paymentId: string; reference: string }
  | { outcome: 'already_charged'; paymentId: string; reference: string }
  | { outcome: 'declined'; reference: string; message: string }
  | { outcome: 'previously_declined'; reference: string }
  | { outcome: 'indeterminate'; paymentId: string; reference: string; message: string };

/**
 * Charge a saved payment method with explicit durable state machine.
 *
 * Before any provider call:
 * 1. Query existing canonical payment by reference
 * 2. Existing success → never charge again (already_charged)
 * 3. Existing pending → never charge again (indeterminate — reconcile same ref)
 * 4. Existing failed → don't reuse reference (previously_declined)
 * 5. No existing row → INSERT canonical row first, fail closed if error
 * 6. Call provider → charged / declined / indeterminate
 *
 * A card saved on a merchant's own Paystack account (byo_business_id set,
 * #1065) is charged with that merchant's key; a caller-supplied byoSecretKey is
 * still refused so the key always comes from the routing authority.
 */
export async function chargeSavedCard(
  supabase: SupabaseClient,
  opts: {
    savedMethod: SavedMethod;
    amount: number;
    currency: string;
    email: string;
    reference: string;
    businessId: string;
    bookingId?: string;
    invoiceId?: string;
    reservationId?: string;
    orderId?: string;
    campaignId?: string;
    userId?: string;
    byoSecretKey?: string;
    /** #264: Server-derived transaction category for fee policy */
    transactionCategory?: string;
    inboundChannelId?: string;
    confirmationOrigin?: 'whatsapp' | 'web';
    /** #389: Customer phone for donation intent creation */
    customerPhone?: string;
    /** #389: Donor display name; null/empty means anonymous. */
    donorName?: string | null;
    /**
     * F17: the total the customer agreed to in the saved-card offer, payment fee included. When
     * given and this charge would take a different total, nothing is created or charged and the
     * outcome is declined with `CUSTOMER_FEE_TOTAL_CHANGED`, so the flow can show the new total.
     */
    expectedTotal?: number;
  },
): Promise<SavedCardOutcome> {
  // BYO saved-card not supported — fail closed without durable provider identity
  if (opts.byoSecretKey) {
    return { outcome: 'declined', reference: opts.reference, message: 'BYO saved-card charging not supported' };
  }

  if (opts.savedMethod.gateway === 'paystack' && opts.savedMethod.authorization_code) {
    return chargePaystackAuthorization(supabase, opts);
  }

  return { outcome: 'declined', reference: opts.reference, message: 'Unsupported payment method' };
}

async function chargePaystackAuthorization(
  supabase: SupabaseClient,
  opts: {
    savedMethod: SavedMethod;
    amount: number;
    currency: string;
    email: string;
    reference: string;
    businessId: string;
    bookingId?: string;
    invoiceId?: string;
    reservationId?: string;
    orderId?: string;
    campaignId?: string;
    userId?: string;
    transactionCategory?: string;
    inboundChannelId?: string;
    confirmationOrigin?: 'whatsapp' | 'web';
    customerPhone?: string;
    donorName?: string | null;
    expectedTotal?: number;
  },
): Promise<SavedCardOutcome> {
  // ── Step 0: Check existing canonical payment for this reference ──
  // Prevents double-charge on repeated taps and handles recovery.
  // Fail closed on lookup error — never call provider without confirming no existing charge.
  const { data: existing, error: lookupErr } = await supabase
    .from('payments')
    .select('id, status, booking_id, order_id, reservation_id, invoice_id, campaign_id, business_id, amount, customer_fee_amount, currency, gateway, payment_method, metadata')
    .eq('gateway_reference', opts.reference)
    .maybeSingle();

  if (lookupErr) {
    // Unknown prior-payment state — must NOT enable another charge or payment route.
    // Return indeterminate so the caller keeps the session recoverable without offering alternatives.
    logger.error('[SAVED-CARD] Existing payment lookup failed — blocking charge', lookupErr.message);
    return { outcome: 'indeterminate', paymentId: '', reference: opts.reference, message: 'Payment verification failed — please try again' };
  }

  if (existing) {
    // R6-B: Validate the EXACT canonical entity tuple, not merely the entity
    // fields supplied by the caller. A reference belonging to a different
    // domain must never converge just because one ID happens to match.
    const meta = (existing.metadata || {}) as Record<string, unknown>;
    const legacyOrderId = typeof meta.order_id === 'string' && meta.order_id.trim()
      ? meta.order_id.trim()
      : null;
    const expectedEntities = [
      ['booking', opts.bookingId || null],
      ['order', opts.orderId || null],
      ['reservation', opts.reservationId || null],
      ['invoice', opts.invoiceId || null],
      ['campaign', opts.campaignId || null],
    ] as const;
    const existingEntities = [
      ['booking', existing.booking_id || null],
      ['order', existing.order_id || legacyOrderId],
      ['reservation', existing.reservation_id || null],
      ['invoice', existing.invoice_id || null],
      ['campaign', existing.campaign_id || null],
    ] as const;
    const expectedActive = expectedEntities.filter(([, id]) => !!id);
    const existingActive = existingEntities.filter(([, id]) => !!id);

    if (expectedActive.length !== 1
        || existingActive.length !== 1
        || expectedActive[0][0] !== existingActive[0][0]
        || expectedActive[0][1] !== existingActive[0][1]) {
      logger.error('[SAVED-CARD] Existing payment entity tuple mismatch', {
        expectedKind: expectedActive[0]?.[0] || null,
        existingKind: existingActive[0]?.[0] || null,
      });
      return { outcome: 'indeterminate', paymentId: existing.id, reference: opts.reference, message: 'Payment reference conflict' };
    }

    // Business ownership: check top-level business_id first; fall back to legacy metadata.
    // Pre-PR saved-card rows stored business_id only in metadata, not the top-level column.
    const existingBizId = existing.business_id || (meta.business_id as string | undefined);
    if (!existingBizId) {
      // Cannot prove ownership — stay indeterminate, do not call provider
      logger.error('[SAVED-CARD] Existing payment has no business identity', { paymentId: existing.id });
      return { outcome: 'indeterminate', paymentId: existing.id, reference: opts.reference, message: 'Payment ownership unverifiable' };
    }
    if (existingBizId !== opts.businessId) {
      logger.error('[SAVED-CARD] Existing payment business mismatch', { existing: existingBizId, expected: opts.businessId });
      return { outcome: 'indeterminate', paymentId: existing.id, reference: opts.reference, message: 'Payment reference conflict' };
    }
    // #389 B3: Amount/currency/payment_method validation — fail closed on mismatch
    //
    // G2: `existing.amount` is the charge, and where the shop passes the payment fee on, the charge
    // is the sale plus that line (6d). The caller's `opts.amount` is the sale alone, so a retry of
    // the same reference is compared against the row's own two figures: the sale it was asked for
    // and the line it stored. Any other difference still refuses. With no line stored the expected
    // figure is `opts.amount` exactly, so nothing about today's behaviour changes.
    const storedLine = Number(existing.customer_fee_amount ?? 0);
    const expectedAmount = storedLine > 0
      ? Math.round((opts.amount + storedLine) * 100) / 100
      : opts.amount;
    if (existing.amount !== expectedAmount) {
      logger.error('[SAVED-CARD] Amount mismatch', { existing: existing.amount, expected: expectedAmount });
      return { outcome: 'indeterminate', paymentId: existing.id, reference: opts.reference, message: 'Amount mismatch' };
    }
    if (existing.currency?.toLowerCase() !== opts.currency?.toLowerCase()) {
      logger.error('[SAVED-CARD] Currency mismatch');
      return { outcome: 'indeterminate', paymentId: existing.id, reference: opts.reference, message: 'Currency mismatch' };
    }
    if (existing.gateway !== 'paystack') {
      logger.error('[SAVED-CARD] Gateway mismatch', { existing: existing.gateway, expected: 'paystack' });
      return { outcome: 'indeterminate', paymentId: existing.id, reference: opts.reference, message: 'Gateway mismatch' };
    }
    if (existing.payment_method !== 'saved_card') {
      logger.error('[SAVED-CARD] Payment method mismatch');
      return { outcome: 'indeterminate', paymentId: existing.id, reference: opts.reference, message: 'Payment method mismatch' };
    }

    // #389 R6-A: campaign recovery must prove the durable donation intent
    // before any reconciliation can advance this payment.
    if (opts.campaignId) {
      if (!opts.customerPhone) {
        logger.error('[PAYSTACK-SAVED-CARD] Campaign payment missing customer phone — blocking recovery');
        return { outcome: 'indeterminate', paymentId: existing.id, reference: opts.reference, message: 'Donation identity unavailable' };
      }
      const { data: intentResult, error: intentErr } = await supabase.rpc('ensure_campaign_donation_intent_for_payment', {
        p_payment_id: existing.id,
        p_donor_phone: normalizePhone(opts.customerPhone),
        p_donor_name: opts.donorName || null,
      });
      if (intentErr || (!intentResult?.created && !intentResult?.already_existed)) {
        logger.error('[PAYSTACK-SAVED-CARD] Existing campaign donation intent could not be proven — blocking recovery', intentErr);
        return { outcome: 'indeterminate', paymentId: existing.id, reference: opts.reference, message: 'Donation intent unavailable' };
      }
    }

    if (existing.status === 'success') {
      return { outcome: 'already_charged', paymentId: existing.id, reference: opts.reference };
    }
    if (existing.status === 'pending') {
      // Previous attempt may have charged the provider — do NOT charge again.
      // Actively reconcile to determine provider state.
      try {
        const { reconcilePayment } = await import('./reconcile');
        const result = await reconcilePayment(supabase, existing.id, 'saved_card');
        if (result.lifecycle?.status === 'completed' || result.lifecycle?.status === 'already_completed') {
          return { outcome: 'already_charged', paymentId: existing.id, reference: opts.reference };
        }
        if (result.providerOutcome === 'not_paid') {
          // not_paid can include non-terminal states (pending/ongoing at provider).
          // Only terminalize if the provider reason indicates explicit terminal failure.
          // providerReason comes from the actual provider response (e.g., 'paystack_status: abandoned').
          const reason = result.providerReason || '';
          const isTerminal = /abandoned|failed|reversed|expired|declined/i.test(reason);
          if (isTerminal) {
            const { data: termRow, error: termErr } = await supabase.from('payments')
              .update({ status: 'failed', gateway_status: reason.slice(0, 50) })
              .eq('id', existing.id)
              .eq('status', 'pending')
              .select('id')
              .maybeSingle();
            if (termErr) {
              // DB error — stay indeterminate
            } else if (termRow) {
              // Row was actually updated — safe to report as declined
              return { outcome: 'previously_declined', reference: opts.reference };
            } else {
              // Zero rows affected — status changed concurrently. Re-read.
              const { data: reread } = await supabase.from('payments')
                .select('status').eq('id', existing.id).single();
              if (reread?.status === 'success') {
                return { outcome: 'already_charged', paymentId: existing.id, reference: opts.reference };
              }
              if (reread?.status === 'failed') {
                return { outcome: 'previously_declined', reference: opts.reference };
              }
              // Otherwise stay indeterminate
            }
          }
          // Non-terminal not_paid (pending/ongoing/unknown at provider) — stay recoverable
        }
      } catch (e) {
        logger.error('[SAVED-CARD] Reconciliation of existing pending payment failed:', e);
      }
      // Retryable/config/ambiguous/non-terminal — stay pending/recoverable, no second charge
      return { outcome: 'indeterminate', paymentId: existing.id, reference: opts.reference, message: 'Previous charge attempt pending — reconciling' };
    }
    if (existing.status === 'failed') {
      return { outcome: 'previously_declined', reference: opts.reference };
    }
  }

  // Waaiio Delivery (M609, WD-M1/M3, AT-13b, AT-11c): the delivery part comes from the order's record; the card
  // is charged goods + delivery once, on Waaiio's own Paystack only, and Waaiio's fee is on the goods only.
  let wdDeliveryAmount: number | null = null;
  if (opts.orderId) {
    const { loadDeliveryPin, deliveryRouteRefusal } = await import('@/lib/waaiio-delivery/payment');
    const wd = await loadDeliveryPin(supabase, opts.orderId);
    if (!wd.ok) return { outcome: 'declined', reference: opts.reference, message: 'Delivery record unavailable' };
    if (wd.pin) {
      if (opts.savedMethod.byo_business_id
        || deliveryRouteRefusal({ pin: wd.pin, gateway: 'paystack', currency: opts.currency })) {
        return { outcome: 'declined', reference: opts.reference, message: 'Saved card is not available for this order' };
      }
      wdDeliveryAmount = wd.pin.deliveryAmount;
    }
  }
  const { goodsAmount } = await import('@/lib/waaiio-delivery/payment');
  const feeBaseAmount = goodsAmount(opts.amount, wdDeliveryAmount);
  /**
   * 6d: the line the customer pays on top of the sale, where the shop has switched the fee on.
   *
   * Only ever set on the pinned (v1) path below, and worked out from the SAME settings row this
   * payment pins its fee policy to — so, unlike the payment-link route, there is no window between
   * reading the settings and writing the row, and nothing to re-check. That window and its guard
   * belong to the route that cannot avoid it; this path closes it by construction.
   */
  let customerFeeAmount: number | null = null;

  // Resolved after Step 0 so an earlier pending charge always reconciles first.
  // A merchant's own-account card is charged with that merchant's key and the same reversed
  // split as its normal checkout (#1065), only at the merchant that saved it, with its current key.
  let byoRouting: { secretKey: string; platformSubaccount: string; connectionId: string; platformFeeAmount: number } | null = null;
  if (opts.savedMethod.byo_business_id) {
    const { resolvePaymentRoutingAuthority } = await import('./resolve-stripe-routing');
    const routing = await resolvePaymentRoutingAuthority(supabase, opts.businessId, 'paystack', opts.amount);
    if (!routing?.isByo || !routing.byoSecretKey || !routing.byoPlatformSubaccount
      || !routing.providerConnectionId || opts.savedMethod.byo_business_id !== opts.businessId) {
      return { outcome: 'declined', reference: opts.reference, message: 'Saved card is not available for this business' };
    }
    byoRouting = {
      secretKey: routing.byoSecretKey, platformSubaccount: routing.byoPlatformSubaccount,
      connectionId: routing.providerConnectionId, platformFeeAmount: routing.platformFeeAmount,
    };
  }
  // Waaiio's fee goes to Waaiio's subaccount on the merchant's account; the merchant keeps the rest.
  //
  // This shape needs no line of its own (G1): it subtracts the fee from `opts.amount`, the SALE, so
  // the merchant keeps the sale net of the fee and Waaiio is left with the fee and the line
  // together, whatever the charge is. The shape below subtracts nothing, and so has to add it.
  const byoSplit = (feeKobo: number) => paystackByoSplit(byoRouting!.platformSubaccount, Math.round(opts.amount * 100) - feeKobo);
  /**
   * What the MAIN account takes on a merchant-subaccount split, in minor units (G1).
   *
   * `transaction_charge` is Waaiio's cut and the subaccount receives the remainder of the CHARGE,
   * so on a charge that carries a passed-on payment fee a `transaction_charge` of the fee alone
   * hands the line to the merchant. Waaiio keeps its fee and the line; the merchant keeps the sale
   * net of the fee, exactly as it did before any line existed. Reads `customerFeeAmount` at call
   * time, which every call site below does after the line is resolved; no line means no change.
   */
  const waaiioTakesKobo = (feeKobo: number) =>
    feeKobo + (customerFeeAmount != null ? Math.round(customerFeeAmount * 100) : 0);
  const chargeSecretKey = byoRouting ? byoRouting.secretKey : paystackSecretKey;
  if (!chargeSecretKey) {
    return { outcome: 'declined', reference: opts.reference, message: 'Payment gateway not configured' };
  }

  // ── Step 1: Resolve fee-policy gate FIRST, then split ──
  // For v1: subaccount identity only (no live fee), then pinned split from snapshot.
  // For v0: existing resolvePaystackSplit with live getPlatformFees.
  let splitParams: Record<string, unknown> = {};
  let splitSubaccount: string | undefined;
  let v1Fields: Record<string, unknown> = {};

  if (opts.transactionCategory) {
    try {
      const { data: configVer, error: cvErr } = await supabase
        .from('platform_config_versions')
        .select('id, config_snapshot')
        .lte('effective_from', new Date().toISOString())
        .order('effective_from', { ascending: false })
        .limit(1)
        .single();

      if (cvErr || !configVer?.config_snapshot) {
        logger.error('[SAVED-CARD] Config version lookup failed — fail closed', { cvErr });
        return { outcome: 'declined', reference: opts.reference, message: 'Fee policy config unavailable' };
      }

      const snapshot = configVer.config_snapshot as Record<string, unknown>;
      // Strict tri-state: true → v1, false → v0, anything else → fail closed
      const gateVal = snapshot.fee_policy_enabled;
      if (gateVal !== true && gateVal !== false) {
        logger.error('[SAVED-CARD] fee_policy_enabled is not true/false — fail closed', { gateVal });
        return { outcome: 'declined', reference: opts.reference, message: 'Fee policy gate malformed' };
      }

      if (gateVal === true) {
        // V1: resolve subaccount identity WITHOUT live fee, then pinned fee from snapshot
        const { data: bizForFee, error: bizErr } = await supabase
          .from('businesses')
          .select('subscription_tier, trial_ends_at, custom_fee_percentage, custom_fee_flat, payout_mode, country_code')
          .eq('id', opts.businessId)
          .single();

        if (bizErr || !bizForFee) {
          logger.error('[SAVED-CARD] Business lookup failed during v1 resolution — fail closed', { bizErr });
          return { outcome: 'declined', reference: opts.reference, message: 'Business lookup failed' };
        }

        // Subaccount identity (no fee calculation); own-account cards use the reversed split below
        if (!byoRouting && bizForFee.payout_mode === 'direct_split') {
          const { data: payout, error: payoutErr } = await supabase
            .from('payout_accounts')
            .select('subaccount_code')
            .eq('business_id', opts.businessId)
            .eq('gateway', 'paystack')
            .eq('is_active', true)
            .not('subaccount_code', 'is', null)
            .maybeSingle();
          if (payoutErr || !payout?.subaccount_code) {
            logger.error('[SAVED-CARD] V1 payout account lookup failed — fail closed', { payoutErr });
            return { outcome: 'declined', reference: opts.reference, message: 'Payment split configuration incomplete' };
          }
          splitSubaccount = payout.subaccount_code;
        }

        const scTier = (bizForFee.subscription_tier || 'free') as SubscriptionTier;
        const scTrial = await resolveTrialStatus(supabase, opts.businessId, scTier);
        const { validateV1Snapshot } = await import('@/lib/payments/calculateFee');
        const snapErr = validateV1Snapshot(
          snapshot as Parameters<typeof validateV1Snapshot>[0],
          scTier,
        );
        if (snapErr) {
          logger.error('[SAVED-CARD] V1 snapshot validation failed — fail closed', { snapErr });
          return { outcome: 'declined', reference: opts.reference, message: 'Fee policy snapshot invalid' };
        }

        const scBasis = {
          payment_routing: byoRouting ? 'byo' as const : 'platform' as const,
          tier: scTier,
          is_in_trial: scTrial,
          custom_fee_percentage: bizForFee.custom_fee_percentage != null ? Number(bizForFee.custom_fee_percentage) : null,
          custom_fee_flat: bizForFee.custom_fee_flat != null ? Number(bizForFee.custom_fee_flat) : null,
          // M689: country pinned with the basis so completion resolves the same per-country fee (inert until a country_fee value is set).
          country: bizForFee.country_code ?? null,
          ...(wdDeliveryAmount != null && { waaiio_delivery_amount: wdDeliveryAmount }),
        };

        // The kind rules, the country, the shop's switch and the calculator all belong to the one
        // writer the bot checkout and the payment links use. Handing it the version already read
        // here is what makes the line and the pinned fee policy the same settings by construction.
        const { resolveCustomerFeeForPayment } = await import('@/lib/payments/customerFeeWriter');
        const line = await resolveCustomerFeeForPayment(supabase, {
          businessId: opts.businessId,
          goodsMajor: feeBaseAmount,
          // A Waaiio Delivery order is out of v1 (F6); its total already carries the delivery.
          eligibleKind: wdDeliveryAmount == null,
          transactionCategory: opts.transactionCategory ?? null,
          configVersion: { id: configVer.id, snapshot },
          // S29: an invoice, or an order or booking with a tax record, carries no line yet.
          entity: { invoiceId: opts.invoiceId, orderId: opts.orderId, bookingId: opts.bookingId },
        });
        if (line.fee != null) {
          customerFeeAmount = line.fee;
          (scBasis as { customer_fee_amount?: number }).customer_fee_amount = line.fee;
        } else if (line.code) {
          const { reportFailure } = await import('@/lib/observability/report-failure');
          reportFailure(new Error(`customer_fee_not_applied:${line.code}`), {
            area: 'customer_fee', op: 'not_applied', level: 'warning',
            businessId: opts.businessId, gateway: 'paystack', errorCode: line.code,
          });
        }

        v1Fields = {
          fee_policy_version: 1,
          config_version_id: configVer.id,
          transaction_category: opts.transactionCategory,
          fee_basis: scBasis,
          provider_init_state: 'pre_dispatch',
        };

        // Calculate provider split from pinned snapshot (not live getPlatformFees)
        const { calculateFee } = await import('@/lib/payments/calculateFee');
        const v1Fee = calculateFee(feeBaseAmount, scBasis, opts.transactionCategory, snapshot as Parameters<typeof calculateFee>[3]);
        if (byoRouting) {
          splitParams = byoSplit(Math.round(v1Fee.feeTotal * 100));
        } else if (splitSubaccount) {
          // Merchant subaccount bears Paystack's fee (Owner decision 2026-11-08).
          splitParams = paystackMerchantSplit(splitSubaccount, waaiioTakesKobo(Math.round(v1Fee.feeTotal * 100)));
        }
      }
      // gateVal === false → v0 (resolved below via resolvePaystackSplit)
    } catch (feePolicyErr) {
      logger.error('[SAVED-CARD] Fee policy resolution error — fail closed', feePolicyErr);
      return { outcome: 'declined', reference: opts.reference, message: 'Fee policy resolution failed' };
    }
  }

  // v0 fallback: resolve split from live fee authority (only when v1 was NOT selected)
  if (v1Fields.fee_policy_version !== 1 && byoRouting) {
    splitParams = byoSplit(Math.round(byoRouting.platformFeeAmount * 100));
  } else if (v1Fields.fee_policy_version !== 1) {
    const splitResult = await resolvePaystackSplit(supabase, opts.businessId, feeBaseAmount);
    if (splitResult.mode === 'split') {
      // Merchant subaccount bears Paystack's fee (Owner decision 2026-11-08).
      splitSubaccount = splitResult.subaccount;
      splitParams = paystackMerchantSplit(splitResult.subaccount, waaiioTakesKobo(splitResult.transactionChargeKobo));
    } else if (splitResult.mode === 'split_required_but_missing') {
      logger.error('[SAVED-CARD] Direct split config missing, blocking charge', { businessId: opts.businessId, reason: splitResult.reason });
      return { outcome: 'declined', reference: opts.reference, message: 'Payment split configuration incomplete' };
    }
  }

  if (wdDeliveryAmount != null && splitSubaccount) {
    return { outcome: 'declined', reference: opts.reference, message: 'Saved card is not available for this order' };
  }

  /**
   * What the customer is charged. The provider's figure and the stored `payments.amount` must be
   * the same number: completion refuses a payment whose provider amount does not match the stored
   * one (`lib/payments/webhook-handler.ts:104-108`), so a disagreement strands the payment rather
   * than taking the wrong money.
   */
  const chargedAmount = customerFeeAmount != null
    ? Math.round((opts.amount + customerFeeAmount) * 100) / 100
    : opts.amount;

  // F17: never charge a saved card a total the customer was not shown. Checked before any row is
  // written or the provider is called. With no line on either side (every charge today) the two
  // totals are the sale amount and this never triggers.
  if (opts.expectedTotal != null && Math.round(opts.expectedTotal * 100) !== Math.round(chargedAmount * 100)) {
    return { outcome: 'declined', reference: opts.reference, message: CUSTOMER_FEE_TOTAL_CHANGED };
  }

  const paymentPayload = {
    business_id: opts.businessId,
    booking_id: opts.bookingId || null,
    invoice_id: opts.invoiceId || null,
    campaign_id: opts.campaignId || null,
    reservation_id: opts.reservationId || null,
    order_id: opts.orderId || null,
    user_id: opts.userId || null,
    amount: chargedAmount,
    ...(customerFeeAmount != null && { customer_fee_amount: customerFeeAmount }),
    ...(wdDeliveryAmount != null && { waaiio_delivery_amount: wdDeliveryAmount }),
    currency: opts.currency,
    gateway: 'paystack',
    gateway_reference: opts.reference,
    status: 'pending',
    payment_method: 'saved_card',
    card_last_four: opts.savedMethod.card_last4,
    card_brand: opts.savedMethod.card_brand,
    payment_authority_version: 1,
    metadata: {
      business_id: opts.businessId,
      saved_method: true,
      payment_origin: byoRouting ? 'byo' : 'platform',
      ...(byoRouting && { byo: true, byo_business_id: opts.businessId, provider_connection_id: byoRouting.connectionId }),
      ...paystackSplitMarker({ gateway: 'paystack', subaccountCode: splitSubaccount, isByo: !!byoRouting }),
      ...(opts.inboundChannelId && { _inbound_channel_id: opts.inboundChannelId }),
      ...(opts.confirmationOrigin && { _confirmation_origin: opts.confirmationOrigin }),
    },
    ...v1Fields,
  };
  // F19 backstop (late payment part 3): never start a new saved-card charge on an
  // order with an unresolved late or payment-review record. Fail closed. Placed
  // before the tax reservation and the payment insert; a replay of an existing
  // charge returned earlier (Step 0) is unaffected. "Already paid" and internal
  // review do not block (findOrderLateBlock).
  if (opts.orderId) {
    const { block, error: lateErr } = await findOrderLateBlock(supabase, opts.orderId);
    if (lateErr || block) {
      logger.warn('[SAVED-CARD] Late/review record blocks a new charge for order ' + opts.orderId);
      return { outcome: 'declined', reference: opts.reference, message: 'This order cannot be charged.' };
    }
  }
  let taxReservation: Awaited<ReturnType<typeof reserveTaxPayment>> = null;
  try {
    taxReservation = await reserveTaxPayment(supabase, paymentPayload);
  } catch (error) {
    logger.error('[SAVED-CARD] Tax payment reservation failed', error);
    return { outcome: 'declined', reference: opts.reference, message: 'Payment reservation failed' };
  }
  if (taxReservation && byoRouting) {
    splitParams = byoSplit(taxReservation.fee.totalMinor);
  } else if (taxReservation && splitSubaccount) {
    splitParams = paystackMerchantSplit(splitSubaccount, waaiioTakesKobo(taxReservation.fee.totalMinor));
  }
  const { data: payRow, error: insertErr } = taxReservation
    ? { data: taxReservation.payment, error: null }
    : await supabase.from('payments').insert(paymentPayload).select('id').single();

  if (insertErr || !payRow) {
    reportFailure(insertErr ?? new Error('payment row missing'), { area: 'saved_card', op: 'payment_row_create', businessId: opts.businessId, gateway: 'paystack' });
    logger.error('[SAVED-CARD] Payment row creation failed — NOT calling provider', insertErr);
    return { outcome: 'declined', reference: opts.reference, message: 'Payment record creation failed' };
  }

  const paymentId = payRow.id;

  // #389 R6-A: For giving/campaign payments, prove donation intent BEFORE provider dispatch.
  if (opts.campaignId) {
    if (!opts.customerPhone) {
      logger.error('[PAYSTACK-SAVED-CARD] Campaign payment missing customer phone — blocking dispatch');
      return { outcome: 'indeterminate', paymentId, reference: opts.reference, message: 'Donation identity unavailable' };
    }
    const { data: intentResult, error: intentErr } = await supabase.rpc('ensure_campaign_donation_intent_for_payment', {
      p_payment_id: paymentId,
      p_donor_phone: normalizePhone(opts.customerPhone),
      p_donor_name: opts.donorName || null,
    });
    if (intentErr || (!intentResult?.created && !intentResult?.already_existed)) {
      logger.error('[PAYSTACK-SAVED-CARD] Donation intent failed — blocking dispatch', intentErr);
      return { outcome: 'indeterminate', paymentId, reference: opts.reference, message: 'Donation intent failed' };
    }
  }

  const amountInKobo = Math.round(chargedAmount * 100);

  // ── Step 2b: Provider-init state machine for v1 ──
  if (opts.orderId) {
    const durable = v1Fields.fee_policy_version === 1 || taxReservation;
    if (!await admitOrderPaymentDispatch(supabase, opts.businessId, opts.orderId, durable ? paymentId : undefined)) {
      return { outcome: 'indeterminate', paymentId, reference: opts.reference, message: 'Order payment dispatch not authorized' };
    }
  } else if (v1Fields.fee_policy_version === 1 || taxReservation) {
    // CAS: pre_dispatch → dispatched
    const { data: casRows } = await supabase.from('payments')
      .update({ provider_init_state: 'dispatched' })
      .eq('id', paymentId)
      .eq('provider_init_state', 'pre_dispatch')
      .select('id');
    if (!casRows || casRows.length !== 1) {
      logger.error('[SAVED-CARD] V1 CAS pre_dispatch→dispatched failed');
      return { outcome: 'declined', reference: opts.reference, message: 'Provider dispatch state conflict' };
    }
  }

  // ── Step 3: Charge the authorization ──
  try {
    const data = await observeProvider({
      gateway: 'paystack',
      businessId: opts.businessId, amount: opts.amount, currency: opts.currency,
      providerRef: opts.reference,
    }, async () => {
      const res = await fetch('https://api.paystack.co/transaction/charge_authorization', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${chargeSecretKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          authorization_code: opts.savedMethod.authorization_code,
          email: opts.email,
          amount: amountInKobo,
          currency: opts.currency,
          reference: opts.reference,
          ...splitParams,
          metadata: {
            business_id: opts.businessId,
            booking_id: opts.bookingId || null,
            invoice_id: opts.invoiceId || null,
            saved_method: true,
          },
        }),
        signal: AbortSignal.timeout(15000),
      });
      return res.json();
    });

    if (data.status && data.data?.status === 'success') {
      // CAS: dispatched → provider_confirmed (for v1) — exact row check
      if (v1Fields.fee_policy_version === 1 || taxReservation) {
        const { data: confirmRows, error: confirmErr } = await supabase.from('payments')
          .update({ provider_init_state: 'provider_confirmed' })
          .eq('id', paymentId)
          .eq('provider_init_state', 'dispatched')
          .select('id');
        if (confirmErr || !confirmRows || confirmRows.length !== 1) {
          // Provider has charged but authority row didn't reach provider_confirmed.
          // Return indeterminate — do not hide the provider-paid ambiguity.
          reportFailure(confirmErr ?? new Error('provider_confirmed CAS missed'), { area: 'saved_card', op: 'charged_confirm_cas', businessId: opts.businessId, paymentId, gateway: 'paystack' });
          logger.error('[SAVED-CARD] V1 provider_confirmed CAS failed after successful charge', { confirmErr, rowCount: confirmRows?.length });
          return { outcome: 'indeterminate', paymentId, reference: opts.reference, message: 'Provider charged but authority write failed' };
        }
      }

      await supabase.from('saved_payment_methods')
        .update({ last_used_at: new Date().toISOString() })
        .eq('id', opts.savedMethod.id);

      logger.debug('[SAVED-CARD] Charge successful:', opts.reference);
      return { outcome: 'charged', paymentId, reference: opts.reference };
    }

    // Determine if provider response is a definitive decline or non-terminal
    const providerStatus = (data.data?.status || '').toLowerCase();
    const gatewayResponse = data.data?.gateway_response || data.message || 'unknown';
    const isTerminalDecline = ['failed', 'abandoned', 'reversed', 'expired'].includes(providerStatus)
      || /declined|insufficient|invalid|expired|blocked/i.test(gatewayResponse);

    if (!isTerminalDecline) {
      // Non-terminal/unknown provider state — leave payment pending for reconciliation
      logger.warn('[SAVED-CARD] Non-terminal provider response:', providerStatus, gatewayResponse);
      return { outcome: 'indeterminate', paymentId, reference: opts.reference, message: gatewayResponse };
    }

    if (taxReservation) {
      if (!['failed','abandoned','expired'].includes(providerStatus)) return {outcome:'indeterminate',paymentId,reference:opts.reference,message:'Provider outcome needs verification'};
      const released=await confirmTaxPaymentFailure(supabase,paymentId,'paystack',opts.reference,providerStatus as 'failed'|'abandoned'|'expired');
      return released ? {outcome:'declined',reference:opts.reference,message:gatewayResponse}
        : {outcome:'indeterminate',paymentId,reference:opts.reference,message:'Decline allocation needs reconciliation'};
    }

    // Definitive provider decline — mark payment row terminal and prove the write occurred.
    const { data: termRow, error: termErr } = await supabase.from('payments')
      .update({ status: 'failed', gateway_status: gatewayResponse.slice(0, 100) })
      .eq('id', paymentId)
      .eq('status', 'pending')
      .select('id')
      .maybeSingle();

    if (termErr || !termRow) {
      reportFailure(termErr ?? new Error('decline terminalization missed'), { area: 'saved_card', op: 'decline_terminalize', businessId: opts.businessId, paymentId, gateway: 'paystack' });
      logger.error('[SAVED-CARD] Decline terminalization failed or no row affected:', termErr?.message);
      return { outcome: 'indeterminate', paymentId, reference: opts.reference, message: 'Card declined but could not record — verifying' };
    }

    logger.error('[SAVED-CARD] Charge declined:', gatewayResponse);
    return {
      outcome: 'declined',
      reference: opts.reference,
      message: data.data?.gateway_response || data.message || 'Card charge failed',
    };
  } catch (error) {
    // Network/timeout/ambiguous — leave payment pending for reconciliation
    reportFailure(error, { area: 'saved_card', op: 'charge_indeterminate', businessId: opts.businessId, paymentId, gateway: 'paystack' });
    logger.error('[SAVED-CARD] Charge indeterminate:', normalizeError(error).message);
    return {
      outcome: 'indeterminate',
      paymentId,
      reference: opts.reference,
      message: 'Payment processing timed out — verifying automatically',
    };
  }
}
