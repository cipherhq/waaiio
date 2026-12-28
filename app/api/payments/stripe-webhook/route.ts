import { NextResponse, type NextRequest } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { verifyStripeSignature } from '@/lib/payments/stripe-webhook-signature';
import { managedAttempt, managedStripeIntent, verifyManagedCard } from '@/lib/shop/web-bank-card';
import { createServiceClient } from '@/lib/supabase/service';
import { logger } from '@/lib/logger';
import { reportFailure } from '@/lib/observability/report-failure';
import { sanitizeFilterValue } from '@/lib/utils/sanitize';
import { createAlert } from '@/lib/alerts/create-alert';
import { sendEmail } from '@/lib/email/client';
import { subscriptionRenewalReceiptEmail } from '@/lib/email/templates';
import { sendProactiveConfirmation } from '@/lib/payments/send-confirmation';
import { confirmTaxPaymentFailure } from '@/lib/payments/tax-authority';
import { markFirstFailed, firePaymentFailedOnce } from '@/lib/bot/automation/payment-failed-automation';
import { notifyCustomerChargeFailed } from '@/lib/payments/notify-charge-failed';
import { classifyInvoiceSubscription, extractInvoicePaymentIdentity, extractSubscriptionLinePeriod } from '@/lib/payments/stripe-invoice-extractors';
import { finalizeStripeRenewal } from '@/lib/payments/stripe-renewal-finalization';
import { billingPeriodEndFrom, ALL_BILLING_INTERVALS, type BillingInterval } from '@/lib/payments/billingInterval';
import { escText } from '@/lib/email/escape';
import { wrap } from '@/lib/email/layout';
import { pickupStripeChargeRefunded, pickupStripeDisputeCreated } from '@/lib/payments/outside-refund-pickup';

const stripeWebhookSecret = process.env.STRIPE_WEBHOOK_SECRET || '';

export const maxDuration = 60;

export async function POST(request: NextRequest) {
  let eventId: string | null = null;
  try {
    const rawBody = await request.text();
    const signature = request.headers.get('stripe-signature') || '';

    // Fail-closed: reject if webhook secret is not configured
    if (!stripeWebhookSecret) {
      return new Response(JSON.stringify({ message: 'Webhook not configured' }), { status: 500, headers: { 'Content-Type': 'application/json' } });
    }
    if (!verifyStripeSignature(rawBody, signature, stripeWebhookSecret)) {
      return NextResponse.json({ message: 'Invalid signature' }, { status: 400 });
    }

    const body = JSON.parse(rawBody);
    const event = body.type as string;
    eventId = body.id as string;
    const data = body.data?.object as Record<string, unknown>;

    if (!data) {
      return NextResponse.json({ received: true });
    }

    const supabase = createServiceClient();

    // Idempotency: check if already processed (mark AFTER processing succeeds)
    if (eventId) {
      const { data: existingEvent } = await supabase
        .from('processed_webhook_events')
        .select('id')
        .eq('event_id', `stripe-${eventId}`)
        .maybeSingle();

      if (existingEvent) {
        return NextResponse.json({ received: true, duplicate: true });
      }
    }

    if ((event === 'checkout.session.completed' || event === 'checkout.session.expired') && typeof data.id === 'string') {
      const metadata = data.metadata as Record<string,string> | undefined;
      let attempt = metadata?.reference_code ? await managedStripeIntent(supabase, metadata.reference_code) : null;
      if (!attempt) {
        const known = await supabase.from('payments').select('id,order_id').eq('gateway_reference', data.id).eq('gateway', 'stripe').maybeSingle();
        if (known.error) return event === 'checkout.session.expired'
          ? NextResponse.json({ error: 'Expired checkout lookup failed' }, { status: 500 })
          : NextResponse.json({ error: 'Payment lookup temporarily unavailable' }, { status: 503 });
        if (known.data?.order_id) attempt = await managedAttempt(supabase, known.data.id);
      }
      if (attempt) {
        const evidence = await verifyManagedCard(supabase, attempt, data.id);
        if (evidence.status === 'retryable_error' || evidence.status === 'config_error') return NextResponse.json({ error: 'Provider verification temporarily unavailable' }, { status: 503 });
        if (evidence.status === 'verified') {
          const { reconcilePayment } = await import('@/lib/payments/reconcile');
          const result = await reconcilePayment(supabase, attempt.payment_id, 'webhook');
          if (!result.acknowledgeSuccess) return NextResponse.json({ error: 'Finalization incomplete' }, { status: 503 });
        }
        if (eventId) await supabase.from('processed_webhook_events').upsert({ event_id: `stripe-${eventId}`, gateway: 'stripe', event_type: event, processed_at: new Date().toISOString() }, { onConflict: 'event_id', ignoreDuplicates: true });
        return NextResponse.json({ received: true });
      }
    }

    if (event === 'checkout.session.completed') {
      const sessionId = data.id as string;
      const paymentStatus = data.payment_status as string;
      const metadata = data.metadata as Record<string, string> | undefined;

      if (paymentStatus === 'paid' && sessionId) {
        let { data: payment } = await supabase
          .from('payments')
          .select('id, booking_id, invoice_id, campaign_id, reservation_id, order_id, amount, status, gateway_reference, payment_authority_version, finalization_completed_at')
          .eq('gateway_reference', sessionId)
          .single();

        // #264: V1 dispatched recovery — if session ID not found, try client_reference_id
        if (!payment && metadata?.reference_code) {
          const { data: dispatchedRow } = await supabase
            .from('payments')
            .select('id, booking_id, invoice_id, campaign_id, reservation_id, order_id, amount, status, gateway_reference, payment_authority_version, finalization_completed_at')
            .eq('gateway_reference', metadata.reference_code as string)
            .eq('gateway', 'stripe')
            .eq('provider_init_state', 'dispatched')
            .maybeSingle();
          if (dispatchedRow) {
            // CAS repair: update gateway_reference + provider_init_state atomically
            const { data: repaired, error: repairErr } = await supabase.from('payments')
              .update({ gateway_reference: sessionId, provider_init_state: 'provider_confirmed' })
              .eq('id', dispatchedRow.id)
              .eq('provider_init_state', 'dispatched')
              .select('id, booking_id, invoice_id, campaign_id, reservation_id, order_id, amount, status, gateway_reference, payment_authority_version, finalization_completed_at')
              .single();
            if (repairErr || !repaired) {
              // CAS failed — do NOT continue processing, return retryable 500
              logger.error('[STRIPE-WEBHOOK] V1 dispatched CAS repair failed — retryable', { repairErr, paymentId: dispatchedRow.id });
              return NextResponse.json({ error: 'Dispatched CAS repair failed' }, { status: 500 });
            }
            payment = repaired;
          }
        }

        // #264: v1-identifiable paid event that cannot be correlated → retryable 500
        if (!payment && metadata?.reference_code) {
          logger.error('[STRIPE-WEBHOOK] V1-identifiable checkout paid but no canonical row found', { sessionId, referenceCode: metadata.reference_code });
          return NextResponse.json({ error: 'V1 paid event unresolved' }, { status: 500 });
        }

        // Allow new-authority success payments through for Stage 2/3 resume
        const needsReconciliation = payment && (
          payment.status !== 'success'
          || (payment.payment_authority_version != null && !payment.finalization_completed_at)
        );
        if (payment && needsReconciliation) {
          // Verify amount matches (Stripe amount_total is in cents)
          const stripeAmountCents = (data.amount_total as number) || 0;
          const stripeCurrency = ((data.currency as string) || '').toUpperCase();
          // For NGN/GHS amounts are in kobo/pesewas (100x), for USD/GBP/CAD in cents (100x)
          const expectedCents = Math.round(payment.amount * 100);
          if (stripeAmountCents > 0 && Math.abs(stripeAmountCents - expectedCents) > 1) {
            logger.withContext({ op: 'stripe-webhook.amount-mismatch', paymentId: payment.id, expectedCents, actualCents: stripeAmountCents, currency: stripeCurrency }).error('[STRIPE-WEBHOOK] Amount mismatch');
            await supabase.from('payments').update({ status: 'failed', gateway_status: 'amount_mismatch' }).eq('id', payment.id);
            return NextResponse.json({ received: true, error: 'amount_mismatch' });
          }
          // Persist non-authoritative metadata only — authority owns Stage 1 transition
          await supabase
            .from('payments')
            .update({ payment_method: 'card' })
            .eq('id', payment.id);

          // ── Canonical Payment Authority ──
          const { reconcilePayment } = await import('@/lib/payments/reconcile');
          const { throwUnlessAcknowledged } = await import('@/lib/payments/late-payment-record');
          throwUnlessAcknowledged(await reconcilePayment(supabase, payment.id, 'webhook', {
            status: 'verified',
            result: {
              provider: 'stripe', waaiioReference: payment.gateway_reference,
              providerTransactionId: (data.payment_intent as string) || sessionId,
              amount: ((data.amount_total as number) || 0) / 100,
              currency: ((data.currency as string) || '').toUpperCase(),
              paymentMethod: 'card',
              providerStatus: 'success', verifiedAt: new Date().toISOString(),
            },
          }));
        }

        // Handle subscription payments (business tier upgrades) via activation RPC
        // Fail closed: if type is whatsapp_subscription, business_id MUST be present
        if (metadata?.type === 'whatsapp_subscription') {
          if (!metadata.business_id) {
            logger.error('[STRIPE-WEBHOOK] whatsapp_subscription checkout missing business_id', { sessionId });
            return NextResponse.json({ error: 'whatsapp_subscription checkout missing business_id' }, { status: 500 });
          }
        }
        if (metadata?.type === 'whatsapp_subscription' && metadata.business_id) {
          const plan = metadata.plan;
          if (!plan || !['growth', 'business'].includes(plan)) {
            logger.error('[STRIPE-WEBHOOK] Missing or invalid plan in checkout metadata', { plan, businessId: metadata.business_id });
            return NextResponse.json({ error: 'Missing or invalid plan in checkout metadata' }, { status: 500 });
          }
          // Billing interval from server-set, provider-held checkout metadata (F18/S12 slice 5): accept
          // any known interval; the recompute below is the amount authority for non-month. Unknown → refuse.
          const checkoutInterval = metadata.billing_interval;
          if (!(ALL_BILLING_INTERVALS as readonly string[]).includes(checkoutInterval ?? '')) {
            logger.error('[STRIPE-WEBHOOK] Missing or invalid billing_interval in checkout metadata', { billing_interval: checkoutInterval, businessId: metadata.business_id });
            return NextResponse.json({ error: 'Missing or invalid billing interval in checkout metadata' }, { status: 500 });
          }
          const billingInterval = checkoutInterval as BillingInterval;
          {
            // For subscription mode: store Stripe subscription + customer IDs
            const sessionSubscriptionId = data.subscription as string;
            const sessionCustomerId = data.customer as string;
            if (sessionSubscriptionId) {
              await supabase
                .from('subscriptions')
                .update({
                  stripe_subscription_id: sessionSubscriptionId,
                  stripe_customer_id: sessionCustomerId || null,
                })
                .eq('business_id', metadata.business_id);
            }

            // Use provider payment timestamp (data.created is Unix seconds)
            const checkoutCreated = data.created as number | undefined;
            if (!checkoutCreated) {
              logger.error('[STRIPE-WEBHOOK] Missing checkout session created timestamp', { sessionId });
              return NextResponse.json({ error: 'Missing provider timestamp' }, { status: 500 });
            }
            const providerTimestamp = new Date(checkoutCreated * 1000).toISOString();

            // Resolve effective config version at provider payment time
            const { data: configVersion } = await supabase
              .from('platform_config_versions')
              .select('id')
              .lte('effective_from', providerTimestamp)
              .order('effective_from', { ascending: false })
              .limit(1)
              .single();

            if (!configVersion) {
              logger.error('[STRIPE-WEBHOOK] No config version found at provider payment time', { providerTimestamp });
              return NextResponse.json({ error: 'Config version not found' }, { status: 500 });
            }

            // Get subscription for this business
            const { data: subRecord } = await supabase
              .from('subscriptions')
              .select('id')
              .eq('business_id', metadata.business_id)
              .single();

            if (subRecord) {
              // NO pre-activation subscription status mutation — the DB authority
              // (activate_paid_subscription RPC) performs the financial-state transition
              // atomically after all validation succeeds. Pre-mutation would leave the
              // subscription in 'pending' if config/evidence/RPC fails.

              // Persist payment evidence BEFORE calling RPC
              const stripeAmountSmallest = (data.amount_total as number) || 0;
              const stripeCurrency = ((data.currency as string) || '').toUpperCase();
              // O4 amount authority for non-month: recompute the expected price and refuse on mismatch;
              // never trust the metadata price-lock. Stripe month is unchanged (server-created session; A11).
              if (billingInterval !== 'month') {
                const { resolveExpectedPlanPrice } = await import('@/lib/payments/subscription-expected-price');
                const expected = await resolveExpectedPlanPrice(supabase, metadata.business_id, plan, billingInterval);
                if (!expected.ok || stripeCurrency !== expected.currency || stripeAmountSmallest !== expected.amountMinor) {
                  logger.error('[STRIPE-WEBHOOK] Subscription amount/currency mismatch', { businessId: metadata.business_id, billingInterval });
                  return NextResponse.json({ received: true, error: 'amount_mismatch' }, { status: 400 });
                }
              }
              const { data: paymentEvidence, error: evidenceInsertErr } = await supabase.from('subscription_payments').insert({
                business_id: metadata.business_id,
                subscription_id: subRecord.id,
                amount: stripeAmountSmallest,
                currency: stripeCurrency,
                gateway: 'stripe',
                gateway_reference: sessionId,
                provider_reference: sessionId,
                plan,
                action: 'activation',
                status: 'success',
                config_version_id: configVersion.id,
                period_start: providerTimestamp,
                period_end: billingPeriodEndFrom(new Date(checkoutCreated * 1000), billingInterval).toISOString(),
                billing_interval: billingInterval,
              }).select('id').single();

              let evidenceId: string | null = null;
              if (evidenceInsertErr) {
                // Retry recovery: if duplicate (unique constraint), look up the exact
                // existing evidence by subscription + provider_reference + gateway
                const isDuplicate = evidenceInsertErr.code === '23505'
                  || evidenceInsertErr.message?.includes('duplicate')
                  || evidenceInsertErr.message?.includes('unique');
                if (isDuplicate) {
                  const { data: existing } = await supabase
                    .from('subscription_payments')
                    .select('id')
                    .eq('subscription_id', subRecord.id)
                    .eq('provider_reference', sessionId)
                    .eq('gateway', 'stripe')
                    .eq('status', 'success')
                    .single();
                  if (existing) {
                    evidenceId = existing.id;
                  } else {
                    // Different payment for same period — fail closed
                    logger.error('[STRIPE-WEBHOOK] Duplicate evidence but exact lookup failed:', evidenceInsertErr);
                    return NextResponse.json({ error: 'Conflicting payment evidence for period' }, { status: 500 });
                  }
                } else {
                  logger.error('[STRIPE-WEBHOOK] Payment evidence insert failed:', evidenceInsertErr);
                  return NextResponse.json({ error: 'Payment evidence insert failed' }, { status: 500 });
                }
              } else if (!paymentEvidence) {
                logger.error('[STRIPE-WEBHOOK] Payment evidence insert returned no data');
                return NextResponse.json({ error: 'Payment evidence insert failed' }, { status: 500 });
              } else {
                evidenceId = paymentEvidence.id;
              }

              // Atomic activation via RPC — bound to exact payment evidence
              const { data: activationResult, error: activationError } = await supabase.rpc(
                'activate_paid_subscription',
                { p_payment_id: evidenceId },
              );

              if (activationError) {
                logger.error('[STRIPE-WEBHOOK] Paid activation RPC error:', activationError);
                return NextResponse.json({ error: 'Activation RPC failed' }, { status: 500 });
              }
              if (!activationResult || activationResult.activated !== true) {
                logger.error('[STRIPE-WEBHOOK] Paid activation not confirmed:', activationResult);
                return NextResponse.json({ error: 'Paid activation not confirmed' }, { status: 500 });
              }
            } else {
              logger.error('[STRIPE-WEBHOOK] No subscription record found for business', { businessId: metadata.business_id });
              return NextResponse.json({ error: 'No subscription record found for business' }, { status: 500 });
            }
          }
        }

        // Handle customer recurring subscription activation
        if (metadata?.type === 'customer_recurring') {
          const stripeSubId = data.subscription as string;
          if (stripeSubId && sessionId) {
            const { activateStripeSubscription } = await import('@/lib/recurring/activate-subscription');
            const activation = await activateStripeSubscription(supabase, sessionId, stripeSubId);

            if (activation.result === 'db_error' || activation.result === 'inconsistent') {
              return NextResponse.json({ error: activation.detail || 'Activation failed' }, { status: 500 });
            }
            if (activation.result === 'ambiguous') {
              return NextResponse.json({ error: 'Ambiguous pending subscriptions for session' }, { status: 500 });
            }

            // Also update the payment record
            await supabase
              .from('payments')
              .update({ status: 'success', payment_method: 'card', paid_at: new Date().toISOString() })
              .eq('gateway_reference', sessionId)
              .neq('status', 'success');
          }
        }

        // ── Messaging top-up checkout (#491) ──
        if (metadata?.type === 'messaging_topup') {
          const purchaseId = metadata.purchase_id;
          const topupBusinessId = metadata.business_id;

          if (!purchaseId || !topupBusinessId) {
            logger.error('[STRIPE-WEBHOOK] messaging_topup checkout missing purchase_id or business_id', { sessionId, metadata });
            return NextResponse.json({ error: 'messaging_topup checkout missing required metadata' }, { status: 500 });
          }

          if (paymentStatus !== 'paid') {
            logger.warn('[STRIPE-WEBHOOK] messaging_topup checkout not paid', { sessionId, paymentStatus });
            // Not paid yet — Stripe may send another event when payment completes
          } else {
            // Verify the purchase exists and belongs to this business
            const { data: purchase, error: purchaseLookupErr } = await supabase
              .from('messaging_topup_purchases')
              .select('id, business_id, status, package_amount_minor, currency_code')
              .eq('id', purchaseId)
              .single();

            if (purchaseLookupErr || !purchase) {
              logger.error('[STRIPE-WEBHOOK] messaging_topup purchase not found', { purchaseId, error: purchaseLookupErr });
              return NextResponse.json({ error: 'Top-up purchase not found' }, { status: 500 });
            }

            if (purchase.business_id !== topupBusinessId) {
              logger.error('[STRIPE-WEBHOOK] messaging_topup business_id mismatch', { purchaseId, expected: topupBusinessId, actual: purchase.business_id });
              return NextResponse.json({ error: 'Top-up purchase business mismatch' }, { status: 500 });
            }

            // Fail-closed: provider-confirmed amount/currency must exactly match durable purchase
            const providerAmount = data.amount_total as number | undefined;
            const providerCurrency = (data.currency as string | undefined)?.toUpperCase();
            if (providerAmount !== purchase.package_amount_minor || providerCurrency !== purchase.currency_code) {
              logger.error('[STRIPE-WEBHOOK] messaging_topup amount/currency mismatch', {
                purchaseId,
                providerAmount, providerCurrency,
                purchaseAmount: purchase.package_amount_minor, purchaseCurrency: purchase.currency_code,
              });
              return NextResponse.json({ error: 'Top-up amount/currency mismatch' }, { status: 400 });
            }

            // Update provider_reference to the canonical Stripe payment_intent ID
            // (overwrites initial topup_<uuid> placeholder to enable refund/dispute correlation)
            const providerRef = (data.payment_intent as string) || sessionId;
            await supabase
              .from('messaging_topup_purchases')
              .update({ provider_reference: providerRef })
              .eq('id', purchaseId);

            // Grant the purchased allowance (RPC handles idempotent replay)
            const { data: grantResult, error: grantErr } = await supabase.rpc(
              'grant_purchased_messaging_allowance',
              { p_purchase_id: purchaseId },
            );

            if (grantErr) {
              logger.error('[STRIPE-WEBHOOK] messaging_topup grant RPC error', { purchaseId, error: grantErr });
              return NextResponse.json({ error: 'Top-up grant RPC failed' }, { status: 500 });
            }

            if (grantResult?.granted) {
              logger.info('[STRIPE-WEBHOOK] messaging_topup granted', {
                purchaseId,
                businessId: topupBusinessId,
                allowanceId: grantResult.allowance_id,
                amount: grantResult.amount_minor,
                idempotent: grantResult.idempotent ?? false,
              });
            } else {
              logger.error('[STRIPE-WEBHOOK] messaging_topup grant not confirmed', { purchaseId, result: grantResult });
              return NextResponse.json({ error: 'Top-up grant not confirmed' }, { status: 500 });
            }
          }
        }
      }
    }

    if (event === 'checkout.session.expired') {
      const sessionId = data.id as string;
      if (sessionId) {
        const { data: expiredPayment, error: expiredLookupError } = await supabase
          .from('payments')
          .select('id, amount, business_id, gateway, tax_allocation, status')
          .eq('gateway_reference', sessionId)
          .neq('status', 'success')
          .maybeSingle();
        // Unknown row: a taxed attempt must not be failed without its release, so let Stripe resend.
        if (expiredLookupError) {
          return NextResponse.json({ error: 'Expired checkout lookup failed' }, { status: 500 });
        }

        if (expiredPayment?.tax_allocation) {
          // Taxed sale (#980): Stripe proved this checkout ended, so mark it failed and
          // release its hold in one database step. The customer can then pay again.
          const released = await confirmTaxPaymentFailure(supabase, expiredPayment.id, expiredPayment.gateway, sessionId, 'expired');
          // Not released here: the row stays pending and the reconciliation cron releases it
          // once Stripe reports the session expired.
          if (!released) logger.warn('[STRIPE-WEBHOOK] Taxed checkout expiry not released', { paymentId: expiredPayment.id });
          // Rules "Payment Failed" (Owner Q2): the RPC also returns true for a row that was
          // already failed (a replay), so fire only when the row was still pending before
          // it. Non-throwing; never changes this webhook's result.
          if (released && expiredPayment.status === 'pending') await firePaymentFailedOnce(supabase, [expiredPayment.id], 'expired');
        } else {
          // Rules "Payment Failed" (Owner Q2): a guarded twin of the update below reports only
          // the rows entering 'failed' for the first time. The original update then runs as before.
          const firstFailedIds = await markFirstFailed(() => supabase
            .from('payments')
            .update({ status: 'failed', gateway_status: 'expired' })
            .eq('gateway_reference', sessionId)
            .neq('status', 'success')
            .neq('status', 'failed')
            .select('id'));
          await supabase
            .from('payments')
            .update({ status: 'failed', gateway_status: 'expired' })
            .eq('gateway_reference', sessionId)
            .neq('status', 'success');
          await firePaymentFailedOnce(supabase, firstFailedIds, 'expired');
        }

        // Cancel any pending subscription created during this checkout.
        // Only affects pending rows — already-active rows are not touched.
        await supabase
          .from('customer_subscriptions')
          .update({ status: 'cancelled', cancelled_at: new Date().toISOString() })
          .eq('gateway_subscription_code', sessionId)
          .eq('status', 'pending');

        if (expiredPayment?.business_id) {
          await createAlert(supabase, {
            businessId: expiredPayment.business_id,
            type: 'payment_failed',
            severity: 'warning',
            title: 'Payment Expired',
            message: `A Stripe checkout session expired before payment was completed.`,
            metadata: { paymentId: expiredPayment.id, amount: expiredPayment.amount, gateway: 'stripe' },
          });
        }
      }
    }

    // ── invoice.paid — unified subscription role resolution (#177) ──

    // Check if a Stripe subscription ID belongs to a platform subscription
    async function findPlatformSubscription(stripeSubId: string) {
      const { data, error } = await supabase
        .from('subscriptions')
        .select('id, business_id, plan, status, amount, currency')
        .eq('stripe_subscription_id', stripeSubId)
        .maybeSingle();
      return { data, error };
    }

    if (event === 'invoice.paid') {
      // ── Step 1: Tri-state subscription classification ──
      const subClass = classifyInvoiceSubscription(data);

      if (subClass.type === 'malformed_or_conflicting') {
        logger.error('[STRIPE WEBHOOK] Subscription classification failed:', subClass);
        return NextResponse.json(
          { error: `Subscription: ${subClass.error}` },
          { status: 500 },
        );
      }

      if (subClass.type === 'not_subscription') {
        // Not a subscription invoice — skip recurring processing entirely.
        // Falls through to normal event marking.
        logger.info(`[STRIPE WEBHOOK] Non-subscription invoice.paid: ${subClass.reason}`);
      }

      if (subClass.type === 'subscription') {
        const subscriptionId = subClass.subscriptionId;

        // ── Step 2: Error-aware role resolution ──
        const { data: platformSub, error: platformErr } = await findPlatformSubscription(subscriptionId);

        if (platformErr) {
          logger.error('[STRIPE WEBHOOK] Platform subscription lookup error:', platformErr);
          return NextResponse.json({ error: 'Role resolution failed' }, { status: 500 });
        }

        const { data: customerSub, error: customerErr } = await supabase
          .from('customer_subscriptions')
          .select('*')
          .eq('gateway_subscription_code', subscriptionId)
          .eq('gateway', 'stripe')
          .in('status', ['active', 'past_due'])
          .maybeSingle();

        if (customerErr) {
          logger.error('[STRIPE WEBHOOK] Customer subscription lookup error:', customerErr);
          return NextResponse.json({ error: 'Role resolution failed' }, { status: 500 });
        }

        // Conflict: both tables match the same subscription ID
        if (platformSub && customerSub) {
          logger.error('[STRIPE WEBHOOK] CONFLICT: subscription matches both platform and customer:', subscriptionId);
          return NextResponse.json({ error: 'Ambiguous subscription role' }, { status: 500 });
        }

        if (platformSub) {
          // ── Platform subscription renewal ──
          // Extract period from line items — fail closed, no top-level fallback
          const linePeriod = extractSubscriptionLinePeriod(data, subscriptionId);
          if ('error' in linePeriod) {
            logger.error('[STRIPE-WEBHOOK] Subscription line-period extraction failed', {
              invoiceId: data.id, error: linePeriod.error, detail: linePeriod.detail,
            });
            return NextResponse.json({ error: 'Missing provider period — line extraction failed' }, { status: 500 });
          }
          const periodStart = new Date(linePeriod.periodStart * 1000).toISOString();
          const periodEnd = new Date(linePeriod.periodEnd * 1000).toISOString();

          // NO pre-write of periods to subscriptions — activate_paid_subscription RPC
          // performs authoritative period synchronization after all validation succeeds.

          // Use provider paid timestamp from status_transitions.paid_at — fail closed
          const paidAtUnix = (data.status_transitions as Record<string, unknown>)?.paid_at as number | undefined;
          if (!paidAtUnix) {
            logger.error('[STRIPE-WEBHOOK] Missing status_transitions.paid_at', { invoiceId: data.id });
            return NextResponse.json({ error: 'Missing provider paid timestamp' }, { status: 500 });
          }
          const renewalProviderTimestamp = new Date(paidAtUnix * 1000).toISOString();

          // Resolve effective config version at provider payment time
          const { data: renewalConfig } = await supabase
            .from('platform_config_versions')
            .select('id')
            .lte('effective_from', renewalProviderTimestamp)
            .order('effective_from', { ascending: false })
            .limit(1)
            .single();

          if (!renewalConfig) {
            logger.error('[STRIPE-WEBHOOK] No config version found at renewal time', { renewalProviderTimestamp });
            return NextResponse.json({ error: 'Config version not found' }, { status: 500 });
          }

          const renewalProviderRef = (data.payment_intent as string) || (data.id as string);

          // Require currency from provider — no defaults
          const renewalCurrency = (data.currency as string)?.toUpperCase();
          if (!renewalCurrency) {
            logger.error('[STRIPE-WEBHOOK] Missing invoice currency', { invoiceId: data.id });
            return NextResponse.json({ error: 'Missing provider currency' }, { status: 500 });
          }
          const renewalAmount = data.amount_paid as number;
          if (renewalAmount == null || renewalAmount <= 0) {
            logger.error('[STRIPE-WEBHOOK] Missing or invalid invoice amount', { invoiceId: data.id, amount: renewalAmount });
            return NextResponse.json({ error: 'Missing or invalid provider amount' }, { status: 500 });
          }

          // Shared renewal finalization: evidence insert + duplicate recovery + activation
          const renewalResult = await finalizeStripeRenewal(supabase, {
            subscriptionId: platformSub.id,
            businessId: platformSub.business_id,
            plan: platformSub.plan,
            providerInvoiceId: data.id as string,
            providerReference: renewalProviderRef,
            amountMinor: renewalAmount,
            currency: renewalCurrency,
            periodStart,
            periodEnd,
            providerPaidAt: renewalProviderTimestamp,
            configVersionId: renewalConfig.id,
          });

          if (!renewalResult.finalized) {
            reportFailure(new Error('renewal finalization failed'), { area: 'payment_webhook', op: 'stripe.renewal_finalization', gateway: 'stripe', errorCode: renewalResult.reason });
            logger.error('[STRIPE-WEBHOOK] Renewal finalization failed:', { reason: renewalResult.reason, invoiceId: data.id });
            return NextResponse.json({ error: renewalResult.reason || 'Renewal finalization failed' }, { status: 500 });
          }

          // Send renewal receipt email to business owner
          try {
            const { data: biz } = await supabase
              .from('businesses')
              .select('name, owner_id')
              .eq('id', platformSub.business_id)
              .single();
            if (biz?.owner_id) {
              const { data: profile } = await supabase
                .from('profiles')
                .select('email')
                .eq('id', biz.owner_id)
                .single();
              if (profile?.email) {
                const periodEndDate = new Date(periodEnd);
                const amountDisplay = String(renewalAmount);
                const curr = renewalCurrency;
                const { subject, html } = subscriptionRenewalReceiptEmail(
                  biz.name,
                  platformSub.plan,
                  curr === 'USD' || curr === 'GBP' || curr === 'CAD' ? (Number(amountDisplay) / 100).toFixed(2) : amountDisplay,
                  curr,
                  periodEndDate.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }),
                );
                await sendEmail({ to: profile.email, subject, html });
              }
            }
          } catch (emailErr) {
            reportFailure(emailErr, { area: 'payment_webhook', op: 'stripe.renewal_email', gateway: 'stripe', level: 'warning' });
            logger.error('[STRIPE WEBHOOK] Subscription renewal email error:', emailErr);
          }

          logger.info(`[STRIPE WEBHOOK] Platform subscription renewed: ${subscriptionId} for business ${platformSub.business_id}`);
        } else if (customerSub) {
          // ── Customer recurring: atomic finalization via RPC (#177) ──

          // Step 3: Validate invoice fields — reject malformed data before RPC
          const stripeInvoiceId = data.id as string;
          if (!stripeInvoiceId || typeof stripeInvoiceId !== 'string' || !stripeInvoiceId.startsWith('in_')) {
            logger.error('[STRIPE RECURRING] Malformed invoice ID:', stripeInvoiceId);
            return NextResponse.json({ error: 'Malformed invoice ID' }, { status: 500 });
          }

          const rawAmountPaid = data.amount_paid;
          if (rawAmountPaid == null || typeof rawAmountPaid !== 'number' || !Number.isInteger(rawAmountPaid) || rawAmountPaid <= 0) {
            logger.error('[STRIPE RECURRING] Malformed/missing amount_paid:', rawAmountPaid);
            return NextResponse.json({ error: 'Malformed invoice amount' }, { status: 500 });
          }
          const invoiceAmountCents = rawAmountPaid;

          const rawCurrency = data.currency;
          if (!rawCurrency || typeof rawCurrency !== 'string' || rawCurrency.trim() === '') {
            logger.error('[STRIPE RECURRING] Malformed/missing currency:', rawCurrency);
            return NextResponse.json({ error: 'Malformed invoice currency' }, { status: 500 });
          }
          const invoiceCurrency = rawCurrency.toUpperCase();

          // Extract payment identity (version-tolerant)
          const paymentIdentity = extractInvoicePaymentIdentity(data, invoiceAmountCents, invoiceCurrency);
          if ('error' in paymentIdentity) {
            logger.error('[STRIPE RECURRING] Payment identity extraction failed:', paymentIdentity);
            return NextResponse.json(
              { error: `Unsupported invoice payment shape: ${paymentIdentity.error}` },
              { status: 500 },
            );
          }

          const { paymentIntentId } = paymentIdentity;

          // Step 4: Atomic finalization RPC
          const { data: finResult, error: finErr } = await supabase.rpc(
            'finalize_stripe_recurring_charge', {
              p_subscription_id: customerSub.id,
              p_stripe_invoice_id: stripeInvoiceId,
              p_stripe_subscription_code: subscriptionId,
              p_amount_cents: invoiceAmountCents,
              p_currency: invoiceCurrency,
              p_payment_intent_id: paymentIntentId,
            });

          // Transport/DB error → retryable 5xx
          if (finErr) {
            reportFailure(finErr, { area: 'payment_webhook', op: 'stripe.recurring_finalizer_rpc', gateway: 'stripe' });
            logger.error('[STRIPE RECURRING] Finalization RPC transport error:', finErr);
            return NextResponse.json({ error: 'Finalization transport error' }, { status: 500 });
          }

          // Missing/malformed result → retryable 5xx
          if (!finResult || typeof finResult !== 'object') {
            reportFailure(new Error('finalizer malformed result'), { area: 'payment_webhook', op: 'stripe.recurring_finalizer_malformed', gateway: 'stripe' });
            logger.error('[STRIPE RECURRING] Finalization returned malformed result:', finResult);
            return NextResponse.json({ error: 'Finalization malformed result' }, { status: 500 });
          }

          // Accept only explicit success === true with boolean already_finalized
          if (finResult.success !== true || typeof finResult.already_finalized !== 'boolean') {
            reportFailure(new Error('finalizer rejected'), { area: 'payment_webhook', op: 'stripe.recurring_finalizer_rejected', gateway: 'stripe', errorCode: finResult.reason });
            logger.error('[STRIPE RECURRING] Finalization rejected or malformed:', finResult.reason ?? finResult);
            return NextResponse.json(
              { error: `Finalization rejected: ${finResult.reason ?? 'malformed_success'}` },
              { status: 500 },
            );
          }

          // Validate canonical fields before Stage 3
          if (typeof finResult.payment_id !== 'string' ||
              typeof finResult.booking_id !== 'string' ||
              typeof finResult.booking_ref !== 'string' ||
              typeof finResult.amount !== 'number' ||
              typeof finResult.currency !== 'string') {
            reportFailure(new Error('finalizer missing fields'), { area: 'payment_webhook', op: 'stripe.recurring_finalizer_fields', gateway: 'stripe' });
            logger.error('[STRIPE RECURRING] Finalization missing canonical fields:', finResult);
            return NextResponse.json({ error: 'Finalization incomplete canonical result' }, { status: 500 });
          }

          // ── Step 5: Stage 3 — runs on BOTH fresh and replay finalization ──
          try {
            const confirmResult = await sendProactiveConfirmation(supabase, {
              id: finResult.payment_id,
              amount: finResult.amount,
              booking_id: finResult.booking_id,
              invoice_id: null,
              campaign_id: null,
              reservation_id: null,
              order_id: null,
            }, '[STRIPE RECURRING]');

            // Terminal outcomes: safe to mark event processed
            if (confirmResult.status === 'completed' ||
                confirmResult.status === 'already_completed' ||
                confirmResult.status === 'not_deliverable') {
              // Stage 3 terminal — proceed to event marking
            } else {
              // 'processing' or 'retryable_failed' — leave event retryable
              logger.warn('[STRIPE RECURRING] Stage 3 not terminal:', confirmResult.status);
              return NextResponse.json(
                { error: 'Confirmation pending' },
                { status: 500 },
              );
            }
          } catch (confirmErr) {
            reportFailure(confirmErr, { area: 'payment_webhook', op: 'stripe.recurring_stage3', gateway: 'stripe' });
            logger.error('[STRIPE RECURRING] Stage 3 error:', confirmErr);
            return NextResponse.json(
              { error: 'Confirmation error' },
              { status: 500 },
            );
          }

          logger.info(`[STRIPE WEBHOOK] Customer recurring charge ${finResult.already_finalized ? 'replayed' : 'finalized'}: ${subscriptionId}, invoice: ${stripeInvoiceId}`);
        }
        // else: no Waaiio-managed subscription match — skip safely (reads succeeded)
      }
    }

    // Platform subscription: invoice.payment_failed
    if (event === 'invoice.payment_failed') {
      const subscriptionId = data.subscription as string;
      if (subscriptionId) {
        const { data: platformSub } = await findPlatformSubscription(subscriptionId);
        if (platformSub) {
          await supabase
            .from('subscriptions')
            .update({ status: 'past_due' })
            .eq('id', platformSub.id);

          // Send warning email to business owner
          const { data: business } = await supabase
            .from('businesses')
            .select('owner_id, name')
            .eq('id', platformSub.business_id)
            .single();

          if (business?.owner_id) {
            const { data: profile } = await supabase
              .from('profiles')
              .select('email')
              .eq('id', business.owner_id)
              .single();

            if (profile?.email) {
              await sendEmail({
                to: profile.email,
                subject: 'Waaiio Subscription Payment Failed',
                html: wrap(`<p>Hi,</p><p>We were unable to process the payment for your <strong>${escText(platformSub.plan)}</strong> plan for <strong>${escText(business.name)}</strong>.</p><p>Please update your payment method to avoid service interruption.</p><p>— The Waaiio Team</p>`),
              });
            }
          }

          await createAlert(supabase, {
            businessId: platformSub.business_id,
            type: 'subscription_payment_failed',
            severity: 'critical',
            title: 'Subscription Payment Failed',
            message: `Your ${platformSub.plan} plan payment failed. Please update your payment method to avoid downgrade.`,
            metadata: { subscriptionId: platformSub.id, gateway: 'stripe' },
          });

          logger.warn(`[STRIPE WEBHOOK] Platform subscription payment failed: ${subscriptionId} for business ${platformSub.business_id}`);
        }
      }
    }

    // Platform subscription: cancelled
    if (event === 'customer.subscription.deleted') {
      const stripeSubId = data.id as string;
      if (stripeSubId) {
        const { data: platformSub } = await findPlatformSubscription(stripeSubId);
        if (platformSub) {
          await supabase
            .from('subscriptions')
            .update({
              status: 'cancelled',
              cancelled_at: new Date().toISOString(),
            })
            .eq('id', platformSub.id);

          await supabase
            .from('businesses')
            .update({ subscription_tier: 'free' })
            .eq('id', platformSub.business_id);

          // Send expiry email to business owner
          const { data: business } = await supabase
            .from('businesses')
            .select('owner_id, name')
            .eq('id', platformSub.business_id)
            .single();

          if (business?.owner_id) {
            const { data: profile } = await supabase
              .from('profiles')
              .select('email')
              .eq('id', business.owner_id)
              .single();

            if (profile?.email) {
              await sendEmail({
                to: profile.email,
                subject: 'Waaiio Subscription Cancelled',
                html: wrap(`<p>Hi,</p><p>Your <strong>${escText(platformSub.plan)}</strong> plan for <strong>${escText(business.name)}</strong> has been cancelled.</p><p>Your account has been downgraded to the free tier. You can resubscribe at any time from your dashboard.</p><p>— The Waaiio Team</p>`),
              });
            }
          }

          await createAlert(supabase, {
            businessId: platformSub.business_id,
            type: 'subscription_cancelled',
            severity: 'warning',
            title: 'Subscription Cancelled',
            message: `Your ${platformSub.plan} plan has been cancelled. You have been downgraded to the free tier.`,
            metadata: { subscriptionId: platformSub.id, gateway: 'stripe' },
          });

          logger.info(`[STRIPE WEBHOOK] Platform subscription cancelled: ${stripeSubId} for business ${platformSub.business_id}`);
        }
      }
    }

    // Platform subscription: updated (status change)
    if (event === 'customer.subscription.updated') {
      const stripeSubId = data.id as string;
      const stripeStatus = data.status as string;
      if (stripeSubId && stripeStatus) {
        const { data: platformSub } = await findPlatformSubscription(stripeSubId);
        if (platformSub) {
          const statusMap: Record<string, string> = {
            active: 'active',
            past_due: 'past_due',
            canceled: 'cancelled',
            unpaid: 'past_due',
          };
          const mappedStatus = statusMap[stripeStatus];
          if (mappedStatus && mappedStatus !== platformSub.status) {
            await supabase
              .from('subscriptions')
              .update({ status: mappedStatus })
              .eq('id', platformSub.id);

            logger.info(`[STRIPE WEBHOOK] Platform subscription status updated: ${stripeSubId} → ${mappedStatus}`);
          }
        }
      }
    }

    // Stripe recurring invoice payment failed
    if (event === 'invoice.payment_failed') {
      const subscriptionId = data.subscription as string;
      if (subscriptionId) {
        const { data: subs } = await supabase
          .from('customer_subscriptions')
          .select('id, failure_count, business_id, user_id, customer_phone, customer_name, amount, currency, service_id')
          .eq('gateway_subscription_code', subscriptionId)
          .in('status', ['active', 'past_due']);

        for (const sub of subs || []) {
          const newFailCount = (sub.failure_count || 0) + 1;
          await supabase
            .from('customer_subscriptions')
            .update({
              failure_count: newFailCount,
              status: newFailCount >= 3 ? 'past_due' : 'active',
            })
            .eq('id', sub.id);

          await supabase.from('subscription_charges').insert({
            subscription_id: sub.id,
            business_id: sub.business_id,
            user_id: sub.user_id,
            amount: 0,
            currency: ((data.currency as string)?.toUpperCase()) || 'USD',
            status: 'failed',
            gateway: 'stripe',
            failure_reason: 'Payment failed',
            created_at: new Date().toISOString(),
          });

          if (sub.business_id) {
            await createAlert(supabase, {
              businessId: sub.business_id,
              type: 'subscription_payment_failed',
              severity: newFailCount >= 3 ? 'critical' : 'warning',
              title: 'Subscription Payment Failed',
              message: `Recurring Stripe payment failed (attempt ${newFailCount}). ${newFailCount >= 3 ? 'Subscription is now past due.' : 'We will retry.'}`,
              metadata: { subscriptionId: sub.id, failureCount: newFailCount, gateway: 'stripe' },
            });
          }

          // Notify customer via WhatsApp about the failed charge
          if (sub.customer_phone && sub.business_id) {
            try {
              await notifyCustomerChargeFailed(supabase, {
                subscriptionId: sub.id,
                businessId: sub.business_id,
                customerPhone: sub.customer_phone,
                amount: sub.amount,
                currency: sub.currency || 'USD',
                serviceId: sub.service_id,
                gateway: 'stripe',
              });
            } catch (notifyErr) {
              reportFailure(notifyErr, { area: 'payment_webhook', op: 'stripe.recurring_failure_notify', gateway: 'stripe', level: 'warning' });
              logger.error('[STRIPE RECURRING] Customer failure notification error:', notifyErr);
            }
          }
        }
      }
    }

    // Stripe subscription cancelled
    if (event === 'customer.subscription.deleted') {
      const subscriptionId = data.id as string;
      if (subscriptionId) {
        await supabase
          .from('customer_subscriptions')
          .update({
            status: 'cancelled',
            cancelled_at: new Date().toISOString(),
          })
          .eq('gateway_subscription_code', subscriptionId)
          .in('status', ['active', 'paused', 'past_due']);
      }
    }

    // ── Messaging top-up refund handling (#491) ──
    if (event === 'charge.refunded') {
      const chargeId = data.id as string;
      const paymentIntentId = data.payment_intent as string;
      // Stripe sends cumulative amount_refunded; extract per-refund delta from latest refund
      const refunds = (data.refunds as Record<string, unknown>)?.data as Array<Record<string, unknown>> | undefined;
      const latestRefund = refunds?.[0]; // Stripe returns newest first
      const refundId = (latestRefund?.id as string) || `stripe_refund_${eventId}`;
      const thisRefundAmount = (latestRefund?.amount as number) || (data.amount_refunded as number);
      let topupHandled = false;

      if (chargeId && thisRefundAmount > 0) {
        // Look up purchase (completed or partially_refunded — both accept further refunds)
        const { data: topupPurchase } = await supabase
          .from('messaging_topup_purchases')
          .select('id, status, package_amount_minor, gateway')
          .eq('gateway', 'stripe')
          .or(`provider_checkout_id.eq.${sanitizeFilterValue(chargeId)},provider_reference.eq.${sanitizeFilterValue(paymentIntentId || chargeId)}`)
          .in('status', ['completed', 'partially_refunded', 'review'])
          .maybeSingle();

        if (topupPurchase) {
          topupHandled = true;
          const { data: refundResult, error: refundErr } = await supabase.rpc(
            'process_topup_refund',
            { p_purchase_id: topupPurchase.id, p_provider_refund_id: refundId, p_this_refund_amount_minor: thisRefundAmount },
          );

          if (refundErr) {
            reportFailure(refundErr, { area: 'payment_webhook', op: 'stripe.topup_refund_rpc', gateway: 'stripe' });
            logger.error('[STRIPE-WEBHOOK] messaging_topup refund RPC error', { purchaseId: topupPurchase.id, error: refundErr });
            return NextResponse.json({ error: 'Top-up refund RPC failed' }, { status: 500 });
          }

          logger.info('[STRIPE-WEBHOOK] messaging_topup refund processed', {
            purchaseId: topupPurchase.id,
            refundId,
            thisRefundAmount,
            result: refundResult,
          });
        }
      }

      // ── Provider refund on a sale Waaiio holds (chargeback pickup F1) ──
      if (!topupHandled) {
        const picked = await pickupStripeChargeRefunded(supabase, data);
        if (picked === 'retry') return NextResponse.json({ error: 'Refund pickup failed' }, { status: 500 });
      }
    }

    // ── Messaging top-up dispute handling (#491) ──
    if (event === 'charge.dispute.created') {
      const disputedCharge = data.charge as string;
      const disputeAmountCents = data.amount as number;
      const disputePaymentIntent = data.payment_intent as string;
      const disputeId = (data.id as string) || `stripe_dispute_${eventId}`;
      let topupHandled = false;

      if (disputedCharge && disputeAmountCents > 0) {
        const { data: topupPurchase } = await supabase
          .from('messaging_topup_purchases')
          .select('id, status, package_amount_minor, gateway')
          .eq('gateway', 'stripe')
          .or(`provider_checkout_id.eq.${sanitizeFilterValue(disputedCharge)},provider_reference.eq.${sanitizeFilterValue(disputePaymentIntent || disputedCharge)}`)
          .in('status', ['completed', 'partially_refunded', 'review'])
          .maybeSingle();

        if (topupPurchase) {
          topupHandled = true;
          const { data: refundResult, error: refundErr } = await supabase.rpc(
            'process_topup_refund',
            { p_purchase_id: topupPurchase.id, p_provider_refund_id: disputeId, p_this_refund_amount_minor: disputeAmountCents },
          );

          if (refundErr) {
            reportFailure(refundErr, { area: 'payment_webhook', op: 'stripe.topup_dispute_rpc', gateway: 'stripe' });
            logger.error('[STRIPE-WEBHOOK] messaging_topup dispute RPC error', { purchaseId: topupPurchase.id, error: refundErr });
            return NextResponse.json({ error: 'Top-up dispute RPC failed' }, { status: 500 });
          }

          // Override to disputed status after RPC (dispute is terminal)
          if (refundResult?.processed) {
            await supabase
              .from('messaging_topup_purchases')
              .update({ status: 'disputed' })
              .eq('id', topupPurchase.id);
          }

          logger.info('[STRIPE-WEBHOOK] messaging_topup dispute processed', {
            purchaseId: topupPurchase.id,
            disputeId,
            disputeAmount: disputeAmountCents,
            result: refundResult,
          });
        }
      }

      // ── Chargeback on a sale Waaiio holds (chargeback pickup F2) ──
      if (!topupHandled) {
        const picked = await pickupStripeDisputeCreated(supabase, data);
        if (picked === 'retry') return NextResponse.json({ error: 'Dispute pickup failed' }, { status: 500 });
      }
    }

    // ── Dispute outcome: logged only, nothing stored (chargeback pickup F3, S6) ──
    if (event === 'charge.dispute.closed') {
      logger.info('[STRIPE-WEBHOOK] dispute closed', { disputeId: data.id, charge: data.charge, status: data.status });
    }

    // Mark event as processed AFTER all financial writes succeeded
    if (eventId) {
      await supabase
        .from('processed_webhook_events')
        .upsert(
          { event_id: `stripe-${eventId}`, gateway: 'stripe', event_type: `stripe_${event}`, processed_at: new Date().toISOString() },
          { onConflict: 'event_id', ignoreDuplicates: true },
        );
    }

    return NextResponse.json({ received: true });
  } catch (error) {
    Sentry.captureException(error);

    // Mark event as failed so Stripe retries
    if (eventId) {
      try {
        const supabase = createServiceClient();
        await supabase.from('processed_webhook_events')
          .update({
            status: 'failed',
            last_error: String(error).slice(0, 500),
            last_attempted_at: new Date().toISOString(),
          })
          .eq('event_id', `stripe-${eventId}`);
      } catch {
        // Best-effort — don't mask the original error
      }
    }

    // Return 500 so Stripe retries
    return NextResponse.json({ error: 'Processing failed' }, { status: 500 });
  }
}
