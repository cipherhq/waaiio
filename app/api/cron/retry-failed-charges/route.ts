import { NextResponse, type NextRequest } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { createServiceClient } from '@/lib/supabase/service';
import { verifyCronAuth } from '@/lib/cron-auth';
import { chargeAuthorization } from '@/lib/payments/paystack-recurring';
import { executePaystackDispatchedCharge, reconcilePaystackDispatchedAttempt } from '@/lib/payments/paystack-cancellation-boundary';
import { chargeToken as chargeFlutterwaveToken } from '@/lib/payments/flutterwave-recurring';
import { resolvePaystackSplit, resolveGatewaySplit } from '@/lib/payments/charge-saved';
import { createAlert } from '@/lib/alerts/create-alert';
import { logger } from '@/lib/logger';
import { createCronLogger } from '@/lib/observability/cron';
import { reportFailure } from '@/lib/observability/report-failure';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * Cron: Retry failed recurring charges for past_due subscriptions.
 * - Paystack: charge authorization directly
 * - Stripe: auto-retries (we just check and update status)
 * - After 3 failures: cancel subscription and notify business
 *
 * Schedule: daily at 10 AM
 */
export async function GET(request: NextRequest) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;

  const cron = createCronLogger('retry-failed-charges');
  cron.started();

  let retried = 0;
  let cancelled = 0;
  let skipped = 0;

  try {
    const supabase = createServiceClient();
    // Find past_due subscriptions with fewer than 3 failures
    const { data: pastDue } = await supabase
      .from('customer_subscriptions')
      .select('id, business_id, user_id, service_id, amount, currency, gateway, authorization_code, customer_email, customer_name, customer_phone, frequency, failure_count, gateway_subscription_code')
      .eq('status', 'past_due')
      .lt('failure_count', 3);

    for (const sub of pastDue || []) {
      // Skip if no authorization code (can't charge)
      if (sub.gateway === 'paystack' && !sub.authorization_code) {
        logger.warn(`[RETRY-CHARGES] Skipping ${sub.id} — no authorization code`);
        continue;
      }

      if (sub.gateway === 'paystack' && sub.authorization_code) {
        // #176: Durable claim → dispatch → charge lifecycle.
        // Prevents double-charge after process crash.

        // Step 1: Claim billing cycle
        const { data: claim, error: claimErr } = await supabase.rpc('claim_paystack_billing_cycle', {
          p_subscription_id: sub.id,
        });

        if (claimErr) {
          logger.error('[RETRY-CHARGES] Paystack claim RPC error', claimErr);
          continue;
        }

        if (!claim?.claimed) {
          if (claim?.already_finalized) {
            cron.itemSkipped({ gateway: 'paystack', subscriptionId: sub.id, reason: 'already_finalized' });
            skipped++;
            continue;
          }
          if (claim?.active_lease) {
            cron.itemSkipped({ gateway: 'paystack', subscriptionId: sub.id, reason: 'active_lease' });
            skipped++;
            continue;
          }
          if (claim?.must_reconcile) {
            // Unresolved prior attempt — verify with Paystack before any new charge
            try {
              const { verifyPaystackTransaction, fetchSubscriptionInvoice } = await import('@/lib/payments/paystack-recurring');
              const verifyResult = await verifyPaystackTransaction(claim.provider_reference as string);

              if (verifyResult.status === 'success') {
                // Prior charge succeeded — fetch invoice for full identity, then finalize
                let invoiceCode: string | null = null;
                if (sub.gateway_subscription_code) {
                  try {
                    const invoice = await fetchSubscriptionInvoice(
                      sub.gateway_subscription_code,
                      verifyResult.transactionId,
                    );
                    if (invoice) invoiceCode = invoice.invoiceCode;
                  } catch { /* non-fatal — finalize without invoice_code */ }
                }

                const { data: finResult } = await supabase.rpc('finalize_paystack_recurring_charge', {
                  p_attempt_id: claim.attempt_id,
                  p_provider_amount_minor: verifyResult.amountMinor,
                  p_provider_currency: verifyResult.currency,
                  p_provider_transaction_id: verifyResult.transactionId || null,
                  p_provider_invoice_code: invoiceCode,
                });
                if (finResult?.success) {
                  // Stage 3 confirmation (non-blocking)
                  try {
                    const { data: paymentRec } = await supabase.from('payments')
                      .select('id, amount, booking_id, invoice_id, campaign_id, reservation_id, order_id')
                      .eq('gateway_reference', claim.provider_reference).single();
                    if (paymentRec) {
                      const { sendProactiveConfirmation } = await import('@/lib/payments/send-confirmation');
                      await sendProactiveConfirmation(supabase, paymentRec, '[PAYSTACK RECURRING]');
                    }
                  } catch { /* non-fatal */ }
                  cron.itemCompleted({ gateway: 'paystack', subscriptionId: sub.id, type: 'reconciled_success' });
                  retried++;
                }
              } else if (verifyResult.status === 'terminal_failure') {
                // Prior charge definitively failed — mark attempt failed, allow new claim next run
                await supabase.from('paystack_billing_attempts')
                  .update({ status: 'failed', failure_reason: verifyResult.reason || 'provider_terminal_failure' })
                  .eq('id', claim.attempt_id)
                  .in('status', ['dispatched', 'charged']);
              }
              // pending/reversed/not_found/indeterminate → leave dispatched, skip
              // Do NOT authorize replacement charge (#168/#172)
            } catch (verifyErr) {
              logger.error('[RETRY-CHARGES] Paystack verify error during reconciliation', verifyErr);
            }
            continue;
          }
          cron.itemSkipped({ gateway: 'paystack', subscriptionId: sub.id, reason: claim?.reason || 'claim_denied' });
          skipped++;
          continue;
        }

        // Step 2: Resolve split configuration
        const splitResult = await resolvePaystackSplit(supabase, sub.business_id, sub.amount || 0);
        let splitParams: { subaccount: string; transaction_charge: number } | undefined;

        if (splitResult.mode === 'split') {
          splitParams = { subaccount: splitResult.subaccount, transaction_charge: splitResult.transactionChargeKobo };
        } else if (splitResult.mode === 'split_required_but_missing') {
          cron.itemSkipped({ gateway: 'paystack', subscriptionId: sub.id, businessId: sub.business_id, reason: splitResult.reason, splitRequired: true, splitResolved: false });
          skipped++;
          continue;
        }

        // Step 3: Dispatch — commit before Paystack call
        const { data: dispatchResult } = await supabase.rpc('dispatch_paystack_attempt', {
          p_attempt_id: claim.attempt_id,
          p_claim_token: claim.claim_token,
        });

        if (!dispatchResult?.dispatched) {
          cron.itemSkipped({ gateway: 'paystack', subscriptionId: sub.id, reason: 'dispatch_failed' });
          continue;
        }

        // #605: The real, executable pre-provider boundary. Dispatch is durable;
        // if cancellation is now visible or the read fails, NEVER call Paystack.
        // Unresolved dispatches are reconciled independently below, including
        // subscriptions that became cancelled after the dispatch transaction.
        const chargeDecision = await executePaystackDispatchedCharge({
          rereadSubscription: async () => supabase
            .from('customer_subscriptions')
            .select('status, cancellation_requested_at')
            .eq('id', sub.id)
            .maybeSingle(),
          charge: () => chargeAuthorization(
            sub.authorization_code,
            claim.intended_amount_minor as number,
            sub.customer_email || '',
            claim.provider_reference as string,
            splitParams,
          ),
          recordCharged: async (transactionId) => {
            const { error } = await supabase.from('paystack_billing_attempts')
              .update({ status: 'charged', charged_at: new Date().toISOString(), provider_transaction_id: transactionId || null })
              .eq('id', claim.attempt_id)
              .eq('status', 'dispatched');
            return { error };
          },
          recordDefinitiveFailure: async (reason) => {
            const { error } = await supabase.from('paystack_billing_attempts')
              .update({ status: 'failed', failure_reason: reason })
              .eq('id', claim.attempt_id)
              .eq('status', 'dispatched');
            return { error };
          },
        });
        if (chargeDecision.action === 'charged') {
          cron.itemCompleted({ gateway: 'paystack', subscriptionId: sub.id, providerReference: claim.provider_reference });
          retried++;
        } else if (chargeDecision.action === 'definitive_failure') {
          cron.itemFailed(chargeDecision.reason, { gateway: 'paystack', subscriptionId: sub.id });
        } else {
          cron.itemSkipped({ gateway: 'paystack', subscriptionId: sub.id,
            providerReference: claim.provider_reference, reason: chargeDecision.reason });
          skipped++;
        }
        // pending/indeterminate/throw/DB update errors: leave `dispatched`.
        // NEVER automatically authorize a replacement transaction.
      }

      // Flutterwave past_due retries use the same claim/reconcile/finalize path below.
      // No separate unsafe retry block needed — all Flutterwave charging goes through
      // stableRef → claim → reconcile → charge → verify → finalize.

      // Stripe auto-retries — we don't need to charge manually
      // But if failure_count >= 3, cancel the subscription
    }

    // ── Flutterwave unified renewal + retry scheduler ──
    // Waaiio manages Flutterwave recurrence via token billing.
    // Both active (normal renewal) and past_due (retry) use the same safe path:
    // stableRef → claim → reconcile → charge → verify → finalize
    const { data: flwDue } = await supabase
      .from('customer_subscriptions')
      .select('id, business_id, user_id, service_id, amount, currency, authorization_code, customer_email, customer_name, customer_phone, frequency, failure_count, next_charge_at')
      .eq('gateway', 'flutterwave')
      .in('status', ['active', 'past_due'])
      .lt('failure_count', 3)
      .not('authorization_code', 'is', null)
      .lte('next_charge_at', new Date().toISOString());

    for (const sub of flwDue || []) {
      if (!sub.authorization_code) continue;
      const amountInCurrency = sub.amount || 0;

      // Step 1: LOCAL prerequisites BEFORE claim (prevents stranded claims)
      const flwSplitResult = await resolveGatewaySplit(supabase, sub.business_id, amountInCurrency, 'flutterwave');
      let flwSplitParams: { subaccounts: Array<{ id: string; transaction_charge_type: string; transaction_charge: number }> } | undefined;
      if (flwSplitResult.mode === 'split') {
        if (process.env.FLUTTERWAVE_RECURRING_SPLIT_VERIFIED !== 'true') {
          cron.itemSkipped({ gateway: 'flutterwave', subscriptionId: sub.id, reason: 'split not verified' });
          skipped++;
          continue;
        }
        flwSplitParams = {
          subaccounts: [{
            id: flwSplitResult.subaccount,
            transaction_charge_type: 'flat',
            transaction_charge: flwSplitResult.transactionChargeKobo / 100,
          }],
        };
      } else if (flwSplitResult.mode === 'split_required_but_missing') {
        cron.itemSkipped({ gateway: 'flutterwave', subscriptionId: sub.id, reason: flwSplitResult.reason });
        skipped++;
        continue;
      }

      // Use the tested processFlutterwaveRenewal helper — ONE production implementation
      const { processFlutterwaveRenewal } = await import('@/lib/payments/flutterwave-renewal');
      const result = await processFlutterwaveRenewal(
        { supabase },
        {
          id: sub.id, business_id: sub.business_id, amount: amountInCurrency,
          currency: sub.currency || 'NGN', authorization_code: sub.authorization_code,
          customer_email: sub.customer_email || '', customer_phone: sub.customer_phone || '',
          service_id: sub.service_id, frequency: sub.frequency, failure_count: sub.failure_count || 0,
        },
        flwSplitParams,
      );

      if (result.action === 'finalized') {
        // Send confirmation (non-blocking)
        if (result.paymentId) {
          // Send confirmation (non-blocking)
          (async () => {
            try {
              const { data: paymentRec } = await supabase.from('payments')
                .select('id, amount, booking_id, invoice_id, campaign_id, reservation_id, order_id')
                .eq('id', result.paymentId).single();
              if (paymentRec) {
                const { sendProactiveConfirmation } = await import('@/lib/payments/send-confirmation');
                await sendProactiveConfirmation(supabase, paymentRec);
              }
            } catch { /* non-fatal */ }
          })();
        }
        cron.itemCompleted({ gateway: 'flutterwave', subscriptionId: sub.id, type: 'normal_renewal' });
        retried++;
      } else if (result.action === 'failure_recorded') {
        // Notify customer after durable failure recording
        if (sub.customer_phone && sub.business_id) {
          try {
            const { notifyCustomerChargeFailed } = await import('@/lib/payments/notify-charge-failed');
            await notifyCustomerChargeFailed(supabase, {
              subscriptionId: sub.id, businessId: sub.business_id,
              customerPhone: sub.customer_phone, amount: sub.amount || 0,
              currency: sub.currency || 'NGN', serviceId: sub.service_id,
              gateway: 'flutterwave',
            });
          } catch { /* non-fatal */ }
        }
        cron.itemFailed('Flutterwave renewal charge failed', { subscriptionId: sub.id, attempt: result.failureCount });
      } else if (result.action === 'skipped') {
        cron.itemSkipped({ gateway: 'flutterwave', subscriptionId: sub.id, reason: result.reason });
        skipped++;
      } else {
        cron.itemFailed(result.reason || 'error', { gateway: 'flutterwave', subscriptionId: sub.id });
      }
    }

    // ── #605: reconcile Flutterwave attempts initiated before cancellation ──
    // This queue queries existing claims (including cancelled subscriptions),
    // never issues a fresh claim, and NEVER calls chargeToken.
    const { data: cancelledFlwClaims, error: cancelledFlwClaimsError } = await supabase
      .rpc('list_cancelled_flutterwave_claims', { p_limit: 6 });
    if (cancelledFlwClaimsError) {
      logger.error('[RETRY-CHARGES] Flutterwave cancelled-claim lookup failed', cancelledFlwClaimsError);
      cron.itemFailed('flutterwave_cancelled_reconciliation_lookup_failed', { gateway: 'flutterwave' });
    } else {
      const { reconcileCancelledFlutterwaveClaim } = await import(
        '@/lib/payments/flutterwave-cancellation-reconciliation'
      );
      // Verify at most six records in parallel to stay within maxDuration=60.
      await Promise.all((cancelledFlwClaims || []).map(async (claim: any) => {
        const outcome = await reconcileCancelledFlutterwaveClaim({ supabase }, claim);
        if (outcome.action === 'finalized') {
          cron.itemCompleted({ gateway: 'flutterwave', type: 'post_cancellation_reconciliation',
            subscriptionId: claim.subscription_id });
          retried++;
        } else if (outcome.action === 'error') {
          cron.itemFailed(outcome.reason, { gateway: 'flutterwave',
            subscriptionId: claim.subscription_id, type: 'post_cancellation_reconciliation' });
        } else {
          cron.itemSkipped({ gateway: 'flutterwave', subscriptionId: claim.subscription_id,
            reason: outcome.reason, type: 'post_cancellation_reconciliation' });
          skipped++;
        }
      }));
    }

    // ── #605: reconcile already-dispatched Paystack attempts independently ──
    // Cancellation changes subscription.status to 'cancelled', so the normal
    // past_due retry query above cannot be the sole reconciliation worker.
    // This bounded read scans only existing attempts. NO new charge is issued.
    // M337 verify_attempts already exists and is not otherwise used.
    // Selecting the least-checked attempts rotates the bounded queue instead
    // of permanently starving attempts behind the oldest unresolved record.
    const { data: outstandingPaystack, error: outstandingError } = await supabase
      .from('paystack_billing_attempts')
      .select('id, customer_subscription_id, provider_reference, status, verify_attempts, created_at')
      .in('status', ['dispatched', 'charged'])
      .order('verify_attempts', { ascending: true })
      .order('created_at', { ascending: true })
      .limit(6);
    if (outstandingError) {
      logger.error('[RETRY-CHARGES] Paystack in-flight reconciliation lookup failed', outstandingError);
      cron.itemFailed('paystack_inflight_lookup_failed', { gateway: 'paystack' });
    }

    // Bounded parallelism: each Paystack verify can take 15 seconds and this
    // cron's maxDuration is 60 seconds. The CAS below prevents multiple
    // workers selecting the same attempt from independently verifying it.
    await Promise.all((outstandingPaystack || []).map(async (attempt) => {
      try {
        const checks = attempt.verify_attempts ?? 0;
        const { data: claimed, error: claimError } = await supabase
          .from('paystack_billing_attempts')
          .update({ verify_attempts: checks + 1 })
          .eq('id', attempt.id)
          .eq('verify_attempts', checks)
          .in('status', ['dispatched', 'charged'])
          .select('id');
        if (claimError || !claimed || claimed.length !== 1) {
          if (claimError) logger.error('[RETRY-CHARGES] Paystack verify attempt CAS failed', claimError);
          return;
        }
        const result = await reconcilePaystackDispatchedAttempt({
          verify: async (reference) => {
            const { verifyPaystackTransaction } = await import('@/lib/payments/paystack-recurring');
            return verifyPaystackTransaction(reference);
          },
          finalize: async (attemptId, evidence) => {
            const { data, error } = await supabase.rpc('finalize_paystack_recurring_charge', {
              p_attempt_id: attemptId,
              p_provider_amount_minor: evidence.amountMinor,
              p_provider_currency: evidence.currency,
              p_provider_transaction_id: evidence.transactionId || null,
              p_provider_invoice_code: null,
            });
            return { data, error };
          },
          markDefinitiveFailure: async (attemptId, reason) => {
            const { error } = await supabase.from('paystack_billing_attempts')
              .update({ status: 'failed', failure_reason: reason })
              .eq('id', attemptId)
              .eq('status', 'dispatched');
            return { error };
          },
        }, { id: attempt.id, provider_reference: attempt.provider_reference, status: attempt.status as 'dispatched' | 'charged' });
        if (result.action === 'finalized') {
          cron.itemCompleted({ gateway: 'paystack', subscriptionId: attempt.customer_subscription_id, type: 'post_cancel_reconciliation' });
          retried++;
        } else if (result.action === 'definitive_failure') {
          cron.itemCompleted({ gateway: 'paystack', subscriptionId: attempt.customer_subscription_id, type: 'provider_verified_failure' });
        } else {
          // A verification 404 or timeout is not authority to recharge.
          logger.warn('[RETRY-CHARGES] Paystack attempt remains unresolved', {
            attemptId: attempt.id, subscriptionId: attempt.customer_subscription_id,
            reason: result.reason, verifyAttempts: checks + 1,
          });
          cron.itemSkipped({ gateway: 'paystack', subscriptionId: attempt.customer_subscription_id,
            reason: result.reason, type: 'requires_reconciliation' });
          skipped++;
          // Escalate persistent unknown outcomes without auto-refunding or
          // recharging. Event fingerprint groups subsequent observations.
          if (checks + 1 >= 6 && (checks + 1) % 6 === 0) {
            Sentry.captureMessage('Paystack recurring billing attempt requires manual reconciliation', {
              level: 'warning', fingerprint: ['paystack-recurring-unresolved', attempt.id],
              extra: { attemptId: attempt.id, subscriptionId: attempt.customer_subscription_id, reason: result.reason },
            });
          }
        }
      } catch (error) {
        logger.error('[RETRY-CHARGES] Paystack reconciliation worker error', error);
        cron.itemFailed('paystack_reconciliation_worker_error', { attemptId: attempt.id });
      }
    }));

    // ── Paystack provider-managed reconciliation (#176) ──
    // Consumes parked webhook evidence where invoice identity was unresolved
    // at charge.success time. Uses the production reconcilePaystackEvent helper.
    // Oldest-tried first, and each non-finalized row is re-stamped below, so the bounded batch
    // rotates: parks that never resolve here (e.g. platform charges with no customer
    // subscription) cannot crowd out newer ones. Parks are stored since M717.
    const { data: unresolvedEvents } = await supabase
      .from('processed_webhook_events')
      .select('id, event_id, last_error')
      .eq('gateway', 'paystack')
      .eq('status', 'reconciliation_required')
      .in('event_type', ['provider_managed_invoice_unresolved', 'unresolved_recurring_charge'])
      .order('last_attempted_at', { ascending: true, nullsFirst: true })
      .limit(20); // Bounded batch

    for (const evt of unresolvedEvents || []) {
      let evidence: Record<string, unknown>;
      try {
        evidence = JSON.parse(evt.last_error || '{}');
      } catch { continue; }

      if (!evidence.reference) continue;

      const { reconcilePaystackEvent } = await import('@/lib/payments/paystack-reconciliation');
      const { correlateInvoiceExact, verifyPaystackTransaction } = await import('@/lib/payments/paystack-recurring');

      const result = await reconcilePaystackEvent(
        { supabase, correlateInvoiceExact, verifyPaystackTransaction },
        evidence as any,
      );

      if (result.action === 'finalized') {
        // Mark evidence resolved ONLY after successful finalization
        await supabase.from('processed_webhook_events')
          .update({ status: 'completed', completed_at: new Date().toISOString() })
          .eq('id', evt.id)
          .eq('status', 'reconciliation_required');

        if (!result.alreadyFinalized) {
          // Stage 3 confirmation (non-blocking)
          try {
            const { data: paymentRec } = await supabase.from('payments')
              .select('id, amount, booking_id, invoice_id, campaign_id, reservation_id, order_id')
              .eq('id', result.paymentId).single();
            if (paymentRec) {
              const { sendProactiveConfirmation } = await import('@/lib/payments/send-confirmation');
              await sendProactiveConfirmation(supabase, paymentRec, '[PAYSTACK RECONCILE]');
            }
          } catch { /* non-fatal */ }
        }
        cron.itemCompleted({ type: 'reconciliation', eventId: evt.event_id, result: result.alreadyFinalized ? 'already_finalized' : 'finalized' });
        retried++;
      } else {
        if (result.action === 'skipped') {
          cron.itemSkipped({ type: 'reconciliation', eventId: evt.event_id, reason: result.reason });
          skipped++;
        } else {
          cron.itemFailed(result.reason, { type: 'reconciliation', eventId: evt.event_id });
        }
        // Rotate it to the back of the queue; it stays parked for the next pass or a person. If the
        // re-stamp fails the row stays at the front, so report it: repeated failures would starve the batch.
        const { error: rotateErr } = await supabase.from('processed_webhook_events')
          .update({ last_attempted_at: new Date().toISOString() })
          .eq('id', evt.id)
          .eq('status', 'reconciliation_required');
        if (rotateErr) {
          reportFailure(rotateErr, { area: 'cron', op: 'retry_failed_charges.reconciliation_rotate', gateway: 'paystack', job: 'retry-failed-charges' });
        }
      }
    }

    // Cancel subscriptions with 3+ failures
    const { data: toCancel } = await supabase
      .from('customer_subscriptions')
      .select('id, business_id, customer_name, customer_phone, gateway, gateway_subscription_code, amount, currency, metadata')
      .eq('status', 'past_due')
      .gte('failure_count', 3);

    for (const sub of toCancel || []) {
      // For Flutterwave: use fail-closed atomic cancellation RPC
      if (sub.gateway === 'flutterwave') {
        const { data: cancelResult } = await supabase.rpc('cancel_flutterwave_after_failures', {
          p_subscription_id: sub.id,
        });
        if (cancelResult?.cancelled) {
          cancelled++;
          logger.info(`[RETRY-CHARGES] Flutterwave subscription ${sub.id} cancelled atomically`);
        } else {
          logger.warn(`[RETRY-CHARGES] Flutterwave cancel blocked for ${sub.id}: ${cancelResult?.reason || 'rpc_error'}`);
        }
        continue; // Skip provider-managed cancel logic below
      }

      // Cancel on gateway (Stripe/Paystack — provider-first)
      let providerCancelled = true;
      try {
        if (sub.gateway === 'paystack' && sub.gateway_subscription_code) {
          const { cancelSubscription } = await import('@/lib/payments/paystack-recurring');
          // Use stored email token from subscription metadata
          const psMeta = typeof sub.metadata === 'object' && sub.metadata ? (sub.metadata as Record<string, string>) : {};
          providerCancelled = await cancelSubscription(sub.gateway_subscription_code, psMeta.email_token || '');
        } else if (sub.gateway === 'stripe' && sub.gateway_subscription_code) {
          const { cancelSubscription } = await import('@/lib/payments/stripe-recurring');
          providerCancelled = await cancelSubscription(sub.gateway_subscription_code);
        }
        // Flutterwave: DB-only cancel — Waaiio manages token billing
      } catch (cancelErr) {
        logger.error(`[RETRY-CHARGES] Gateway cancel error for ${sub.id}:`, cancelErr);
        providerCancelled = false;
      }

      if (!providerCancelled && (sub.gateway === 'stripe' || sub.gateway === 'paystack')) {
        // Provider cancel failed — do NOT mark DB as cancelled for provider-managed subs
        logger.warn(`[RETRY-CHARGES] Skipping DB cancel for ${sub.id}: provider cancel failed`);
        continue;
      }

      // Update DB (safe for Flutterwave DB-only or after successful provider cancel)
      await supabase
        .from('customer_subscriptions')
        .update({ status: 'cancelled', cancelled_at: new Date().toISOString() })
        .eq('id', sub.id);

      // Notify business owner
      await createAlert(supabase, {
        businessId: sub.business_id,
        type: 'subscription_cancelled',
        severity: 'warning',
        title: 'Recurring subscription cancelled',
        message: `${sub.customer_name || 'A customer'}'s recurring payment was cancelled after 3 failed charge attempts.`,
        metadata: { subscription_id: sub.id, customer_phone: sub.customer_phone },
      });

      cancelled++;
      logger.info(`[RETRY-CHARGES] Cancelled ${sub.id} after 3 failures`);
    }

    cron.completed({ successCount: retried, failureCount: cancelled, skippedCount: skipped });
    return NextResponse.json({ success: true, retried, cancelled, skipped });
  } catch (error) {
    cron.failed(error, { successCount: retried, failureCount: cancelled, skippedCount: skipped });
    Sentry.captureException(error, { tags: { cron: 'retry-failed-charges' } });
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
