import { validatePinnedTaxFee, type PinnedTaxFee } from '@/lib/payments/tax-authority';
import type { SupabaseClient } from '@supabase/supabase-js';
import * as Sentry from '@sentry/nextjs';
import { getPlatformFees } from '@/lib/getPlatformFees';
import type { SubscriptionTier } from '@/lib/constants';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { isSafeIdentifier } from '@/lib/redact';
import { markWaitlistConverted } from '@/lib/waitlist/auto-notify';
import type { FinalizationResult } from './authority';
import { resolveTrialStatus } from '@/lib/trial-status';
import { supersedeUnusedTransfers } from './stale-transfers';
import { computeResellerCommission } from '@/shared/reseller-money';
import { isPaystackProviderSplit } from './provider-split';
import { derivePaymentRouting } from '@/lib/payments/payment-routing';
import { applyOrderStockFirst } from './late-payment-stage2';
import type { LateRecordContext } from './late-payment-record';

interface PaymentRecord {
  id: string;
  amount: number;
  /**
   * #1760 S4a: the payment row's own business. Passed by the Payment Authority; read only by the
   * Scan to Pay branch below, so no other payment depends on it.
   */
  business_id?: string | null;
  booking_id: string | null;
  invoice_id: string | null;
  campaign_id: string | null;
  reservation_id?: string | null;
  order_id?: string | null;
  metadata?: Record<string, unknown> | null;
  gateway_fee?: number;
  gateway?: string; // M394: direct-transfer zero-fee path
  payment_authority_version?: number | null; // M394: durable provenance for direct zero-fee
  // #264: Fee policy fields (passed through from authority.ts for v1 payments)
  fee_policy_version?: number;
  config_version_id?: string;
  transaction_category?: string;
  fee_basis?: Record<string, unknown>;
  // Late payment part 2: the finalization claim and what a late record needs (online orders).
  claim_token?: string;
  late_context?: LateRecordContext;
}

/**
 * Shared post-verification pipeline for all payment gateways.
 * Returns FinalizationResult so the Payment Authority can determine
 * whether Stage 2 (business finalization) completed.
 *
 * CRITICAL effects must propagate failures.
 * NONCRITICAL effects (waitlist attribution) may log and continue.
 */
export async function processSuccessfulPayment(
  supabase: SupabaseClient,
  payment: PaymentRecord,
): Promise<FinalizationResult> {
  const criticalErrors: string[] = [];

  // Derive payment routing for is_direct_transfer on platform_fees rows.
  // V1 payments: from fee_basis. Legacy: from payment metadata (shared helper,
  // also used by the admin payment panel's route label).
  const paymentRouting = derivePaymentRouting(payment);

  // Paystack already paid the merchant's share: the gross must never enter the payout pool.
  const providerSplit = isPaystackProviderSplit(payment);

  // 1. Confirm booking (only if still pending — idempotent)
  if (payment.booking_id) {
    // #385: Persist the first successfully-finalized payment as the booking's
    // canonical payment identity. The NULL guard is the authority boundary:
    // later balance payments remain linked through payments.booking_id but can
    // never overwrite the original successful deposit/full payment.
    const { error: paymentLinkErr } = await supabase
      .from('bookings')
      .update({ payment_id: payment.id })
      .eq('id', payment.booking_id)
      .is('payment_id', null);

    if (paymentLinkErr) {
      criticalErrors.push('booking_payment_link_failed');
      logger.withContext({ op: 'process-success.booking-payment-link', ...safeLogErrorContext(paymentLinkErr) })
        .error('[PROCESS-SUCCESS] Booking canonical payment link failed');
    }

    // Confirm booking: pending → confirmed + deposit_status='paid'
    // For already-confirmed/in_progress/completed: ensure deposit_status='paid' only
    const { error: bookingErr } = await supabase
      .from('bookings')
      .update({
        deposit_status: 'paid',
        status: 'confirmed',
        confirmed_at: new Date().toISOString(),
      })
      .eq('id', payment.booking_id)
      .in('status', ['pending']);

    if (bookingErr) {
      criticalErrors.push('booking_confirmation_failed');
      logger.withContext({ op: 'process-success.booking', ...safeLogErrorContext(bookingErr) }).error('[PROCESS-SUCCESS] Booking confirmation DB error');
    }

    // Stage-2 postcondition: verify booking is in a legitimate paid state
    // before proceeding to fee/ticket consequences.
    const { data: bookingPost, error: postErr } = await supabase
      .from('bookings')
      .select('status, deposit_status, promo_code_id, metadata')
      .eq('id', payment.booking_id)
      .single();

    if (postErr || !bookingPost) {
      criticalErrors.push('booking_postcondition_missing');
      logger.error('[PROCESS-SUCCESS] Booking postcondition read failed for', payment.booking_id);
      // Cannot prove booking is in valid paid state — fail before fee/ticket
      return { criticalSuccess: false, errors: criticalErrors };
    } else if (bookingPost.status === 'cancelled') {
      criticalErrors.push('booking_cancelled_at_payment');
      logger.error('[PROCESS-SUCCESS] Booking cancelled before payment finalization', payment.booking_id);
      return { criticalSuccess: false, errors: criticalErrors };
    } else if (bookingPost.status === 'no_show') {
      criticalErrors.push('booking_no_show_at_payment');
      logger.error('[PROCESS-SUCCESS] Booking marked no-show at payment time', payment.booking_id);
      return { criticalSuccess: false, errors: criticalErrors };
    } else if (bookingPost.deposit_status !== 'paid') {
      // Ensure deposit_status is set for non-pending legitimate states only.
      // Guard: only repair confirmed/in_progress/completed (not cancelled/no_show).
      const { data: repairResult, error: repairErr } = await supabase.from('bookings')
        .update({ deposit_status: 'paid' })
        .eq('id', payment.booking_id)
        .in('status', ['confirmed', 'in_progress', 'completed'])
        .select('status, deposit_status')
        .single();
      if (repairErr || !repairResult) {
        criticalErrors.push('booking_deposit_repair_failed');
        logger.error('[PROCESS-SUCCESS] Booking deposit_status repair failed or no eligible row', payment.booking_id);
        return { criticalSuccess: false, errors: criticalErrors };
      }
      if (repairResult.deposit_status !== 'paid') {
        criticalErrors.push('booking_deposit_still_unpaid');
        logger.error('[PROCESS-SUCCESS] Booking deposit_status still not paid after repair', payment.booking_id);
        return { criticalSuccess: false, errors: criticalErrors };
      }
    }

    // Required booking promo consequences must complete before downstream effects.
    if (bookingPost.promo_code_id && bookingPost.metadata?.scheduling_authority_604) {
    const { data: promoResult, error: promoError } = await supabase.rpc('finalize_booking_promo_reservation', {
      p_booking_id: payment.booking_id, p_payment_id: payment.id,
    });
    if (promoError || promoResult?.finalized !== true) {
      criticalErrors.push('booking_promo_finalization_failed');
      return { criticalSuccess: false, errors: criticalErrors };
    }
    }

    try {
      await recordPlatformFee(supabase, {
        bookingId: payment.booking_id,
        paymentId: payment.id,
        paymentAmount: payment.amount,
        gatewayFee: payment.gateway_fee,
        paymentRouting,
        providerSplit,
        feePolicyVersion: payment.fee_policy_version,
        configVersionId: payment.config_version_id,
        transactionCategory: payment.transaction_category,
        feeBasis: payment.fee_basis,
      });
    } catch (feeErr) {
      criticalErrors.push('booking_platform_fee_failed');
      Sentry.captureException(feeErr, { tags: { type: 'platform_fee_failure', entity: 'booking' } });
      logger.withContext({ op: 'platform-fee.booking', ...safeLogErrorContext(feeErr) }).error('[PLATFORM-FEE] Failed to record fee for booking');
    }

    // NONCRITICAL: waitlist conversion tracking
    try {
      const { data: booking } = await supabase
        .from('bookings')
        .select('business_id, service_id, guest_phone')
        .eq('id', payment.booking_id)
        .single();

      if (booking?.guest_phone) {
        await markWaitlistConverted({
          supabase,
          businessId: booking.business_id,
          customerPhone: booking.guest_phone,
          serviceId: booking.service_id,
          bookingId: payment.booking_id,
        });
      }
    } catch (err) {
      // Noncritical — log but do not fail finalization
      logger.withContext({ op: 'process-success.waitlist-conversion', ...safeLogErrorContext(err) }).error('[PROCESS-SUCCESS] Waitlist conversion tracking error');
    }

    // CRITICAL: For paid ticket bookings, ensure inventory + canonical ticket rows (Stage 2)
    try {
      const { ensurePaidTicketState } = await import('./ticket-business-state');
      const ticketState = await ensurePaidTicketState(supabase, { paymentBookingId: payment.booking_id });
      if (ticketState.outcome === 'cancelled_followup_recorded' && ticketState.followupRecorded === true) {
        // Payment accounting still completes. Ticket fulfillment did NOT succeed:
        // its durable cancellation/manual follow-up is resolved by Stage 3.
        logger.info('[PROCESS-SUCCESS] Event cancellation follow-up recorded');
      } else if (!ticketState.success) {
        criticalErrors.push(`ticket_business_state_failed:${ticketState.error}`);
      }
    } catch (err) {
      criticalErrors.push('ticket_business_state_threw');
      logger.withContext({ op: 'process-success.ticket-state', ...safeLogErrorContext(err) }).error('[PROCESS-SUCCESS] Ticket business state error');
    }

    // CRITICAL: Exactly-once customer spend via durable payment-scoped marker.
    // Amount derived from payment row inside the RPC, not caller-supplied.
    // Only applied=true (fresh or already_applied replay) is acceptable.
    try {
      const { data: spendResult, error: spendErr } = await supabase.rpc('apply_payment_spend_once', {
        p_payment_id: payment.id,
      });
      if (spendErr) {
        criticalErrors.push('booking_spend_failed');
        logger.withContext({ op: 'process-success.booking-spend', ...safeLogErrorContext(spendErr) }).error('[PROCESS-SUCCESS] Booking spend RPC error');
      } else if (!spendResult || typeof spendResult.applied !== 'boolean') {
        criticalErrors.push('booking_spend_invalid_result');
        logger.error('[PROCESS-SUCCESS] Booking spend returned missing/malformed result');
      } else if (!spendResult.applied) {
        criticalErrors.push(`booking_spend_rejected:${spendResult.reason || 'unknown'}`);
        logger.error('[PROCESS-SUCCESS] Booking spend rejected:', spendResult.reason);
      }
      // applied=true (fresh or already_applied) is the only acceptable outcome
    } catch (spendThrow) {
      criticalErrors.push('booking_spend_threw');
      logger.withContext({ op: 'process-success.booking-spend', ...safeLogErrorContext(spendThrow) }).error('[PROCESS-SUCCESS] Booking spend threw');
    }
  }

  // 2. Process invoice payment
  if (payment.invoice_id) {
    try {
      await processInvoicePayment(supabase, payment.invoice_id, payment.id, payment.amount, payment.gateway_fee, {
        feePolicyVersion: payment.fee_policy_version, configVersionId: payment.config_version_id,
        transactionCategory: payment.transaction_category, feeBasis: payment.fee_basis,
        paymentRouting,
        providerSplit,
      });
    } catch (err) {
      criticalErrors.push('invoice_payment_failed');
      logger.withContext({ op: 'process-success.invoice', ...safeLogErrorContext(err) }).error('[PROCESS-SUCCESS] Invoice payment error');
    }
  }

  // 3. Process campaign donation
  if (payment.campaign_id) {
    try {
      await processCampaignDonation(supabase, payment.id, payment.campaign_id, payment.amount, payment.gateway_fee, {
        feePolicyVersion: payment.fee_policy_version, configVersionId: payment.config_version_id,
        transactionCategory: payment.transaction_category, feeBasis: payment.fee_basis,
        paymentRouting,
        providerSplit,
      });
    } catch (err) {
      criticalErrors.push('campaign_donation_failed');
      logger.withContext({ op: 'process-success.campaign', ...safeLogErrorContext(err) }).error('[PROCESS-SUCCESS] Campaign donation error');
    }
  }

  // 4. Confirm order + stock decrement (exactly-once via apply_order_stock_once)
  // apply_order_stock_once now also confirms order status (pending → confirmed)
  // inside the same FOR UPDATE lock, creating a real serialization contract with
  // cancel_stale_order_atomic. The order status update was previously a separate
  // unprotected call that could race with cleanup.
  const orderId = payment.order_id || (payment.metadata?.order_id as string) || null;
  if (orderId) {
    // R4-B2: Durable direct order bank transfer → zero-fee analytics (requires authority version)
    const payMeta = (payment.metadata || {}) as Record<string, unknown>;
    const isDirectOrderTransfer = payment.gateway === 'direct' && !!orderId
      && payMeta._direct_transfer === true
      && payment.payment_authority_version != null;
    if (!isDirectOrderTransfer) {
      // Late payment part 2 (S15): stock first. The fee and every later effect run only
      // when the stock step applied this payment to its order (fresh or already).
      const stock = await applyOrderStockFirst(supabase, payment, orderId);
      if (stock.stop) return stock.stop;
      // A balance payment on a live order (P7) is a sale too: it keeps its own fee row
      // (per-payment fee, Owner 2026-12-04, #1261 / M586; confirmed for L2 by the Owner on
      // 2026-12-09, "Yes, fee on each payment"). This supersedes r6.1 S15's "fee only if stock
      // applied" for balances, because stock never applies to a balance payment.
      if (stock.applied || stock.balance) {
        try {
          await recordPlatformFee(supabase, {
            orderId, paymentId: payment.id, paymentAmount: payment.amount, gatewayFee: payment.gateway_fee,
            paymentRouting,
            providerSplit,
            feePolicyVersion: payment.fee_policy_version, configVersionId: payment.config_version_id,
            transactionCategory: payment.transaction_category, feeBasis: payment.fee_basis,
          });
        } catch (feeErr) {
          criticalErrors.push('order_platform_fee_failed');
          logger.withContext({ op: 'platform-fee.order', ...safeLogErrorContext(feeErr) }).error('[PLATFORM-FEE] Failed to record fee for order');
        }
      }
      if (!stock.applied) {
        // A balance payment on a live order: today's result and later effects.
        criticalErrors.push(`order_stock_semantic_failure:${stock.reason}`);
      }
    } else try {
      // Direct bank transfer: unchanged (zero-fee row, then stock).
      try {
        const { data: orderForFee } = await supabase
          .from('orders').select('business_id').eq('id', orderId).single();
        const feeBizId = orderForFee?.business_id;
        if (!feeBizId) {
          criticalErrors.push('direct_transfer_fee_no_business');
          logger.error('[PLATFORM-FEE] Direct transfer fee: cannot resolve business for order', orderId);
        } else {
          const { data: feeBiz } = await supabase
            .from('businesses').select('subscription_tier').eq('id', feeBizId).single();
          const { error: directFeeErr } = await supabase.from('platform_fees').insert({
            business_id: feeBizId,
            payment_id: payment.id,
            order_id: orderId,
            transaction_amount: payment.amount,
            fee_percentage: 0, fee_flat: 0, fee_total: 0, gateway_fee: 0,
            tier: (feeBiz?.subscription_tier || 'free') as string,
            is_direct_transfer: true,
          });
          // R4-B2: Verify fee row on both fresh insert and 23505 replay
          const verifyFeeRow = async () => {
            const { data: feeRow, error: verifyErr } = await supabase.from('platform_fees')
              .select('payment_id, order_id, business_id, transaction_amount, fee_percentage, fee_flat, fee_total, gateway_fee, is_direct_transfer')
              .eq('payment_id', payment.id).single();
            if (verifyErr || !feeRow) {
              criticalErrors.push('direct_transfer_fee_verify_failed');
              logger.error('[PLATFORM-FEE] Direct transfer fee: cannot verify row', { paymentId: payment.id, verifyErr });
              return;
            }
            if (feeRow.order_id !== orderId || feeRow.business_id !== feeBizId
                || feeRow.transaction_amount !== payment.amount
                || feeRow.fee_percentage !== 0 || feeRow.fee_flat !== 0
                || feeRow.fee_total !== 0 || feeRow.gateway_fee !== 0
                || !feeRow.is_direct_transfer) {
              criticalErrors.push('direct_transfer_fee_mismatch');
              logger.error('[PLATFORM-FEE] Direct transfer fee: row does not match expected values', { paymentId: payment.id, feeRow });
            }
          };
          if (directFeeErr) {
            if (directFeeErr.code === '23505') {
              // Idempotent replay — verify existing row is correct
              await verifyFeeRow();
            } else {
              criticalErrors.push('direct_transfer_fee_failed');
              logger.withContext({ op: 'platform-fee.direct-order', ...safeLogErrorContext(directFeeErr) }).error('[PLATFORM-FEE] Failed to record direct transfer fee');
            }
          } else {
            // Fresh insert — verify it was written correctly
            await verifyFeeRow();
          }
        }
      } catch (directFeeThrow) {
        criticalErrors.push('direct_transfer_fee_threw');
        logger.withContext({ op: 'platform-fee.direct-order', ...safeLogErrorContext(directFeeThrow) }).error('[PLATFORM-FEE] Direct transfer fee threw');
      }

      // Stock decrement + order confirmation: exactly-once via durable marker (crash-gap safe).
      // This is the SOLE authority for order pending→confirmed transition.
      // Serialized with cancel_stale_order_atomic via FOR UPDATE on order row.
      const { data: stockResult, error: stockErr } = await supabase.rpc('apply_order_stock_once', {
        p_order_id: orderId, p_payment_id: payment.id,
      });
      if (stockErr) {
        criticalErrors.push('order_stock_failed');
        logger.withContext({ op: 'process-success.stock', ...safeLogErrorContext(stockErr) }).error('[PROCESS-SUCCESS] apply_order_stock_once RPC error');
      } else if (!stockResult?.applied) {
        // Semantic failure (e.g. order_not_found, payment/order mismatch)
        criticalErrors.push(`order_stock_semantic_failure:${stockResult?.reason || 'unknown'}`);
        logger.error('[PROCESS-SUCCESS] apply_order_stock_once returned applied=false:', stockResult?.reason);
      } else if (stockResult.already_applied) {
        logger.info('[PROCESS-SUCCESS] Order stock already applied for payment ' + payment.id);
      }
    } catch (err) {
      criticalErrors.push('order_finalization_threw');
      logger.withContext({ op: 'process-success.order-confirmation', ...safeLogErrorContext(err) }).error('[PROCESS-SUCCESS] Order confirmation error');
      Sentry.captureException(err, { tags: { component: 'process-success', operation: 'order-confirmation' } });
    }

    // ACC-008: Finalize promo reservation on authoritative payment success.
    // Per-order state (reserved → finalized) via promo_reservations table.
    // CRITICAL: promo capacity accuracy depends on this transition.
    try {
      const { data: promoResult, error: promoErr } = await supabase.rpc('finalize_promo_reservation', { p_order_id: orderId });
      if (promoErr) {
        criticalErrors.push('promo_finalization_failed');
        logger.withContext({ op: 'process-success.promo-finalize', ...safeLogErrorContext(promoErr) }).error('[PROCESS-SUCCESS] Promo finalization RPC error');
      } else if (promoResult) {
        // Inspect semantic result for promo-using orders
        const reason = promoResult.reason as string | undefined;
        if (reason === 'no_reservation') {
          // Order had no promo — valid no-op, not an error
        } else if (reason === 'order_not_confirmed') {
          // Order not yet confirmed — should not happen in Stage 2, flag as critical
          criticalErrors.push('promo_finalization_order_not_confirmed');
          logger.error('[PROCESS-SUCCESS] Promo finalization rejected: order not confirmed for', orderId);
        } else if (reason === 'already_released') {
          // Reservation was released (cancellation raced payment) — critical for promo-using orders
          criticalErrors.push('promo_reservation_already_released');
          logger.error('[PROCESS-SUCCESS] Promo reservation already released for', orderId);
        }
      }
    } catch (promoThrow) {
      criticalErrors.push('promo_finalization_threw');
      logger.withContext({ op: 'process-success.promo-finalize', ...safeLogErrorContext(promoThrow) }).error('[PROCESS-SUCCESS] Promo finalization threw');
    }

    // Referral conversion: pending → converted. Critical — conversion is a required
    // payment-success consequence. Idempotent via status='pending' guard (replay-safe).
    try {
      const { data: orderForRef, error: refLoadErr } = await supabase
        .from('orders').select('referral_id, delivery_phone').eq('id', orderId).single();
      if (refLoadErr) {
        criticalErrors.push('referral_order_load_failed');
        logger.withContext({ op: 'process-success.referral-load', ...safeLogErrorContext(refLoadErr) }).error('[PROCESS-SUCCESS] Referral order load failed');
      } else if (orderForRef?.referral_id) {
        const { error: refUpdateErr } = await supabase.from('referrals')
          .update({ status: 'converted', referee_phone: orderForRef.delivery_phone, updated_at: new Date().toISOString() })
          .eq('id', orderForRef.referral_id)
          .eq('status', 'pending');
        if (refUpdateErr) {
          criticalErrors.push('referral_conversion_failed');
          logger.withContext({ op: 'process-success.referral-convert', ...safeLogErrorContext(refUpdateErr) }).error('[PROCESS-SUCCESS] Referral conversion update failed');
        }
      }
    } catch (refErr) {
      criticalErrors.push('referral_conversion_threw');
      logger.withContext({ op: 'process-success.referral-convert', ...safeLogErrorContext(refErr) }).error('[PROCESS-SUCCESS] Referral conversion threw');
    }

    // Customer spend: exactly-once via apply_customer_spend_once RPC.
    // Uses order_spend_applications(order_id UNIQUE) as durable marker.
    // CRITICAL: financial accuracy of customer spend tracking.
    // spendFresh: this run is the one that first applied the order's spend (exactly one run).
    let spendFresh = false;
    try {
      // M609: a customer's spend at the shop is the goods only; the delivery part is Waaiio's.
      const { data: wdPay, error: wdPayErr } = await supabase.from('payments')
        .select('waaiio_delivery_amount').eq('id', payment.id).single();
      if (wdPayErr) throw new Error('Payment delivery part unavailable');
      const { goodsAmount } = await import('@/lib/waaiio-delivery/payment');
      const { data: spendResult, error: spendErr } = await supabase.rpc('apply_customer_spend_once', {
        p_order_id: orderId,
        p_payment_id: payment.id,
        p_amount: goodsAmount(Number(payment.amount), wdPay?.waaiio_delivery_amount == null ? null : Number(wdPay.waaiio_delivery_amount)),
      });
      if (spendErr) {
        criticalErrors.push('customer_spend_failed');
        logger.withContext({ op: 'process-success.customer-spend', ...safeLogErrorContext(spendErr) }).error('[PROCESS-SUCCESS] Customer spend RPC error');
      } else {
        spendFresh = spendResult?.applied === true && spendResult?.already_applied === false;
        // Sequences "After Payment": once per order (see enrollAfterPaymentOnce). Non-critical.
        // Own try: an automation failure must never be counted as a spend failure.
        try {
          const { enrollAfterPaymentOnce } = await import('@/lib/bot/automation/after-payment');
          await enrollAfterPaymentOnce(supabase, orderId, spendResult);
        } catch (seqErr) {
          logger.withContext({ op: 'process-success.after-payment-sequence', ...safeLogErrorContext(seqErr) })
            .error('[PROCESS-SUCCESS] after_payment sequence error (non-critical)');
        }
      }
    } catch (spendThrow) {
      criticalErrors.push('customer_spend_threw');
      logger.withContext({ op: 'process-success.customer-spend', ...safeLogErrorContext(spendThrow) }).error('[PROCESS-SUCCESS] Customer spend threw');
    }

    // ACC-008: Fire payment_received automation from canonical Stage 2.
    // This is the single authority — fires identically for webhook and "I've Paid".
    // Non-critical: automation failure should not block payment finalization.
    try {
      const { data: orderForAutomation } = await supabase
        .from('orders').select('business_id, delivery_phone, reference_code, total_amount').eq('id', orderId).single();
      if (orderForAutomation?.business_id) {
        const { evaluateRules } = await import('@/lib/bot/automation/rules-engine');
        // Customer messages go out once per order: only from the run that first applied the
        // spend, through the proactive sender (STOP opt-out + 24-hour window, both fail closed).
        // Other runs (replay, "I've Paid" after the webhook) send nothing.
        const noopSend = async () => {};
        const { proactiveRuleSender } = await import('@/lib/bot/automation/proactive-sender');
        const sendMessage = spendFresh ? proactiveRuleSender(supabase, orderForAutomation.business_id) : noopSend;
        await evaluateRules(supabase, orderForAutomation.business_id, 'payment_received', {
          customer_phone: orderForAutomation.delivery_phone,
          reference_code: orderForAutomation.reference_code,
          reference_id: orderId,
          total_amount: orderForAutomation.total_amount || 0,
          service_type: 'order',
        }, sendMessage);
      }
    } catch (autoErr) {
      logger.withContext({ op: 'process-success.payment-received-automation', ...safeLogErrorContext(autoErr) })
        .error('[PROCESS-SUCCESS] payment_received automation error (non-critical)');
    }
  }

  // 5. Confirm reservation (atomic RPC — M400)
  if (payment.reservation_id) {
    try {
      const { data: resAtomicResult, error: resAtomicErr } = await supabase.rpc('confirm_reservation_payment_atomic', {
        p_reservation_id: payment.reservation_id,
        p_payment_id: payment.id,
      });

      if (resAtomicErr) {
        criticalErrors.push('reservation_confirmation_rpc_failed');
        logger.withContext({ op: 'process-success.reservation-atomic', ...safeLogErrorContext(resAtomicErr) }).error('[PROCESS-SUCCESS] Reservation atomic RPC error');
        return { criticalSuccess: false, errors: criticalErrors };
      }

      if (!resAtomicResult?.confirmed) {
        const reason = resAtomicResult?.reason || 'unknown';
        if (reason === 'reservation_cancelled') {
          criticalErrors.push('reservation_cancelled_at_payment');
          logger.error('[PROCESS-SUCCESS] Reservation cancelled before payment finalization', payment.reservation_id);
          return { criticalSuccess: false, errors: criticalErrors };
        }
        if (reason === 'payment_conflict') {
          criticalErrors.push('reservation_payment_conflict');
          logger.error('[PROCESS-SUCCESS] Reservation payment conflict', payment.reservation_id);
          return { criticalSuccess: false, errors: criticalErrors };
        }
        criticalErrors.push(`reservation_confirmation_rejected:${reason}`);
        logger.error('[PROCESS-SUCCESS] Reservation atomic confirmation rejected:', reason);
        return { criticalSuccess: false, errors: criticalErrors };
      }

      try {
        await recordPlatformFee(supabase, {
          reservationId: payment.reservation_id,
          paymentId: payment.id,
          paymentAmount: payment.amount,
          gatewayFee: payment.gateway_fee,
          paymentRouting,
          providerSplit,
          feePolicyVersion: payment.fee_policy_version, configVersionId: payment.config_version_id,
          transactionCategory: payment.transaction_category, feeBasis: payment.fee_basis,
        });
      } catch (feeErr) {
        criticalErrors.push('reservation_platform_fee_failed');
        logger.withContext({ op: 'platform-fee.reservation', ...safeLogErrorContext(feeErr) }).error('[PLATFORM-FEE] Failed to record fee for reservation');
      }
    } catch (err) {
      criticalErrors.push('reservation_finalization_threw');
      logger.withContext({ op: 'process-success.reservation-confirmation', ...safeLogErrorContext(err) }).error('[PROCESS-SUCCESS] Reservation confirmation error');
      Sentry.captureException(err, { tags: { component: 'process-success', operation: 'reservation-confirmation' } });
    }

    // CRITICAL: Exactly-once customer spend for reservation (same RPC, derives source from payment)
    try {
      const { data: spendResult, error: spendErr } = await supabase.rpc('apply_payment_spend_once', {
        p_payment_id: payment.id,
      });
      if (spendErr) {
        criticalErrors.push('reservation_spend_failed');
        logger.withContext({ op: 'process-success.reservation-spend', ...safeLogErrorContext(spendErr) }).error('[PROCESS-SUCCESS] Reservation spend RPC error');
      } else if (!spendResult || typeof spendResult.applied !== 'boolean') {
        criticalErrors.push('reservation_spend_invalid_result');
        logger.error('[PROCESS-SUCCESS] Reservation spend returned missing/malformed result');
      } else if (!spendResult.applied) {
        criticalErrors.push(`reservation_spend_rejected:${spendResult.reason || 'unknown'}`);
        logger.error('[PROCESS-SUCCESS] Reservation spend rejected:', spendResult.reason);
      }
    } catch (spendThrow) {
      criticalErrors.push('reservation_spend_threw');
      logger.withContext({ op: 'process-success.reservation-spend', ...safeLogErrorContext(spendThrow) }).error('[PROCESS-SUCCESS] Reservation spend threw');
    }
  }

  // 6. Scan to Pay (#1760 S4b-d): a payment made through a payment link has no booking, order,
  // invoice, reservation or campaign, so none of the branches above records its fee. It gets
  // exactly one fee row through the same writer as orders and reservations, with the payment
  // row's own business. A missing business is a critical error, never a silent skip (the writer
  // would otherwise return without a row).
  if (isScanToPayPayment(payment, orderId)) {
    if (!payment.business_id) {
      criticalErrors.push('scan_to_pay_business_missing');
      logger.withContext({ op: 'platform-fee.scan-to-pay', paymentId: payment.id })
        .error('[PLATFORM-FEE] Scan to Pay payment has no business — fee not recorded');
    } else {
      try {
        await recordPlatformFee(supabase, {
          businessId: payment.business_id,
          paymentId: payment.id,
          paymentAmount: payment.amount,
          gatewayFee: payment.gateway_fee,
          paymentRouting,
          providerSplit,
          feePolicyVersion: payment.fee_policy_version, configVersionId: payment.config_version_id,
          transactionCategory: payment.transaction_category, feeBasis: payment.fee_basis,
        });
      } catch (feeErr) {
        criticalErrors.push('scan_to_pay_platform_fee_failed');
        logger.withContext({ op: 'platform-fee.scan-to-pay', ...safeLogErrorContext(feeErr) })
          .error('[PLATFORM-FEE] Failed to record fee for Scan to Pay payment');
      }
    }
  }

  // NONCRITICAL: close the unused bank-transfer offer now that this payment won
  // (orders already do this in apply_order_stock_once). Transfers with a receipt stay.
  if (criticalErrors.length === 0 && (payment.booking_id || payment.reservation_id || payment.invoice_id)) {
    try {
      await supersedeUnusedTransfers(supabase, payment);
    } catch (err) {
      logger.withContext({ op: 'process-success.supersede-transfers', ...safeLogErrorContext(err) }).error('[PROCESS-SUCCESS] Closing unused bank transfer failed');
    }
  }

  // Emit structured finalization outcome.
  // NOTE: This function runs AFTER the payment provider has already confirmed success.
  // The payment itself succeeded. A failure here means business finalization failed,
  // NOT that the payment failed. Use distinct event names to avoid confusion.
  try {
    const eventName = criticalErrors.length === 0 ? 'payment.completed' : 'payment.finalization_failed';
    logger.withContext({ op: eventName, paymentId: payment.id }).info(`[EVENT] ${eventName}`);
  } catch { /* instrumentation must never fail payment processing */ }

  return {
    criticalSuccess: criticalErrors.length === 0,
    errors: criticalErrors.length > 0 ? criticalErrors : undefined,
  };
}

/**
 * #1760: a Scan to Pay payment — linked to a payment link and to no booking, order (column or
 * metadata), invoice, reservation or campaign. Only `app/api/pay-link/pay` writes
 * `metadata.payment_link_id`.
 */
function isScanToPayPayment(payment: PaymentRecord, orderId: string | null): boolean {
  const linkId = payment.metadata?.payment_link_id;
  return typeof linkId === 'string' && linkId.length > 0
    && !payment.booking_id && !payment.invoice_id && !payment.campaign_id
    && !payment.reservation_id && !orderId;
}

/**
 * Confirm a booking's payment status. Idempotent — only updates if still pending.
 */
export async function confirmBookingPayment(
  supabase: SupabaseClient,
  bookingId: string,
): Promise<void> {
  await supabase
    .from('bookings')
    .update({
      deposit_status: 'paid',
      status: 'confirmed',
      confirmed_at: new Date().toISOString(),
    })
    .eq('id', bookingId)
    .in('status', ['pending']);
}

/**
 * A fee insert error counts as "already recorded" only when this same payment
 * already has its fee row: a unique violation on the payment-level key (M310).
 * Bookings, orders and stays can take several payments (deposit, then balance),
 * so any other error, including any other unique violation, is a real failure.
 * PostgREST reports the constraint name only in the message.
 */
function isSamePaymentFeeReplay(err: { code?: string; message?: string }): boolean {
  return err.code === '23505' && (err.message ?? '').includes('idx_platform_fees_payment_unique');
}

/**
 * Record platform fee for a transaction.
 * Looks up business tier, checks payout_mode, calculates fee, inserts record.
 * Skips for direct_split businesses (gateway already collected the fee).
 *
 * For fee_policy_version >= 1 payments: uses pinned config snapshot + immutable
 * fee_basis from the payment row. Never reads current business state for fee calculation.
 *
 * For fee_policy_version = 0 (legacy): uses live loadPlatformSettings + current business state.
 */
export async function recordPlatformFee(
  supabase: SupabaseClient,
  opts: {
    bookingId?: string;
    invoiceId?: string;
    campaignId?: string;
    orderId?: string;
    reservationId?: string;
    businessId?: string;
    paymentId?: string;
    paymentAmount: number;
    gatewayFee?: number;
    // Payment routing — determines is_direct_transfer on the platform_fees row.
    // BYO/connect payments are direct transfers (gross never in payout pool).
    paymentRouting?: 'platform' | 'byo' | 'connect';
    // Paystack split this payment to the merchant: also a direct transfer.
    providerSplit?: boolean;
    // #264: v1 fee-policy fields (passed from authority.ts for pinned payments)
    feePolicyVersion?: number;
    configVersionId?: string;
    transactionCategory?: string;
    feeBasis?: Record<string, unknown>;
  },
): Promise<void> {
  let businessId = opts.businessId;
  // Use actual payment amount as transaction_amount (the money collected by THIS payment).
  // M609 WD-M3: for a Waaiio Delivery payment it becomes the goods part only (set below).
  let transactionAmount = opts.paymentAmount;
  let gatewayFee = opts.gatewayFee;

  // Resolve business_id from the entity if not provided
  if (opts.bookingId && !businessId) {
    const { data: booking } = await supabase
      .from('bookings')
      .select('business_id')
      .eq('id', opts.bookingId)
      .single();
    if (!booking?.business_id) return;
    businessId = booking.business_id;
  }

  if (opts.orderId && !businessId) {
    const { data: order } = await supabase
      .from('orders')
      .select('business_id')
      .eq('id', opts.orderId)
      .single();
    if (!order?.business_id) return;
    businessId = order.business_id;
  }

  if (opts.invoiceId && !businessId) {
    const { data: invoice } = await supabase
      .from('invoices')
      .select('business_id')
      .eq('id', opts.invoiceId)
      .single();
    if (!invoice?.business_id) return;
    businessId = invoice.business_id;
  }

  if (opts.reservationId && !businessId) {
    const { data: reservation } = await supabase
      .from('reservations')
      .select('business_id')
      .eq('id', opts.reservationId)
      .single();
    if (!reservation?.business_id) return;
    businessId = reservation.business_id;
  }

  if (!businessId) return;

  let pinnedTaxFee: PinnedTaxFee | null = null;
  if (opts.paymentId) {
    const { data: authority, error } = await supabase.from('payments')
      .select('business_id,amount,currency,tax_allocation,tax_fee_basis').eq('id', opts.paymentId).single();
    if (error || !authority) throw new Error('Payment fee authority unavailable');
    if (authority.tax_allocation) {
      if (authority.business_id !== businessId || Number(authority.amount) !== transactionAmount) throw new Error('Tax fee payment identity mismatch');
      pinnedTaxFee = validatePinnedTaxFee(authority.tax_fee_basis, transactionAmount, authority.currency);
    }
  }

  // ── M609 Waaiio Delivery (WD-M3, WD-M5, WD-M6 Q6 = A, WD-M9) ──
  // The delivery part is Waaiio's money: the ledger row is written (and the delivery record locked) first; the
  // merchant's fee row then records only the goods amount and the goods share of the provider's verified fee.
  if (opts.paymentId && opts.orderId) {
    const delivery = await recordDeliveryCollected(supabase, opts.paymentId, opts.orderId, transactionAmount, opts.feeBasis);
    if (delivery) {
      if (pinnedTaxFee) throw new Error('Waaiio Delivery payment cannot carry a tax fee');
      transactionAmount = delivery.goodsAmount;
      gatewayFee = delivery.goodsGatewayFee ?? undefined;
    }
  }

  // ── 6a: the payment fee passed on to the customer (#1598@r2, F4; S1, S4) ──
  // THE line that can lose a shop its money, so it is written out rather than left implicit.
  //
  // `transactionAmount` is read by two different things below: the fee CALCULATION, and the
  // `transaction_amount` column. Where a customer paid the payment fee on top, those two want
  // different figures:
  //
  //   - the calculation must use the SALE price, because Waaiio's fee is charged on the sale and
  //     never on the line the customer paid to cover the fee (F4, Owner Q13);
  //   - the column must stay the WHOLE amount charged, because a shop's payout is the sum of
  //     `transaction_amount` minus its fees (`M662:111`). Lower it and the line the customer paid
  //     never reaches the shop — it stays with Waaiio.
  //
  // So this slice deliberately does NOT reuse the delivery assignment a few lines above, which
  // lowers `transactionAmount` itself: delivery money IS Waaiio's, and this money is the shop's.
  // One variable each, and the test that pins it mutates this line to prove it.
  let feeCalcAmount = transactionAmount;
  let customerFeeLine = Number((opts.feeBasis as Record<string, unknown> | undefined)
    ?.customer_fee_amount ?? 0);
  if (!(customerFeeLine > 0)) customerFeeLine = 0;
  // A legacy (v0) payment carries no basis to read it from. No v0 payment can carry a line today —
  // the writer refuses anything but v1 — but the figure is authoritative on the row, not in the
  // caller's arguments, so a v0 payment is asked about its own row rather than assumed to be bare.
  if (customerFeeLine === 0 && opts.paymentId
      && !(opts.feePolicyVersion != null && opts.feePolicyVersion >= 1)) {
    const { data: feeRow } = await supabase
      .from('payments').select('customer_fee_amount').eq('id', opts.paymentId).maybeSingle();
    const stored = Number(feeRow?.customer_fee_amount ?? 0);
    if (stored > 0) customerFeeLine = stored;
  }
  if (customerFeeLine > 0 && customerFeeLine < transactionAmount) {
    feeCalcAmount = Math.round((transactionAmount - customerFeeLine) * 100) / 100;
  }

  // ── #264: V1 fee-policy pinned path ──
  // Branch on fee_policy_version FIRST. If v1, require all authority fields or fail closed.
  // Never downgrade to legacy — a v1 payment with missing authority is corrupt, not legacy.
  if (opts.feePolicyVersion != null && opts.feePolicyVersion >= 1) {
    if (!opts.configVersionId || !opts.feeBasis || !opts.transactionCategory) {
      const missing = [
        !opts.configVersionId && 'configVersionId',
        !opts.feeBasis && 'feeBasis',
        !opts.transactionCategory && 'transactionCategory',
      ].filter(Boolean).join(', ');
      logger.error('[PLATFORM-FEE] V1 payment missing required authority fields — fail closed', {
        paymentId: opts.paymentId, missing,
      });
      throw new Error(`V1 fee policy: missing authority fields (${missing}) — cannot record fee`);
    }
    const { calculateFee, validateV1Snapshot } = await import('@/lib/payments/calculateFee');
    const feeBasis = opts.feeBasis as { payment_routing: 'platform' | 'byo' | 'connect'; tier: string; is_in_trial: boolean; custom_fee_percentage: number | null; custom_fee_flat: number | null; country?: string | null };

    // Load pinned config snapshot
    const { data: configRow } = await supabase
      .from('platform_config_versions')
      .select('config_snapshot')
      .eq('id', opts.configVersionId)
      .single();

    if (!configRow?.config_snapshot) {
      logger.error('[PLATFORM-FEE] V1 pinned config snapshot not found', { configVersionId: opts.configVersionId, paymentId: opts.paymentId });
      throw new Error('V1 fee policy: pinned config snapshot not found — cannot record fee');
    }

    const snapshot = configRow.config_snapshot as Record<string, unknown>;
    const validationErr = validateV1Snapshot(snapshot as Parameters<typeof validateV1Snapshot>[0], feeBasis.tier as Parameters<typeof validateV1Snapshot>[1]);
    if (validationErr) {
      logger.error('[PLATFORM-FEE] V1 snapshot validation failed', { error: validationErr, paymentId: opts.paymentId });
      throw new Error(`V1 fee policy: snapshot validation failed — ${validationErr}`);
    }

    // Check payout_mode (still need business lookup for this + reseller)
    const { data: business } = await supabase
      .from('businesses')
      .select('payout_mode, reseller_id')
      .eq('id', businessId)
      .single();
    if (!business) return;
    if (business.payout_mode === 'direct_split') return;

    const { feePercentage, feeFlat, feeTotal } = pinnedTaxFee ?? calculateFee(
      feeCalcAmount,
      feeBasis as Parameters<typeof calculateFee>[1],
      opts.transactionCategory || null,
      snapshot as Parameters<typeof calculateFee>[3],
    );

    // Reseller commission
    let resellerId: string | null = business.reseller_id || null;
    let resellerCommission = 0;
    if (resellerId && feeTotal > 0) {
      const { data: reseller } = await supabase
        .from('resellers')
        .select('id, commission_percentage, status')
        .eq('id', resellerId)
        .maybeSingle();
      if (reseller && reseller.status === 'active' && reseller.commission_percentage > 0) {
        resellerCommission = computeResellerCommission(feeTotal, reseller.commission_percentage);
      } else {
        resellerId = null;
      }
    }

    const v1IsDirectTransfer = feeBasis.payment_routing === 'byo' || feeBasis.payment_routing === 'connect' || opts.providerSplit === true;

    const { error: feeErr } = await supabase.from('platform_fees').insert({
      business_id: businessId,
      payment_id: opts.paymentId || null,
      booking_id: opts.bookingId || null,
      invoice_id: opts.invoiceId || null,
      campaign_id: opts.campaignId || null,
      reservation_id: opts.reservationId || null,
      order_id: opts.orderId || null,
      transaction_amount: transactionAmount,
      fee_percentage: feePercentage,
      fee_flat: feeFlat,
      fee_total: feeTotal,
      gateway_fee: gatewayFee || 0,
      tier: feeBasis.tier,
      reseller_id: resellerId,
      reseller_commission: resellerCommission,
      is_direct_transfer: v1IsDirectTransfer,
    });
    if (feeErr) {
      if (!isSamePaymentFeeReplay(feeErr)) {
        Sentry.captureException(new Error(`V1 platform fee insert error: ${feeErr.message}`));
        throw new Error(`V1 platform fee insert failed: ${feeErr.message}`);
      }
    }
    return; // V1 path complete — do not fall through to legacy
  }

  // ── Legacy (v0) path — unchanged behavior ──

  const { data: business } = await supabase
    .from('businesses')
    .select('subscription_tier, trial_ends_at, payout_mode, custom_fee_percentage, custom_fee_flat, reseller_id, country_code')
    .eq('id', businessId)
    .single();

  if (!business) return;
  if (business.payout_mode === 'direct_split') return;

  const tier = (pinnedTaxFee?.tier || business.subscription_tier || 'free') as SubscriptionTier;
  const isInTrial = await resolveTrialStatus(supabase, businessId, tier);

  const { feePercentage, feeFlat, feeTotal } = pinnedTaxFee ?? await getPlatformFees(feeCalcAmount, tier, isInTrial, {
    feePercentage: business.custom_fee_percentage != null ? Number(business.custom_fee_percentage) : null,
    feeFlat: business.custom_fee_flat != null ? Number(business.custom_fee_flat) : null,
  }, business.country_code ?? null);

  // Calculate reseller commission if this business belongs to a reseller
  let resellerId: string | null = business.reseller_id || null;
  let resellerCommission = 0;

  if (resellerId && feeTotal > 0) {
    const { data: reseller } = await supabase
      .from('resellers')
      .select('id, commission_percentage, status')
      .eq('id', resellerId)
      .maybeSingle();

    if (reseller && reseller.status === 'active' && reseller.commission_percentage > 0) {
      // Cent-rounded and capped at the fee (#1108 follow-up; Owner 2026-11-18)
      resellerCommission = computeResellerCommission(feeTotal, reseller.commission_percentage);
    } else {
      // Don't assign commission to suspended resellers
      resellerId = null;
    }
  }

  const legacyIsDirectTransfer = opts.paymentRouting === 'byo' || opts.paymentRouting === 'connect' || opts.providerSplit === true;

  // Insert fee — log but don't throw on duplicate (webhook + "I've Paid" race)
  const { error: feeErr } = await supabase.from('platform_fees').insert({
    business_id: businessId,
    payment_id: opts.paymentId || null,
    booking_id: opts.bookingId || null,
    invoice_id: opts.invoiceId || null,
    campaign_id: opts.campaignId || null,
    reservation_id: opts.reservationId || null,
    order_id: opts.orderId || null,
    transaction_amount: transactionAmount,
    fee_percentage: feePercentage,
    fee_flat: feeFlat,
    fee_total: feeTotal,
    gateway_fee: gatewayFee || 0,
    tier,
    reseller_id: resellerId,
    reseller_commission: resellerCommission,
    is_direct_transfer: legacyIsDirectTransfer,
  });
  if (feeErr) {
    const isDuplicate = isSamePaymentFeeReplay(feeErr);
    logger.withContext({ op: 'platform-fee.insert', ...(typeof feeErr?.code === 'string' && isSafeIdentifier(feeErr.code) ? { errorCode: feeErr.code } : {}) }).error('[PLATFORM-FEE] Insert error (possible duplicate)');
    if (!isDuplicate) {
      Sentry.captureException(new Error(`Platform fee insert error: ${feeErr.message}`), {
        tags: { component: 'process-success', operation: 'platform-fee' },
        extra: { businessId, bookingId: opts.bookingId, invoiceId: opts.invoiceId },
      });
      // Throw on non-duplicate errors so callers can track critical failure
      throw new Error(`Platform fee insert failed: ${feeErr.message}`);
    }
    // Duplicate is idempotent success — do not throw
  }
}

/**
 * M609: for a payment that carries a Waaiio Delivery part, write the delivery ledger row and lock the delivery
 * record (private.wdm_record_collected, idempotent) and return the goods amount and the goods share of the gateway
 * fee. Null for every other payment. Fail closed (throw) when the payment and the order's record disagree.
 */
async function recordDeliveryCollected(
  supabase: SupabaseClient, paymentId: string, orderId: string, paymentAmount: number,
  feeBasis: Record<string, unknown> | undefined,
): Promise<{ goodsAmount: number; goodsGatewayFee: number | null } | null> {
  const { data: pay, error } = await supabase.from('payments')
    .select('order_id, amount, waaiio_delivery_amount').eq('id', paymentId).single();
  if (error || !pay) throw new Error('Payment delivery authority unavailable');
  const { loadDeliveryPin } = await import('@/lib/waaiio-delivery/payment');
  const wd = await loadDeliveryPin(supabase, orderId);
  if (!wd.ok) throw new Error('Waaiio Delivery record unavailable');
  if (pay.waaiio_delivery_amount == null) {
    // An order with Waaiio Delivery is never paid without its delivery part (the M609 guard refuses it).
    if (wd.pin && pay.order_id === orderId) throw new Error('Waaiio Delivery payment without its delivery part');
    return null;
  }
  const delivery = Number(pay.waaiio_delivery_amount);
  if (!wd.pin || pay.order_id !== orderId || Number(pay.amount) !== paymentAmount
    || Math.round(delivery * 100) !== wd.pin.feeMinor) {
    throw new Error('Waaiio Delivery payment does not match its order');
  }
  if (feeBasis && Number(feeBasis.waaiio_delivery_amount) !== delivery) {
    throw new Error('Waaiio Delivery fee basis does not match the payment');
  }
  const { data: collected, error: rpcErr } = await supabase.rpc('svc_wdm_record_collected', { p_payment_id: paymentId });
  if (rpcErr || !collected) throw new Error('Waaiio Delivery ledger write failed');
  const c = collected as { goods_amount: number | string; goods_gateway_fee: number | string | null };
  return {
    goodsAmount: Number(c.goods_amount),
    goodsGatewayFee: c.goods_gateway_fee == null ? null : Number(c.goods_gateway_fee),
  };
}

/**
 * Process invoice payment with payment-level idempotency.
 * Uses apply_invoice_payment RPC which atomically:
 *   - Records the application in invoice_payment_applications (idempotent via UNIQUE)
 *   - Updates amount_paid from the authoritative ledger (SUM of all applications)
 *   - Serializes concurrent access via SELECT FOR UPDATE on the invoice row
 *
 * Same payment replayed → no second increment.
 * Different partial payments → both apply correctly.
 */
export async function processInvoicePayment(
  supabase: SupabaseClient,
  invoiceId: string,
  paymentId: string,
  paymentAmount: number,
  gatewayFee?: number,
  feePolicy?: { feePolicyVersion?: number; configVersionId?: string; transactionCategory?: string; feeBasis?: Record<string, unknown>; paymentRouting?: 'platform' | 'byo' | 'connect'; providerSplit?: boolean },
): Promise<void> {
  // RPC loads and validates payment + invoice from DB internally
  const { data: result, error: rpcError } = await supabase.rpc('apply_invoice_payment', {
    p_invoice_id: invoiceId,
    p_payment_id: paymentId,
  });

  if (rpcError) {
    logger.error('[INVOICE-PAYMENT] RPC error:', rpcError.message);
    Sentry.captureException(new Error(`apply_invoice_payment RPC error: ${rpcError.message}`), {
      tags: { component: 'process-success', operation: 'invoice-payment' },
      extra: { invoiceId, paymentId },
    });
    throw new Error(`apply_invoice_payment RPC failed: ${rpcError.message}`);
  }

  // Fee retry logic:
  // - New payment (applied or already_applied + not legacy): attempt fee.
  //   payment_id UNIQUE prevents duplicates on retry.
  // - Legacy marker replay: do NOT create fee (legacy fees already exist with NULL payment_id).
  const shouldEnsureFee = result && !result.reason && !result.is_legacy;
  if (shouldEnsureFee) {
    // Use ONLY DB-authoritative amount from RPC — never caller-supplied
    const authoritativeAmount = result.amount ? Number(result.amount) : null;
    if (authoritativeAmount && authoritativeAmount > 0) {
      await recordPlatformFee(supabase, {
        invoiceId,
        paymentId,
        paymentAmount: authoritativeAmount,
        gatewayFee,
        paymentRouting: feePolicy?.paymentRouting,
        providerSplit: feePolicy?.providerSplit,
        feePolicyVersion: feePolicy?.feePolicyVersion, configVersionId: feePolicy?.configVersionId,
        transactionCategory: feePolicy?.transactionCategory, feeBasis: feePolicy?.feeBasis,
      });
    } else {
      logger.error('[INVOICE-PAYMENT] RPC returned fee-eligible result without valid amount', { invoiceId, paymentId, result });
      Sentry.captureException(new Error('Invoice RPC fee-eligible but missing authoritative amount'), {
        tags: { component: 'process-success', operation: 'invoice-fee' },
        extra: { invoiceId, paymentId },
      });
    }
  }
}

/**
 * Process campaign donation with payment-level idempotency.
 * Uses apply_campaign_donation RPC which atomically:
 *   - Transitions donation from pending → success (idempotency gate)
 *   - Increments raised_amount and donor_count only if transition occurred
 *
 * Same payment replayed → no second increment.
 * Different donations → each counts independently.
 */
export async function processCampaignDonation(
  supabase: SupabaseClient,
  paymentId: string,
  campaignId: string,
  amount: number,
  gatewayFee?: number,
  feePolicy?: { feePolicyVersion?: number; configVersionId?: string; transactionCategory?: string; feeBasis?: Record<string, unknown>; paymentRouting?: 'platform' | 'byo' | 'connect'; providerSplit?: boolean },
): Promise<void> {
  const { data: result, error: rpcError } = await supabase.rpc('apply_campaign_donation', {
    p_campaign_id: campaignId,
    p_payment_id: paymentId,
  });

  if (rpcError) {
    logger.error('[CAMPAIGN-DONATION] RPC error:', rpcError.message);
    Sentry.captureException(new Error(`apply_campaign_donation RPC error: ${rpcError.message}`), {
      tags: { component: 'process-success', operation: 'campaign-donation' },
      extra: { campaignId, paymentId, amount },
    });
    throw new Error(`apply_campaign_donation RPC failed: ${rpcError.message}`);
  }

  // Fee retry logic: same as invoice — skip legacy, ensure for new/post-migration
  const shouldEnsureFee = result && !result.reason && !result.is_legacy;
  if (shouldEnsureFee) {
    // Use ONLY DB-authoritative amount from RPC — never caller-supplied
    const authoritativeAmount = result.amount ? Number(result.amount) : null;
    if (authoritativeAmount && authoritativeAmount > 0) {
      const { data: campaign } = await supabase
        .from('campaigns')
        .select('business_id')
        .eq('id', campaignId)
        .single();

      if (campaign?.business_id) {
        await recordPlatformFee(supabase, {
          campaignId,
          paymentId,
          businessId: campaign.business_id,
          paymentAmount: authoritativeAmount,
          gatewayFee,
          paymentRouting: feePolicy?.paymentRouting,
          providerSplit: feePolicy?.providerSplit,
          feePolicyVersion: feePolicy?.feePolicyVersion, configVersionId: feePolicy?.configVersionId,
          transactionCategory: feePolicy?.transactionCategory, feeBasis: feePolicy?.feeBasis,
        });
      }
    } else {
      logger.error('[CAMPAIGN-DONATION] RPC returned fee-eligible result without valid amount', { campaignId, paymentId, result });
      Sentry.captureException(new Error('Campaign RPC fee-eligible but missing authoritative amount'), {
        tags: { component: 'process-success', operation: 'campaign-fee' },
        extra: { campaignId, paymentId },
      });
    }
  }

  // Fail closed: only explicit applied=true or already_applied=true is acceptable.
  // Any other result (semantic rejection, missing/malformed) means the donation was
  // not applied — a provider-paid payment whose business finalization is blocked.
  if (!result || (result.applied !== true && !result.already_applied)) {
    logger.withContext({ op: 'process-success.campaign-semantic-failure' })
      .error('[CAMPAIGN-DONATION] Semantic rejection — donation not applied, requires reconciliation');
    Sentry.captureException(new Error(`Campaign donation semantic failure: ${result.reason || 'unknown'}`), {
      tags: { component: 'process-success', operation: 'campaign-donation-semantic' },
      extra: { campaignId, paymentId, result },
    });
    throw new Error(`Campaign donation not applied: ${result.reason || 'semantic_failure'}`);
  }

  // Owner 2026-12-06: the same donor's bank transfer offered beside this online
  // checkout closes once the online payment succeeds. A transfer with a receipt
  // stays open so the shop sees the double payment, as for bookings ("Same as
  // bookings"). Best effort: if this write fails, confirm_nonorder_transfer_atomic
  // (M589) still refuses the linked transfer on the same rules.
  try {
    const { data: paid } = await supabase.from('payments')
      .select('gateway_reference, business_id').eq('id', paymentId).maybeSingle();
    const { data: donation } = await supabase.from('campaign_donations')
      .select('donor_phone').eq('payment_id', paymentId).maybeSingle();
    if (paid?.gateway_reference && paid.business_id && donation?.donor_phone) {
      const { error: closeError } = await supabase.from('pending_transfers')
        .update({ status: 'cancelled', rejected_reason: 'paid_online', updated_at: new Date().toISOString() })
        .eq('business_id', paid.business_id).eq('campaign_id', campaignId).eq('status', 'pending')
        .eq('metadata->>online_payment_reference', paid.gateway_reference)
        .eq('customer_phone', donation.donor_phone)
        .eq('proof_protected', false)
        .is('proof_submitted_at', null).is('proof_image_url', null).is('proof_text', null);
      if (closeError) logger.warn('[CAMPAIGN-DONATION] Linked bank transfer not closed; confirm still refuses it', { campaignId, paymentId });
    }
  } catch (closeErr) {
    logger.warn('[CAMPAIGN-DONATION] Linked bank transfer close threw; confirm still refuses it', { campaignId, paymentId, ...safeLogErrorContext(closeErr) });
  }
}
