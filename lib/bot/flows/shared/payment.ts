import { canonicalSavedCardPhone } from '@/lib/payments/saved-card-compat';
import { reserveTaxPayment, openTaxCheckout } from '@/lib/payments/tax-authority';
import type { SupabaseClient } from '@supabase/supabase-js';
import { type SubscriptionTier, type CountryCode, type PaymentGatewayName } from '@/lib/constants';

/** Runtime set of supported payment gateway names — must match PaymentGatewayName type */
const SUPPORTED_GATEWAYS: ReadonlySet<string> = new Set<PaymentGatewayName>([
  'paystack', 'stripe', 'flutterwave', 'square', 'paypal',
]);

/** Validate currency_code: non-empty, 3 uppercase letters (ISO 4217 canonical form) */
function isValidCurrencyCode(code: unknown): code is string {
  return typeof code === 'string' && /^[A-Z]{3}$/.test(code);
}
import { getPlatformFees } from '@/lib/getPlatformFees';
import { getPaymentGateway, getPaymentGatewayByName } from '@/lib/payments/factory';
import { observe } from '@/lib/observability';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { resolveTrialStatus } from '@/lib/trial-status';
import { canonicalPublicOrigin } from '@/lib/url';
import { encodePaymentId } from '@/lib/payments/pay-link-code';
import { paystackSplitMarker } from '@/lib/payments/provider-split';
import { admitOrderPaymentDispatch } from '@/lib/payments/titan-dva/dispatch-guard';
import { findOrderLateBlock } from '@/lib/payments/late-payment-guard';
import { campaignAttemptPaymentId } from '@/lib/campaigns/donation-attempt-ref';

/**
 * What a payment start hands back: the checkout link, and, when the payment carries the payment fee
 * passed on to the customer, the three amounts the customer must see before paying (F15).
 *
 * `customerFee` is present ONLY when the payment row this link pays carries a line. A caller that
 * ignores it shows the sale price exactly as before, and a payment with no line (every payment
 * today) never has it, so every message stays as it is.
 */
export interface InitializedPayment {
  url: string;
  reference: string;
  customerFee?: CustomerFeeDisplayAmounts;
}

/** The sale, the line and what the customer is charged, all in MAJOR units of the payment's currency. */
export interface CustomerFeeDisplayAmounts {
  goods: number;
  fee: number;
  total: number;
}

/** The display amounts for a line, or nothing when there is none. */
function feeDisplay(goods: number, fee: number | null, total: number): { customerFee?: CustomerFeeDisplayAmounts } {
  if (fee == null || !(fee > 0)) return {};
  return { customerFee: { goods, fee, total } };
}

export async function initializePayment(
  supabase: SupabaseClient,
  opts: {
    bookingId?: string;
    orderId?: string;
    invoiceId?: string;
    reservationId?: string;
    userId: string | null;
    amount: number;
    referenceCode: string;
    businessName: string;
    phone: string;
    userEmail?: string;
    countryCode?: CountryCode;
    /** @deprecated — processor selection now uses canonical country resolver. Kept for interface compatibility. */
    gatewayOverride?: string | null;
    /** Business ID for split payment lookup */
    businessId?: string;
    /** Campaign ID for donation tracking */
    campaignId?: string;
    /** Donor name for campaign donations */
    donorName?: string;
    /** Stable public checkout attempt token; opt-in keeps legacy campaign callers compatible. */
    campaignAttemptKey?: string;
    /** Donor-facing reference stored on the donation record of an attempt. Defaults to the attempt reference. */
    donationReferenceCode?: string;
    /** #219: Exact inbound WhatsApp channel ID for post-payment confirmation routing */
    inboundChannelId?: string;
    /** #219: Interaction origin — determines confirmation delivery behavior */
    confirmationOrigin?: 'whatsapp' | 'web';
    /** #264: Server-derived transaction category for fee policy */
    transactionCategory?: string;
    /** #381: Do not overwrite an entity's existing successful payment_id. */
    preserveEntityPaymentLink?: boolean;
    /**
     * M587: the checkout is a Waaiio balance link (manual "Request balance" or the
     * day-before reminder). Stored as metadata.balance_request before any link is
     * returned; a stay accepts a later payment only with this mark.
     */
    balanceRequest?: boolean;
    /** Web checkout: skip saved-card enrollment (Owner decision Q16, #1065 exception). */
    skipSaveCard?: boolean;
    /** Web shop: marks the payment row metadata.source (WS-P2). */
    paymentSource?: 'web_shop';
    /** Web shop: fixed close time of the payment page (Unix seconds; Owner 2026-12-17). Stripe only. */
    checkoutExpiresAt?: number;
  },
): Promise<InitializedPayment | null> {
  try {
    // #219: WhatsApp-originated payment MUST have a proven current origin channel
    // before checkout is returned. Without it, post-payment confirmation cannot
    // reach the customer on the correct WhatsApp number.
    if (opts.confirmationOrigin === 'whatsapp' && !opts.inboundChannelId) {
      logger.warn('[PAYMENT] WhatsApp-origin payment blocked — no current inbound channel');
      return null;
    }

    // #264: Fail closed on conflicting entity IDs
    const entityIds = [opts.bookingId, opts.orderId, opts.invoiceId, opts.reservationId, opts.campaignId].filter(Boolean);
    if (entityIds.length > 1) {
      logger.error('[PAYMENT] Conflicting entity IDs — blocking payment', {
        bookingId: opts.bookingId, orderId: opts.orderId, invoiceId: opts.invoiceId,
        reservationId: opts.reservationId, campaignId: opts.campaignId,
      });
      return null;
    }

    const countryCode = opts.countryCode || 'NG';

    // ── Canonical gateway resolution via shared resolver (#493 B3) ──
    let gateway: ReturnType<typeof getPaymentGatewayByName>;
    let currencyCode: string;

    try {
      const { resolveBusinessGateway, resolveCountryGateway } = await import('@/lib/payments/gateway-resolver');
      const result = opts.businessId
        ? await resolveBusinessGateway(supabase, opts.businessId)
        : await resolveCountryGateway(supabase, countryCode);

      if (!result.gateway || !result.currency) {
        logger.withContext({ op: 'payment.gateway-resolution', countryCode, businessId: opts.businessId })
          .error('[PAYMENT] Gateway resolution failed — fail closed');
        return null;
      }
      if (!isValidCurrencyCode(result.currency)) {
        logger.withContext({ op: 'payment.gateway-resolution', currency: result.currency })
          .error('[PAYMENT] Resolved currency is invalid — fail closed');
        return null;
      }
      gateway = getPaymentGatewayByName(result.gateway);
      currencyCode = result.currency;
    } catch (resolverThrow) {
      logger.withContext({ op: 'payment.gateway-resolution', countryCode, ...safeLogErrorContext(resolverThrow) })
        .error('[PAYMENT] Gateway resolution threw — fail closed');
      return null;
    }

    // Waaiio Delivery (M609, WD-M1/M3, AT-11c): one payment for goods and delivery, on Waaiio's own Paystack in
    // NGN only. The delivery part comes from the order's record, never from the caller; Waaiio's fee is charged
    // on the goods only. Fail closed when the record cannot be read: the database would refuse the payment anyway.
    let wdDeliveryAmount: number | null = null;
    if (opts.orderId) {
      const { loadDeliveryPin, deliveryRouteRefusal } = await import('@/lib/waaiio-delivery/payment');
      const wd = await loadDeliveryPin(supabase, opts.orderId);
      if (!wd.ok) return null;
      if (wd.pin) {
        const refusal = !opts.businessId ? 'no_business'
          : deliveryRouteRefusal({ pin: wd.pin, gateway: gateway.name, currency: currencyCode });
        if (refusal) {
          logger.warn('[PAYMENT] Waaiio Delivery payment refused', { reason: refusal });
          return null;
        }
        wdDeliveryAmount = wd.pin.deliveryAmount;
      }
    }
    const { goodsAmount } = await import('@/lib/waaiio-delivery/payment');
    const feeBaseAmount = goodsAmount(opts.amount, wdDeliveryAmount);

    // ── 6a: the payment fee passed on to the customer (#1598@r2, F1, F5–F8, F14; S3, S4, S7) ──
    // Asked here, before the charged amount is settled, because every reuse check and every insert
    // below compares against it. `opts.amount` is what the customer owes the SHOP; when a line is
    // added, `chargedAmount` is what the customer pays, and the two must not be confused:
    // `opts.amount`/`feeBaseAmount` stays the basis Waaiio's own fee is worked out on (F4), while
    // `chargedAmount` is what the provider charges and what the payment row stores.
    // No country is open, so this returns no line for every shop today.
    let customerFeeAmount: number | null = null;
    let customerFeeBasis: { customer_fee_amount: number } | undefined;
    /** Which settings version the line was worked out against, checked against the pinned one below. */
    let customerFeeConfigVersionId: string | null = null;
    if (opts.businessId) {
      const { resolveCustomerFeeForPayment } = await import('@/lib/payments/customerFeeWriter');
      const line = await resolveCustomerFeeForPayment(supabase, {
        businessId: opts.businessId,
        goodsMajor: feeBaseAmount,
        // A Waaiio Delivery order is out of v1 (F6): its total is already goods + delivery.
        eligibleKind: wdDeliveryAmount == null,
        // S29: an invoice, or an order or booking with a tax record, carries no line yet.
        entity: { invoiceId: opts.invoiceId, orderId: opts.orderId, bookingId: opts.bookingId },
        // The kind rules are the writer's, not this file's, so every payment start applies the
        // same ones: giving is opt-in with the default No (F24) and is excluded until the donor
        // can actually be asked.
        transactionCategory: opts.transactionCategory ?? null,
      });
      if (line.fee != null) {
        customerFeeAmount = line.fee;
        customerFeeBasis = line.basis;
        customerFeeConfigVersionId = line.configVersionId;
      } else if (line.code) {
        // Eligible but unworkable: the payment goes ahead WITHOUT the line and staff are told
        // (F14, S7). Never blocks the customer and never shows a guessed figure.
        const { reportFailure } = await import('@/lib/observability/report-failure');
        reportFailure(new Error(`customer_fee_not_applied:${line.code}`), {
          area: 'customer_fee',
          op: 'not_applied',
          level: 'warning',
          businessId: opts.businessId,
          gateway: gateway.name,
          // The reason travels as an error code, one of the four the contract names. There is no
          // free-text field here on purpose: nothing about a customer may reach a report (S9).
          errorCode: line.code,
        });
      }
    }
    /**
     * What the customer is charged: the sale plus the line, where there is one.
     *
     * Not a `const`: if the settings version moves between working the line out and pinning this
     * payment's fee policy (checked below), the line is dropped and this goes back to the sale
     * price. Leaving it as the total while the line was dropped would charge a customer for a line
     * no row records.
     */
    let chargedAmount = customerFeeAmount != null
      ? Math.round((opts.amount + customerFeeAmount) * 100) / 100
      : opts.amount;

    // A campaign contains many donations. Bind reuse to one donor attempt, never the campaign.
    // Every campaign payment needs its donation record, so the donor phone is resolved for all of them.
    const donorPhone = opts.campaignId ? canonicalSavedCardPhone(opts.phone) : null;
    if (opts.campaignAttemptKey && (!opts.campaignId || !opts.businessId || !donorPhone || !opts.referenceCode)) return null;
    const campaignAttemptId = opts.campaignAttemptKey
      ? campaignAttemptPaymentId(opts.businessId!, opts.campaignId!, opts.campaignAttemptKey)
      : null;
    // Provider and local identity use the same immutable attempt. Donor fields are verified separately.
    const referenceCode = campaignAttemptId ? `DON-${campaignAttemptId}` : opts.referenceCode;
    async function ensureDonationIntent(paymentId: string): Promise<boolean> {
      if (!donorPhone) return false;
      const { data, error } = await supabase.rpc('ensure_campaign_donation_intent_for_payment', {
        p_payment_id: paymentId, p_donor_phone: donorPhone,
        p_donor_name: opts.donorName || null,
        p_reference_code: (campaignAttemptId && opts.donationReferenceCode) || referenceCode,
      });
      return !error && Boolean(data?.donation_id) && (data.created === true || data.already_existed === true);
    }
    if (campaignAttemptId) {
      const { data: attempt, error } = await supabase.from('payments')
        .select('id, business_id, campaign_id, amount, currency, gateway, status, gateway_status, gateway_reference, provider_init_state, metadata')
        .eq('id', campaignAttemptId).maybeSingle();
      if (error) return null;
      if (attempt) {
        if (attempt.business_id !== opts.businessId || attempt.campaign_id !== opts.campaignId
          || Number(attempt.amount) !== chargedAmount || attempt.currency !== currencyCode
          || attempt.gateway !== gateway.name || attempt.status !== 'pending'
          || attempt.gateway_status?.startsWith('review_required:')
          || attempt.provider_init_state !== 'provider_confirmed'
          || attempt.metadata?._confirmation_origin !== opts.confirmationOrigin
          || attempt.metadata?._inbound_channel_id !== opts.inboundChannelId
          || !(await ensureDonationIntent(attempt.id))) return null;
        const checkoutUrl = attempt.metadata?.checkout_url;
        if (typeof checkoutUrl !== 'string' || !checkoutUrl.startsWith('https://')) return null;
        return { url: checkoutUrl, reference: attempt.gateway_reference };
      }
    }

    // ── Idempotent reuse: check for an existing pending payment for this entity.
    // Fail closed: if the lookup itself fails, do NOT proceed to the provider —
    // creating a duplicate provider transaction is worse than a transient failure. ──
    const entityId = opts.bookingId || opts.orderId || opts.invoiceId || opts.reservationId || opts.campaignId;
    if (entityId && !campaignAttemptId) {
      const entityCol = opts.bookingId ? 'booking_id' : opts.orderId ? 'order_id' : opts.invoiceId ? 'invoice_id' : opts.reservationId ? 'reservation_id' : 'campaign_id';
      try {
        // ── Step 1: Quarantine guard (FIRST — wins over pending reuse) ──
        // If provider already collected money and the payment is under review,
        // block new charges regardless of ordinary payment status.
        let quarantineQuery = supabase
          .from('payments')
          .select('id, gateway_status')
          .eq(entityCol, entityId)
          .like('gateway_status', 'review_required:%');
        if (opts.campaignId) quarantineQuery = quarantineQuery.is('metadata->>campaign_web_attempt', null);
        const { data: quarantined, error: quarantineError } = await quarantineQuery.limit(1).maybeSingle();

        if (quarantineError) {
          logger.withContext({ op: 'payment.quarantine-lookup', ...safeLogErrorContext(quarantineError) })
            .error('[PAYMENT] Quarantine lookup failed — aborting to prevent duplicate provider transaction');
          return null;
        }
        if (quarantined) {
          logger.warn('[PAYMENT] Provider-paid quarantined payment exists for ' + entityCol + '=' + entityId + ' — blocking new charge');
          return null;
        }

        // ── Step 1b: F19 backstop (late payment part 3) ──
        // Fail closed if this order has an unresolved late or payment-review record.
        // "Already paid" (duplicate) and internal-review records do not block, so a
        // requested balance link still works.
        if (opts.orderId) {
          const { block, error: lateErr } = await findOrderLateBlock(supabase, opts.orderId);
          if (lateErr) {
            logger.error('[PAYMENT] Late-record backstop lookup failed — aborting to prevent a charge on a closed order');
            return null;
          }
          if (block) {
            logger.warn('[PAYMENT] Late/review record (' + block.kind + ') blocks a new charge for order ' + opts.orderId);
            return null;
          }
        }

        // ── Step 2: Pending payment reuse ──
        let pendingQuery = supabase
          .from('payments')
          .select('id, gateway_reference, amount, currency, gateway, metadata')
          .eq(entityCol, entityId)
          .eq('status', 'pending');
        if (opts.campaignId) pendingQuery = pendingQuery.is('metadata->>campaign_web_attempt', null);
        const { data: existingPayment, error: lookupError } = await pendingQuery
          .order('created_at', { ascending: false }).limit(1).maybeSingle();

        if (lookupError) {
          logger.withContext({ op: 'payment.reuse-lookup', ...safeLogErrorContext(lookupError) })
            .error('[PAYMENT] Pending payment lookup failed — aborting to prevent duplicate provider transaction');
          return null;
        }

        if (
          existingPayment
          && existingPayment.amount === chargedAmount
          && existingPayment.currency === currencyCode
          && existingPayment.gateway === gateway.name
        ) {
          const meta = (existingPayment.metadata || {}) as Record<string, unknown>;
          const checkoutUrl = meta.checkout_url as string | undefined;
          if (checkoutUrl && existingPayment.gateway_reference) {
            logger.info('[PAYMENT] Reusing existing pending payment for ' + entityCol + '=' + entityId);
            // #219: Update channel context on reuse — customer may be retrying from a different channel.
            // For WhatsApp-originated reuse, channel persistence is required — fail closed if write fails.
            const markBalance = opts.balanceRequest === true && meta.balance_request !== true;
            if (opts.inboundChannelId || opts.confirmationOrigin || markBalance) {
              const reuseMeta = { ...meta };
              if (opts.inboundChannelId) reuseMeta._inbound_channel_id = opts.inboundChannelId;
              if (opts.confirmationOrigin) reuseMeta._confirmation_origin = opts.confirmationOrigin;
              if (opts.paymentSource) reuseMeta.source = opts.paymentSource;
              // M587: the reused checkout is the balance link we send, so it carries the mark.
              if (markBalance) reuseMeta.balance_request = true;
              const { error: reuseUpdateErr } = await supabase.from('payments').update({ metadata: reuseMeta }).eq('id', existingPayment.id);
              if (reuseUpdateErr && markBalance) {
                logger.withContext({ op: 'payment.reuse-balance-mark', ...safeLogErrorContext(reuseUpdateErr) })
                  .error('[PAYMENT] Balance link mark failed on checkout reuse — blocking');
                return null;
              }
              if (reuseUpdateErr && opts.confirmationOrigin === 'whatsapp') {
                logger.withContext({ op: 'payment.reuse-channel-persist', ...safeLogErrorContext(reuseUpdateErr) })
                  .error('[PAYMENT] WhatsApp channel persistence failed on checkout reuse — blocking');
                return null;
              }
            }
            if (opts.orderId && !await admitOrderPaymentDispatch(supabase, opts.businessId, opts.orderId)) return null;
            const appUrl = canonicalPublicOrigin();
            // The reused row was matched on `chargedAmount`, so its total is the one worked out above
            // for this sale: the same three amounts are what it charges.
            return {
              url: `${appUrl}/api/pay?ref=${encodePaymentId(existingPayment.id)}`,
              reference: existingPayment.gateway_reference,
              ...feeDisplay(opts.amount, customerFeeAmount, chargedAmount),
            };
          }
          // Matching pending payment exists but has no usable checkout URL — provider may have
          // accepted a transaction whose identity persistence failed. Do NOT create another charge.
          if (existingPayment.gateway_reference) {
            logger.warn('[PAYMENT] Matching pending payment without checkout URL for ' + entityCol + '=' + entityId + ' — blocking new charge');
            return null;
          }
        }
      } catch (lookupErr) {
        logger.withContext({ op: 'payment.reuse-lookup-throw', ...safeLogErrorContext(lookupErr) })
          .error('[PAYMENT] Payment guard lookup threw — aborting to prevent duplicate provider transaction');
        return null;
      }
    }

    // ── V1 dispatched recovery: if an existing v1 row is stuck in 'dispatched',
    // do NOT create a new row or blindly re-dispatch. The provider may have
    // accepted the charge. Return null to prevent double-charge.
    // The reconciliation cron handles verify-first recovery for dispatched rows.
    if (entityId && opts.transactionCategory && !campaignAttemptId) {
      try {
        const entityCol = opts.bookingId ? 'booking_id' : opts.orderId ? 'order_id' : opts.invoiceId ? 'invoice_id' : opts.reservationId ? 'reservation_id' : 'campaign_id';
        let dispatchedQuery = supabase
          .from('payments')
          .select('id, provider_init_state, gateway_reference')
          .eq(entityCol, entityId)
          .eq('fee_policy_version', 1)
          .eq('provider_init_state', 'dispatched')
          .eq('status', 'pending');
        if (opts.campaignId) dispatchedQuery = dispatchedQuery.is('metadata->>campaign_web_attempt', null);
        const { data: dispatchedRow, error: dispatchLookupErr } = await dispatchedQuery.maybeSingle();
        if (dispatchLookupErr) {
          logger.withContext({ op: 'payment.v1-dispatched-recovery', ...safeLogErrorContext(dispatchLookupErr) })
            .error('[PAYMENT] V1 dispatched-row recovery lookup failed — fail closed to prevent duplicate dispatch');
          return null;
        }
        if (dispatchedRow) {
          logger.warn('[PAYMENT] V1 dispatched row exists — blocking re-dispatch, needs verify-first recovery', {
            paymentId: dispatchedRow.id, entityCol, entityId,
          });
          return null;
        }
      } catch (dispatchErr) {
        logger.withContext({ op: 'payment.v1-dispatched-recovery-threw', ...safeLogErrorContext(dispatchErr) })
          .error('[PAYMENT] V1 dispatched-row recovery lookup threw — fail closed to prevent duplicate dispatch');
        return null;
      }
    }

    // Fetch payout account for split payments
    let subaccountCode: string | undefined;
    let stripeAccountId: string | undefined;
    let squareMerchantId: string | undefined;
    let squareAccessToken: string | undefined;
    let platformFeeAmount: number | undefined;

    // BYO credential fields
    let byoSecretKey: string | undefined;
    let byoPlatformSubaccount: string | undefined;
    let isByo = false;
    let byoBusinessId: string | undefined;
    let connectAccountId: string | undefined;
    let providerConnectionId: string | undefined;
    let payoutAccountId: string | undefined;

    if (opts.businessId) {
      // ── Payment-routing authority resolution ──
      // #353: Uses shared resolvePaymentRoutingAuthority (same authority for normal Checkout and saved-card).
      const { resolvePaymentRoutingAuthority } = await import('@/lib/payments/resolve-stripe-routing');
      const routing = await resolvePaymentRoutingAuthority(supabase, opts.businessId, gateway.name, feeBaseAmount);
      if (!routing) {
        // resolvePaymentRoutingAuthority already logged the fail-closed reason
        return null;
      }
      // Waaiio Delivery is custody route B1 only: no merchant split, own account or Connect (AT-11c).
      if (wdDeliveryAmount != null && (routing.isByo || routing.subaccountCode || routing.connectAccountId
        || routing.stripeAccountId || routing.squareMerchantId)) {
        logger.warn('[PAYMENT] Waaiio Delivery payment refused', { reason: 'route_not_supported' });
        return null;
      }

      // Map routing result to existing local variables
      subaccountCode = routing.subaccountCode || undefined;
      stripeAccountId = routing.stripeAccountId || undefined;
      squareMerchantId = routing.squareMerchantId || undefined;
      squareAccessToken = routing.squareAccessToken || undefined;
      platformFeeAmount = routing.platformFeeAmount || undefined;
      isByo = routing.isByo;
      byoSecretKey = routing.byoSecretKey || undefined;
      byoPlatformSubaccount = routing.byoPlatformSubaccount || undefined;
      byoBusinessId = routing.byoBusinessId || undefined;
      connectAccountId = routing.connectAccountId || undefined;
      providerConnectionId = routing.providerConnectionId || undefined;
      payoutAccountId = routing.payoutAccountId || undefined;
    }

    // Custody proof, stored before the provider call so crash recovery keeps it.
    const splitMarker = paystackSplitMarker({ gateway: gateway.name, subaccountCode, isByo, connectAccountId });

    // Fetch business payment channel preferences
    // Successful absence → use gateway defaults. Read failure → fail closed.
    let channels: string[] | undefined;
    if (opts.businessId) {
      try {
        const { data: channelConfig, error: channelError } = await supabase
          .from('businesses')
          .select('payment_channels')
          .eq('id', opts.businessId)
          .single();

        if (channelError) {
          logger.withContext({ op: 'payment.channel-preference-authority', ...safeLogErrorContext(channelError) })
            .error('[PAYMENT] Payment channel preference lookup failed — fail closed');
          return null;
        }

        if (channelConfig?.payment_channels && Array.isArray(channelConfig.payment_channels) && channelConfig.payment_channels.length > 0) {
          channels = channelConfig.payment_channels;
        }
      } catch (channelErr) {
        logger.withContext({ op: 'payment.channel-preference-threw', ...safeLogErrorContext(channelErr) })
          .error('[PAYMENT] Payment channel preference resolution threw — fail closed');
        return null;
      }
    }

    // ── #264: V1 fee-policy pre-provider authority binding ──
    // When fee_policy_enabled=true, create the local payment row with full v1 binding
    // BEFORE any provider API call. When OFF, the gateway initializer creates the row
    // post-provider as usual (v0 legacy path).
    let v1PaymentId: string | null = null;
    let taxAttemptId: string | undefined;
    let feePolicyVersion = 0;

    if (opts.businessId && opts.transactionCategory) {
      try {
        // Resolve effective config version at current time
        const { data: configVer, error: configErr } = await supabase
          .from('platform_config_versions')
          .select('id, config_snapshot')
          .lte('effective_from', new Date().toISOString())
          .order('effective_from', { ascending: false })
          .limit(1)
          .single();

        // Fail closed: config lookup error or missing → gate state unknown → no dispatch
        if (configErr || !configVer?.config_snapshot) {
          logger.error('[PAYMENT] Config version lookup failed/missing — fail closed', { configErr });
          return null;
        }

        const snapshot = configVer.config_snapshot as Record<string, unknown>;
        // Strict tri-state: true → v1, false → v0, anything else → fail closed
        const gateValue = snapshot.fee_policy_enabled;
        if (gateValue !== true && gateValue !== false) {
          logger.error('[PAYMENT] fee_policy_enabled is not true/false — fail closed', { gateValue });
          return null;
        }

        if (gateValue === true) {
          // Resolve fee basis — fail closed on any error
          const { data: bizForFee, error: bizErr } = await supabase
            .from('businesses')
            .select('subscription_tier, trial_ends_at, custom_fee_percentage, custom_fee_flat, country_code')
            .eq('id', opts.businessId)
            .single();

          if (bizErr || !bizForFee) {
            logger.error('[PAYMENT] Business lookup failed during v1 fee resolution — fail closed', { bizErr });
            return null;
          }

          const { resolveTrialStatus } = await import('@/lib/trial-status');
          const tier = (bizForFee.subscription_tier || 'free') as import('@/lib/constants').SubscriptionTier;
          const isInTrial = await resolveTrialStatus(supabase, opts.businessId, tier);

          // Validate v1 snapshot (non-zero tier feeFlat fails closed)
          const { validateV1Snapshot } = await import('@/lib/payments/calculateFee');
          const snapErr = validateV1Snapshot(snapshot as Parameters<typeof validateV1Snapshot>[0], tier);
          if (snapErr) {
            logger.error('[PAYMENT] V1 snapshot validation failed — blocking payment', { error: snapErr });
            return null;
          }

          // The line was worked out against the settings version that was effective a moment ago;
          // this payment pins its fee policy to the version effective now. Almost always the same
          // row, but a version that becomes effective in between would leave the line pinned
          // against one version and the fee basis against another. Raised in review of 6a: if they
          // disagree, drop the line rather than pin a disagreement, and tell staff.
          const { customerFeeVersionAgrees } = await import('@/lib/payments/customerFeeWriter');
          if (customerFeeAmount != null
              && !customerFeeVersionAgrees(customerFeeConfigVersionId, configVer.id)) {
            const { reportFailure } = await import('@/lib/observability/report-failure');
            reportFailure(new Error('customer_fee_not_applied:config_version_moved'), {
              area: 'customer_fee',
              op: 'not_applied',
              level: 'warning',
              businessId: opts.businessId,
              gateway: gateway.name,
              errorCode: 'read_failed',
            });
            customerFeeAmount = null;
            customerFeeBasis = undefined;
            chargedAmount = opts.amount;
          }

          const paymentRouting: 'platform' | 'byo' | 'connect' = isByo ? 'byo' : (connectAccountId ? 'connect' : 'platform');
          const feeBasis = {
            payment_routing: paymentRouting,
            tier,
            is_in_trial: isInTrial,
            custom_fee_percentage: bizForFee.custom_fee_percentage != null ? Number(bizForFee.custom_fee_percentage) : null,
            custom_fee_flat: bizForFee.custom_fee_flat != null ? Number(bizForFee.custom_fee_flat) : null,
            // M689: country pinned with the basis so completion resolves the same per-country fee (inert until a country_fee value is set).
            country: bizForFee.country_code ?? null,
            // M609: the delivery part, pinned with the fee basis; the fee is charged on the goods only (WD-M3).
            ...(wdDeliveryAmount != null && { waaiio_delivery_amount: wdDeliveryAmount }),
            // 6a: the line the customer pays on top, pinned with the basis so completion can take
            // it back off before working Waaiio's fee out (F5, S10). Spread from the one object the
            // resolver returned, so the key and the column below can never disagree.
            ...(customerFeeBasis ?? {}),
          };

          // Calculate v1 fee for provider split. Same fee on every route,
          // including BYO, where the reversed split collects it (Owner decision 2026-11-08).
          const { calculateFee } = await import('@/lib/payments/calculateFee');
          const v1Fee = calculateFee(feeBaseAmount, feeBasis, opts.transactionCategory, snapshot as Parameters<typeof calculateFee>[3]);
          platformFeeAmount = v1Fee.feeTotal;

          feePolicyVersion = 1;

          // Create pre-provider payment row with full v1 binding
          const taxPayload = {
            ...(campaignAttemptId && { id: campaignAttemptId }),
            booking_id: opts.bookingId || null,
            invoice_id: opts.invoiceId || null,
            campaign_id: opts.campaignId || null,
            reservation_id: opts.reservationId || null,
            order_id: opts.orderId || null,
            business_id: opts.businessId,
            user_id: opts.userId,
            // What the customer is charged, which is the sale plus the line where there is one.
            amount: chargedAmount,
            ...(wdDeliveryAmount != null && { waaiio_delivery_amount: wdDeliveryAmount }),
            // 6a: both halves in ONE statement, or neither (F5, S10). M709's guard pins the figure
            // at creation and refuses every later edit of it.
            ...(customerFeeAmount != null && { customer_fee_amount: customerFeeAmount }),
            currency: currencyCode,
            gateway: gateway.name,
            gateway_reference: referenceCode,
            status: 'pending',
            payment_authority_version: 1,
            fee_policy_version: 1,
            config_version_id: configVer.id,
            transaction_category: opts.transactionCategory,
            fee_basis: feeBasis,
            provider_init_state: 'pre_dispatch',
            metadata: {
              reference_code: referenceCode,
              ...(campaignAttemptId && { campaign_web_attempt: true }),
              channel: opts.confirmationOrigin || 'whatsapp',
              ...(opts.confirmationOrigin && { _confirmation_origin: opts.confirmationOrigin }),
              ...(opts.inboundChannelId && { _inbound_channel_id: opts.inboundChannelId }),
              ...(opts.paymentSource && { source: opts.paymentSource }),
              payment_origin: paymentRouting,
              ...(providerConnectionId && { provider_connection_id: providerConnectionId }),
              ...(payoutAccountId && !providerConnectionId && { provider_connection_id: payoutAccountId }),
              ...(opts.orderId && { order_id: opts.orderId }),
              ...(isByo && { byo: true, byo_business_id: byoBusinessId }),
              ...(connectAccountId && { connect: true, connect_account_id: connectAccountId }),
              ...splitMarker,
            },
          };
          const taxReservation = await reserveTaxPayment(supabase, taxPayload);
          // Retry while the earlier checkout is still open: same link, no new charge.
          if (taxReservation?.reused) {
            if (opts.orderId && !await admitOrderPaymentDispatch(supabase, opts.businessId, opts.orderId)) return null;
            return openTaxCheckout(taxReservation.payment);
          }
          if (taxReservation) { platformFeeAmount = taxReservation.fee.feeTotal; taxAttemptId = String(taxReservation.payment.id); }
          const { data: preRow, error: preErr } = taxReservation
            ? { data: taxReservation.payment, error: null }
            : await supabase.from('payments').insert(taxPayload).select('id').single();

          if (preErr || !preRow) {
            logger.error('[PAYMENT] V1 pre-provider row creation failed — NOT calling provider', preErr);
            return null;
          }
          v1PaymentId = preRow.id;
          // The v1 branch returns before the legacy donation insert below, so the
          // donation record is created here, before dispatch, for every campaign payment.
          if (opts.campaignId && !(await ensureDonationIntent(preRow.id))) return null;

          // CAS: pre_dispatch → dispatched (before provider call)
          if (opts.orderId) {
            if (!v1PaymentId || !await admitOrderPaymentDispatch(supabase, opts.businessId, opts.orderId, v1PaymentId)) return null;
          } else {
            const { data: casRows, error: casErr } = await supabase.from('payments')
              .update({ provider_init_state: 'dispatched' })
              .eq('id', v1PaymentId)
              .eq('provider_init_state', 'pre_dispatch')
              .select('id');
            if (casErr || !casRows || casRows.length !== 1) {
              logger.error('[PAYMENT] V1 CAS pre_dispatch→dispatched failed', { casErr, rowCount: casRows?.length });
              return null;
            }
          }
        }
        // gate OFF (fee_policy_enabled === false) → v0 fallback (authoritative decision)
      } catch (feePolicyErr) {
        // Gate resolution failure while category is present = applicable #264 flow.
        // Fail closed: do NOT silently create a v0 payment when the gate state is unknown.
        logger.error('[PAYMENT] Fee policy resolution error — fail closed, no provider dispatch', feePolicyErr);
        return null;
      }
    }

    // Taxable v0 intents need the same pre-dispatch authority as v1. The DB
    // returns false for untaxed historical sources, preserving their legacy path.
    if (!v1PaymentId && opts.businessId && (opts.orderId || opts.bookingId || opts.invoiceId)) {
      const reservation = await reserveTaxPayment(supabase, {
        business_id: opts.businessId, user_id: opts.userId, order_id: opts.orderId ?? null,
        booking_id: opts.bookingId ?? null, invoice_id: opts.invoiceId ?? null,
        amount: opts.amount, currency: currencyCode, gateway: gateway.name,
        gateway_reference: referenceCode, fee_policy_version: 0,
        transaction_category: opts.transactionCategory ?? null,
        metadata: {
          reference_code: referenceCode, channel: 'whatsapp',
          payment_origin: isByo ? 'byo' : (connectAccountId ? 'connect' : 'platform'),
          ...(providerConnectionId && { provider_connection_id: providerConnectionId }),
          ...(payoutAccountId && !providerConnectionId && { provider_connection_id: payoutAccountId }),
          ...(opts.orderId && { order_id: opts.orderId }),
          ...(isByo && { byo: true, byo_business_id: byoBusinessId }),
          ...(connectAccountId && { connect: true, connect_account_id: connectAccountId }),
          ...splitMarker,
        },
      });
      // Retry while the earlier checkout is still open: same link, no new charge.
      if (reservation?.reused) {
        if (opts.orderId && !await admitOrderPaymentDispatch(supabase, opts.businessId, opts.orderId)) return null;
        return openTaxCheckout(reservation.payment);
      }
      if (reservation) {
        v1PaymentId = String(reservation.payment.id);
        taxAttemptId = v1PaymentId;
        platformFeeAmount = reservation.fee.feeTotal;
        if (opts.orderId) {
          if (!v1PaymentId || !await admitOrderPaymentDispatch(supabase, opts.businessId, opts.orderId, v1PaymentId)) return null;
        } else {
          const { data: claimed, error } = await supabase.from('payments')
            .update({ provider_init_state: 'dispatched' }).eq('id', v1PaymentId)
            .eq('provider_init_state', 'pre_dispatch').select('id');
          if (error || claimed?.length !== 1) return null;
        }
      }
    }

    // Waaiio Delivery with the fee policy off: the payment row (with its pinned delivery part) is still created
    // before the provider call, so the database checks it before any money can move.
    if (wdDeliveryAmount != null && !v1PaymentId) {
      const { data: wdRow, error: wdErr } = await supabase.from('payments').insert({
        business_id: opts.businessId, user_id: opts.userId, order_id: opts.orderId,
        amount: opts.amount, waaiio_delivery_amount: wdDeliveryAmount, currency: currencyCode, gateway: gateway.name,
        gateway_reference: referenceCode, status: 'pending', payment_authority_version: 1, fee_policy_version: 0,
        transaction_category: opts.transactionCategory ?? null, provider_init_state: 'pre_dispatch',
        metadata: {
          reference_code: referenceCode, channel: opts.confirmationOrigin || 'whatsapp',
          ...(opts.confirmationOrigin && { _confirmation_origin: opts.confirmationOrigin }),
          ...(opts.inboundChannelId && { _inbound_channel_id: opts.inboundChannelId }),
          ...(opts.paymentSource && { source: opts.paymentSource }),
          payment_origin: 'platform', order_id: opts.orderId,
        },
      }).select('id').single();
      if (wdErr || !wdRow) {
        logger.error('[PAYMENT] Waaiio Delivery pre-provider row refused — NOT calling provider', { code: wdErr?.code });
        return null;
      }
      if (!opts.orderId || !await admitOrderPaymentDispatch(supabase, opts.businessId, opts.orderId, wdRow.id)) return null;
      v1PaymentId = wdRow.id;
    }

    // Fee-policy-off campaigns use the same durable attempt claim as v1.
    if (campaignAttemptId && !v1PaymentId) {
      const { data: attempt, error } = await supabase.from('payments').insert({
        id: campaignAttemptId, business_id: opts.businessId, campaign_id: opts.campaignId,
        user_id: opts.userId, amount: opts.amount, currency: currencyCode, gateway: gateway.name,
        gateway_reference: referenceCode, status: 'pending', payment_authority_version: 1,
        fee_policy_version: 0, transaction_category: 'giving', provider_init_state: 'pre_dispatch',
        metadata: { reference_code: referenceCode, campaign_web_attempt: true, channel: opts.confirmationOrigin || 'whatsapp',
          _confirmation_origin: opts.confirmationOrigin,
          ...(opts.inboundChannelId && { _inbound_channel_id: opts.inboundChannelId }),
          payment_origin: isByo ? 'byo' : (connectAccountId ? 'connect' : 'platform'),
          ...(providerConnectionId && { provider_connection_id: providerConnectionId }),
          ...(payoutAccountId && !providerConnectionId && { provider_connection_id: payoutAccountId }),
          ...(isByo && { byo: true, byo_business_id: byoBusinessId }),
          ...(connectAccountId && { connect: true, connect_account_id: connectAccountId }),
          ...splitMarker,
        },
      }).select('id').single();
      // A concurrent insert owns the attempt. It alone may dispatch to the provider.
      if (error || !attempt || !(await ensureDonationIntent(attempt.id))) return null;
      const { data: claimed, error: claimError } = await supabase.from('payments')
        .update({ provider_init_state: 'dispatched' }).eq('id', attempt.id)
        .eq('provider_init_state', 'pre_dispatch').select('id');
      if (claimError || claimed?.length !== 1) return null;
      v1PaymentId = attempt.id;
    }

    if (opts.orderId && !v1PaymentId && !await admitOrderPaymentDispatch(supabase, opts.businessId, opts.orderId)) return null;
    const result = await observe('payment.init', {
      gateway: gateway.name,
      businessId: opts.businessId,
      amount: chargedAmount,
      currency: currencyCode,
      splitRequired: !!subaccountCode || !!stripeAccountId || !!connectAccountId,
      splitResolved: !!(subaccountCode || stripeAccountId || connectAccountId),
    }, () => gateway.initializePayment({
      supabase,
      bookingId: opts.bookingId,
      orderId: opts.orderId,
      invoiceId: opts.invoiceId,
      reservationId: opts.reservationId,
      userId: opts.userId,
      // The provider charges the customer the whole amount, the line included.
      amount: chargedAmount,
      currency: currencyCode,
      referenceCode: referenceCode,
      businessName: opts.businessName,
      phone: opts.phone,
      userEmail: opts.userEmail,
      subaccountCode,
      stripeAccountId,
      squareMerchantId,
      squareAccessToken,
      platformFeeAmount,
      byoSecretKey,
      byoPlatformSubaccount,
      isByo,
      byoBusinessId,
      connectAccountId,
      campaignId: opts.campaignId,
      businessId: opts.businessId,
      channels,
      existingPaymentId: v1PaymentId || undefined,
      taxAttemptId,
      preserveEntityPaymentLink: opts.preserveEntityPaymentLink,
      ...(wdDeliveryAmount != null && { waaiioDeliveryAmount: wdDeliveryAmount }),
      ...(opts.skipSaveCard && { skipSaveCard: true }),
      ...(opts.checkoutExpiresAt && { checkoutExpiresAt: opts.checkoutExpiresAt }),
    }));

    // ── V1: CAS provider_confirmed + update gateway_reference ──
    if (v1PaymentId && result?.reference) {
      const providerRef = result.reference;
      // Atomic CAS: dispatched → provider_confirmed + provider ref + checkout URL
      // Includes gateway-specific artifacts for webhook/callback correlation.
      // No URL returned unless this authority write succeeds.
      const gwName = gateway.name;
      const { data: confirmRows, error: confirmErr } = await supabase.from('payments')
        .update({
          gateway_reference: providerRef,
          provider_init_state: 'provider_confirmed',
          metadata: {
            reference_code: referenceCode,
            ...(campaignAttemptId && { campaign_web_attempt: true }),
            channel: opts.confirmationOrigin || 'whatsapp',
            checkout_url: result.url,
            payment_origin: isByo ? 'byo' : (connectAccountId ? 'connect' : 'platform'),
            ...(providerConnectionId && { provider_connection_id: providerConnectionId }),
            ...(connectAccountId && { provider_account_id: connectAccountId }),
            ...(subaccountCode && { provider_account_id: subaccountCode }),
            ...(stripeAccountId && { provider_account_id: stripeAccountId }),
            ...(payoutAccountId && !providerConnectionId && { provider_connection_id: payoutAccountId }),
            ...(opts.inboundChannelId && { _inbound_channel_id: opts.inboundChannelId }),
            ...(opts.confirmationOrigin && { _confirmation_origin: opts.confirmationOrigin }),
            ...(opts.paymentSource && { source: opts.paymentSource }),
            // Gateway-specific artifacts for webhook/callback correlation
            ...(gwName === 'stripe' && { stripe_session_id: providerRef }),
            ...(gwName === 'square' && { square_payment_link_id: providerRef }),
            ...(gwName === 'paypal' && { paypal_order_id: providerRef }),
            ...(gwName === 'flutterwave' && { flw_link: result.url }),
            ...(opts.orderId && { order_id: opts.orderId }),
            ...(isByo && { byo: true, byo_business_id: byoBusinessId }),
            ...(connectAccountId && { connect: true, connect_account_id: connectAccountId }),
            ...splitMarker,
            ...(opts.balanceRequest && { balance_request: true }),
          },
        })
        .eq('id', v1PaymentId)
        .eq('provider_init_state', 'dispatched')
        .select('id');
      if (confirmErr || !confirmRows || confirmRows.length !== 1) {
        // Authority write failed — payment exists but provider state is ambiguous.
        // Do NOT return checkout URL. Leave as 'dispatched' for verify-first recovery.
        logger.error('[PAYMENT] V1 CAS dispatched→provider_confirmed failed — quarantining', { confirmErr, rowCount: confirmRows?.length });
        return null;
      }
      // Authority write succeeded — safe to return checkout URL. The line, if any, is the one the row
      // just confirmed carries (a line dropped by the version check above is already null here).
      return { url: result.url, reference: providerRef, ...feeDisplay(opts.amount, customerFeeAmount, chargedAmount) };
    } else if (v1PaymentId && !result) {
      // Provider returned null — could be explicit rejection OR transport timeout.
      // Do NOT mark terminal 'failed' — leave as 'dispatched' for verify-first recovery.
      // The reconciliation cron will check provider state and either:
      //   - Recover the transaction if the PSP actually created it
      //   - Mark failed if the PSP confirms no transaction exists
      logger.warn('[PAYMENT] V1 provider returned null — leaving dispatched for recovery', { v1PaymentId });
      return null;
    }

    // Create donation record if this is a campaign payment
    if (result?.reference && opts.campaignId) {
      // Fetch the payment_id so the webhook can match the donation record
      const { data: paymentRecord } = await supabase
        .from('payments')
        .select('id')
        .eq('gateway_reference', result.reference)
        .maybeSingle();

      await supabase.from('campaign_donations').insert({
        campaign_id: opts.campaignId,
        business_id: opts.businessId || '',
        payment_id: paymentRecord?.id || null,
        donor_phone: opts.phone.startsWith('+') ? opts.phone : `+${opts.phone}`,
        donor_name: opts.donorName || null,
        amount: opts.amount,
        currency: currencyCode,
        reference_code: referenceCode,
        status: 'pending',
      });
    }

    // Store original gateway URL in payment metadata, then shorten for WhatsApp
    if (result?.url && result.reference) {
      const { data: paymentRecord, error: paymentLookupErr } = await supabase
        .from('payments')
        .select('id, metadata')
        .eq('gateway_reference', result.reference)
        .maybeSingle();

      if (paymentLookupErr || !paymentRecord) {
        // Payment row not found or lookup failed — cannot prove local payment exists
        // Do NOT expose checkout URL when Waaiio cannot verify the payment
        logger.error('[PAYMENT] Payment record not found/lookup failed after provider creation — checkout URL suppressed');
        return null;
      }
      {
        const existingMeta = (paymentRecord.metadata || {}) as Record<string, unknown>;
        existingMeta.checkout_url = result.url;
        // #219: Persist inbound channel + confirmation origin for post-payment delivery
        if (opts.inboundChannelId) existingMeta._inbound_channel_id = opts.inboundChannelId;
        if (opts.confirmationOrigin) existingMeta._confirmation_origin = opts.confirmationOrigin;
        if (opts.paymentSource) existingMeta.source = opts.paymentSource;
        // Persist exact payment origin + connection identity for Payment Authority verification
        existingMeta.payment_origin = isByo ? 'byo' : (connectAccountId || squareAccessToken || stripeAccountId) ? 'connect' : 'platform';
        if (providerConnectionId) existingMeta.provider_connection_id = providerConnectionId;
        if (connectAccountId) existingMeta.provider_account_id = connectAccountId;
        if (subaccountCode) existingMeta.provider_account_id = subaccountCode;
        Object.assign(existingMeta, splitMarker);
        if (stripeAccountId) existingMeta.provider_account_id = stripeAccountId;
        // Square/Stripe payout: persist exact payout_accounts.id for rotation-safe verification
        if (payoutAccountId && !providerConnectionId) existingMeta.provider_connection_id = payoutAccountId;
        // M587: balance link mark, written before the link is returned (fails closed below).
        if (opts.balanceRequest) existingMeta.balance_request = true;
        const { error: identityError } = await supabase.from('payments').update({ metadata: existingMeta, payment_authority_version: 1 }).eq('id', paymentRecord.id);
        if (identityError) {
          // Identity persistence failed — do NOT return checkout URL
          // Mark for review so quarantine guard prevents duplicate provider transactions
          const { error: quarantineErr } = await supabase.from('payments').update({ gateway_status: 'review_required:identity_persist_failed' }).eq('id', paymentRecord.id);
          if (quarantineErr) {
            logger.error('[PAYMENT] Quarantine write also failed — checkout URL still suppressed');
          }
          logger.withContext({ op: 'payment.identity-persist', ...safeLogErrorContext(identityError) })
            .error('[PAYMENT] Failed to persist payment authority identity — checkout URL suppressed');
          return null;
        }
      }

      const appUrl = canonicalPublicOrigin();
      result.url = `${appUrl}/api/pay?ref=${encodePaymentId(paymentRecord.id)}`;
    }

    return result;
  } catch (error) {
    const err = error as Error;
    logger.withContext({ op: 'payment.init-threw', ...safeLogErrorContext(err) }).error('[PAYMENT] initializePayment THREW');
    (globalThis as Record<string, unknown>).__lastPaymentError = { message: err.message, stack: err.stack?.split('\n').slice(0, 6) };
    return null;
  }
}

export async function verifyPayment(
  supabase: SupabaseClient,
  reference: string,
  countryCode: CountryCode = 'NG',
): Promise<boolean> {
  const gateway = getPaymentGateway(countryCode);
  return gateway.verifyPayment(supabase, reference);
}

// Keep backward-compat aliases
export const initializePaystackPayment = initializePayment;
export const verifyPaystackPayment = (supabase: SupabaseClient, reference: string) =>
  verifyPayment(supabase, reference, 'NG');

export async function recordPlatformFee(
  supabase: SupabaseClient,
  opts: {
    businessId: string;
    bookingId?: string;
    orderId?: string;
    invoiceId?: string;
    reservationId?: string;
    transactionAmount: number;
    tier: SubscriptionTier;
    isInTrial: boolean;
  },
): Promise<void> {
  // Skip fee for direct_split businesses — gateway already collected the fee
  const { data: biz } = await supabase
    .from('businesses')
    .select('payout_mode, custom_fee_percentage, custom_fee_flat, country_code')
    .eq('id', opts.businessId)
    .single();
  if (biz?.payout_mode === 'direct_split') return;

  // Look up custom fee overrides for this business
  let overrides: { feePercentage?: number | null; feeFlat?: number | null } | undefined;
  if (biz && (biz.custom_fee_percentage != null || biz.custom_fee_flat != null)) {
    overrides = { feePercentage: biz.custom_fee_percentage, feeFlat: biz.custom_fee_flat };
  }
  const fee = await getPlatformFees(opts.transactionAmount, opts.tier, opts.isInTrial, overrides, biz?.country_code ?? null);

  await supabase.from('platform_fees').insert({
    business_id: opts.businessId,
    booking_id: opts.bookingId || null,
    order_id: opts.orderId || null,
    invoice_id: opts.invoiceId || null,
    reservation_id: opts.reservationId || null,
    transaction_amount: opts.transactionAmount,
    fee_percentage: fee.feePercentage,
    fee_flat: fee.feeFlat,
    fee_total: fee.feeTotal,
    tier: opts.tier,
    // The trial never waives the Waaiio fee (Owner 2026-11-08).
    waived: false,
  });
}
