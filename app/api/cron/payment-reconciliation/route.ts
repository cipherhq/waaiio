import { isTitanDvaPayment } from '@/lib/payments/titan-dva/payment-marker';
import { confirmTaxPaymentFailure } from '@/lib/payments/tax-authority';
import { NextResponse, type NextRequest } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { createServiceClient } from '@/lib/supabase/service';
import { verifyCronAuth } from '@/lib/cron-auth';
import { processSuccessfulPayment } from '@/lib/payments/process-success';

/** Validate a resumable checkout URL: must be a parseable http(s) URL string. */
function isValidCheckoutUrl(v: unknown): v is string {
  if (typeof v !== 'string' || !v) return false;
  try { const u = new URL(v); return u.protocol === 'http:' || u.protocol === 'https:'; }
  catch { return false; }
}
import { sendProactiveConfirmation } from '@/lib/payments/send-confirmation';
import { sendLatePaymentNotices } from '@/lib/payments/late-payment-notices';
import { CUSTOMER_NOTICE_APPROVED } from '@/lib/payments/late-payment-customer-notice';
import { logger } from '@/lib/logger';
import { createCronLogger } from '@/lib/observability/cron';

/**
 * Late payment part 3 (L3, S11): send the outstanding shop (F20) and admin (LU1)
 * notices for open late or payment-review cases. An internal-review case is admin-
 * list-only (r6.1 §4), so it is never swept. A record matches while its shop or admin
 * notice is unsent. Bounded; late cases are rare so this is usually empty. Each notice
 * is idempotent at the database (M616), so a concurrent run never double-sends. Never
 * throws.
 */
async function sweepLatePaymentNotices(supabase: ReturnType<typeof createServiceClient>): Promise<void> {
  try {
    const { data, error } = await supabase
      .from('late_payments')
      .select('id')
      .eq('customer_notice_route', 'l4')
      .in('kind', ['late', 'payment_review'])
      .in('state', ['open', 'refund_started'])
      // L4 (F16, S11): also a customer notice still due (a case younger than 24 hours),
      // only once the customer notice is approved (held rows must not crowd the sweep).
      .or(CUSTOMER_NOTICE_APPROVED
        ? `shop_notice_sent_at.is.null,admin_email_sent_at.is.null,and(customer_notice_sent_at.is.null,created_at.gt.${new Date(Date.now() - 24 * 3600 * 1000).toISOString()})`
        : 'shop_notice_sent_at.is.null,admin_email_sent_at.is.null')
      .order('created_at', { ascending: true })
      .limit(50);
    if (error) throw new Error(`late_notice_sweep_read_failed: ${error.message}`);
    for (const r of (data ?? []) as { id: string }[]) {
      await sendLatePaymentNotices(supabase, r.id);
    }
  } catch (err) {
    Sentry.captureException(err, { tags: { op: 'late_payment.notice_sweep' } });
    logger.error('[LATE PAYMENT] Notice sweep failed', { error: (err as Error).message });
  }
}

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * Payment Reconciliation Cron
 *
 * Finds payments stuck in 'pending' for 2+ hours and verifies them against
 * the payment gateway. If the gateway says paid, we process the payment.
 * If the gateway says failed/expired, we mark it failed.
 *
 * Runs every 4 hours: "0 *​/4 * * *"
 */
export async function GET(request: NextRequest) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;

  const cron = createCronLogger('payment-reconciliation');
  cron.started();

  try {
  const supabase = createServiceClient();

  // Late payment part 3 (L3, S11): send any outstanding shop/admin notices for open
  // late cases. Independent of reconciliation (those payments are excluded below) and
  // idempotent — each notice is claimed, sent once, then stamped (M616). Runs first so
  // the early "no stale payments" return below does not skip it. Never throws.
  await sweepLatePaymentNotices(supabase);

  const twoHoursAgo = new Date();
  twoHoursAgo.setHours(twoHoursAgo.getHours() - 2);

  // Find payments needing reconciliation:
  // A. Stale pending payments (provider may have been paid)
  // B. New-authority success + incomplete Stage 2 (finalization_completed_at IS NULL)
  // C. New-authority success + Stage 2 complete + incomplete Stage 3 (confirmation_sent_at IS NULL)
  //    but NOT not_deliverable (terminal — no contact info to retry with)
  const { data: stalePayments, error: queryError } = await supabase
    .from('payments')
    .select('id, amount, gateway, gateway_reference, booking_id, invoice_id, campaign_id, order_id, metadata, status, payment_authority_version, finalization_completed_at, confirmation_sent_at, fee_policy_version, provider_init_state, tax_allocation, late_payments!left(id)')
    .or(`status.eq.pending,and(status.eq.success,payment_authority_version.not.is.null,finalization_completed_at.is.null),and(status.eq.success,payment_authority_version.not.is.null,finalization_completed_at.not.is.null,confirmation_sent_at.is.null,confirmation_terminal_reason.is.null)`)
    // Late payment part 2 (S15d): a payment with a late, payment-review or internal-review
    // record is never reprocessed, so it never takes one of the 50 places.
    .is('late_payments', null)
    .or('metadata->>dva.is.null,metadata->>dva.neq.true')
    .lt('created_at', twoHoursAgo.toISOString())
    .limit(50);

  if (queryError) {
    cron.failed(queryError);
    return NextResponse.json({ ok: false, error: 'Query failed' }, { status: 500 });
  }

  if (!stalePayments || stalePayments.length === 0) {
    cron.completed({ processedCount: 0 });
    return NextResponse.json({ ok: true, processed: 0 });
  }

  // ── #264: V1 dispatched recovery ──
  // Three-way outcome per payment: found / definitively absent / ambiguous.
  // found+paid → CAS+reconcile. found+artifact → CAS+URL. found+terminal → CAS to failed.
  // absent → exact replay on same row if init params available, else quarantine.
  // ambiguous → no action (quarantine after 24h).
  const { data: dispatchedPayments, error: dispatchQueryErr } = await supabase
    .from('payments')
    .select('id, gateway, gateway_reference, metadata, provider_init_state, fee_policy_version, created_at, amount, currency, tax_allocation')
    .or('fee_policy_version.eq.1,tax_allocation.not.is.null,campaign_id.not.is.null')
    .eq('provider_init_state', 'dispatched')
    .or('metadata->>dva.is.null,metadata->>dva.neq.true')
    .eq('status', 'pending')
    .neq('gateway_status', 'dispatched_quarantine')
    .lt('created_at', twoHoursAgo.toISOString())
    .limit(20);

  // Structural skip on query error (even if partial data returned)
  if (dispatchQueryErr) {
    logger.error('[CRON] Dispatched recovery query error — skipping all recovery', { dispatchQueryErr });
  } else if (dispatchedPayments && dispatchedPayments.length > 0) {
    for (const dp of dispatchedPayments) {
      try {
        const meta = (dp.metadata || {}) as Record<string, unknown>;
        if (isTitanDvaPayment(meta)) continue;
        const clientRef = (meta.reference_code as string) || dp.gateway_reference;
        const paymentAge = Date.now() - new Date(dp.created_at as string).getTime();

        // Helper: checked CAS — returns true only on exactly one affected row
        const checkedCAS = async (updates: Record<string, unknown>): Promise<boolean> => {
          const { data: rows, error: casErr } = await supabase.from('payments')
            .update(updates)
            .eq('id', dp.id).eq('provider_init_state', 'dispatched')
            .select('id');
          return !casErr && rows != null && rows.length === 1;
        };

        // Helper: checked terminal transition for provider-proven failure
        const checkedTerminal = async (reason: string): Promise<boolean> => {
          if(dp.tax_allocation){
            if(!['failed','abandoned','expired'].includes(reason))return false;
            return confirmTaxPaymentFailure(supabase,dp.id,dp.gateway,dp.gateway_reference,reason as 'failed'|'abandoned'|'expired');
          }
          const { data: rows, error: err } = await supabase.from('payments')
            .update({ status: 'failed', gateway_status: `provider_terminal_${reason}` })
            .eq('id', dp.id).eq('provider_init_state', 'dispatched').eq('status', 'pending')
            .select('id');
          return !err && rows != null && rows.length === 1;
        };

        // Track outcome so quarantine runs regardless of provider path
        let resolved = false; // true if CAS/terminal succeeded

        if (dp.gateway === 'paystack') {
          const paystackKey = process.env.PAYSTACK_SECRET_KEY;
          if (paystackKey) {
            try {
              const res = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(clientRef)}`, {
                headers: { Authorization: `Bearer ${paystackKey}` },
                signal: AbortSignal.timeout(15000),
              });
              if (res.ok) {
                const data = await res.json();
                if (data?.data?.status === 'success') {
                  // Found + paid → CAS to provider_confirmed + reconcile
                  resolved = await checkedCAS({ provider_init_state: 'provider_confirmed' });
                  if (resolved) {
                    const { reconcilePayment: rp } = await import('@/lib/payments/reconcile');
                    await rp(supabase, dp.id, 'cron');
                  }
                } else if (data?.data?.status === 'abandoned' || data?.data?.status === 'failed') {
                  // Found + terminal provider failure → checked terminal transition
                  resolved = await checkedTerminal(data.data.status);
                } else if (isValidCheckoutUrl(data?.data?.authorization_url)) {
                  // Found + unpaid with valid resumable artifact → CAS with URL
                  resolved = await checkedCAS({ provider_init_state: 'provider_confirmed', metadata: { ...meta, checkout_url: data.data.authorization_url } });
                } else if (data?.status === false && data?.message === 'Transaction reference not found') {
                  // Definitively absent — no replay in this PR (exact request-builder not yet factored).
                  // Remain dispatched → quarantine-eligible. No POST, no fresh logical payment.
                }
                // else: unrecognized → ambiguous
              }
              // else: HTTP error → ambiguous (resolved stays false, quarantine may apply)
            } catch { /* fetch error → ambiguous */ }
          }
        } else if (dp.gateway === 'flutterwave') {
          const fwKey = process.env.FLUTTERWAVE_SECRET_KEY;
          if (fwKey) {
            try {
              const res = await fetch(`https://api.flutterwave.com/v3/transactions/verify_by_reference?tx_ref=${encodeURIComponent(clientRef)}`, {
                headers: { Authorization: `Bearer ${fwKey}` },
                signal: AbortSignal.timeout(15000),
              });
              if (res.ok) {
                const data = await res.json();
                if (data?.data?.status === 'successful') {
                  resolved = await checkedCAS({ provider_init_state: 'provider_confirmed' });
                  if (resolved) {
                    const { reconcilePayment: rp } = await import('@/lib/payments/reconcile');
                    await rp(supabase, dp.id, 'cron');
                  }
                } else if (data?.data?.status === 'failed') {
                  resolved = await checkedTerminal('failed');
                } else if (isValidCheckoutUrl(data?.data?.link)) {
                  resolved = await checkedCAS({ provider_init_state: 'provider_confirmed', metadata: { ...meta, checkout_url: data.data.link } });
                } else if (data?.status === 'error' && data?.message === 'No transaction was found for this id') {
                  // Definitively absent — no replay in this PR (exact request-builder not yet factored).
                  // Remain dispatched → quarantine-eligible.
                }
              }
            } catch { /* ambiguous */ }
          }
        } else if (dp.gateway === 'stripe') {
          const stripeKey = process.env.STRIPE_SECRET_KEY;

          // #375/#353: Saved-card PaymentIntent recovery — delegated to shared helper.
          // Same payment row, same stored pi_params, same sc_charge_ idempotency key.
          if (meta.saved_method === true && stripeKey) {
            try {
              const { recoverDispatchedSavedCardPayment } = await import('@/lib/payments/saved-card-recovery');
              const scResult = await recoverDispatchedSavedCardPayment(supabase, dp.id);
              // Map shared helper outcome to the cron's resolved flag
              if (scResult.outcome === 'succeeded' || scResult.outcome === 'already_resolved'
                || scResult.outcome === 'provider_confirmed' || scResult.outcome === 'declined'
                || scResult.outcome === 'quarantined') {
                resolved = true;
              } else if (scResult.outcome === 'requires_action') {
                // CAS already bound PI ID — mark resolved so quarantine doesn't fire
                resolved = true;
              }
              // 'indeterminate' / 'error' → resolved stays false (quarantine-eligible)
            } catch (scErr) {
              logger.error('[CRON] Saved-card recovery helper error', { paymentId: dp.id, error: String(scErr) });
              // remain dispatched — quarantine-eligible
            }
          } else {
          // Stripe Checkout Session recovery (existing path, unchanged)
          if (stripeKey) {
            try {
              const createdAt = Math.floor(new Date(dp.created_at as string).getTime() / 1000);
              const matches: Array<{ id: string; url: string }> = [];
              let malformedCandidates = 0; // matching client_reference_id but invalid id/url
              let startingAfter: string | undefined;
              let pages = 0;
              const MAX_PAGES = 5;
              let searchComplete = true;

              // Bounded pagination over narrow created window
              while (pages < MAX_PAGES) {
                pages++;
                let url = `https://api.stripe.com/v1/checkout/sessions?created[gte]=${createdAt - 60}&created[lte]=${createdAt + 300}&limit=20`;
                if (startingAfter) url += `&starting_after=${startingAfter}`;
                const res = await fetch(url, {
                  headers: { Authorization: `Bearer ${stripeKey}` },
                  signal: AbortSignal.timeout(15000),
                });
                if (!res.ok) { searchComplete = false; break; }
                let list: Record<string, unknown>;
                try { list = await res.json(); } catch { searchComplete = false; break; }
                // Validate List response shape — malformed provider shape is ambiguous
                if (!Array.isArray(list.data) || typeof list.has_more !== 'boolean') {
                  searchComplete = false; break;
                }
                const sessions = list.data as Array<Record<string, unknown>>;
                for (const s of sessions) {
                  if (s.client_reference_id === clientRef) {
                    if (typeof s.id === 'string' && s.id && isValidCheckoutUrl(s.url)) {
                      matches.push({ id: s.id, url: s.url as string });
                    } else {
                      // Matching reference but malformed identity/artifact → ambiguous
                      malformedCandidates++;
                    }
                  }
                }
                // has_more=true + empty page = ambiguous (no valid continuation)
                if (list.has_more && sessions.length === 0) { searchComplete = false; break; }
                if (!list.has_more) break; // search exhausted normally
                const lastId = sessions[sessions.length - 1]?.id;
                if (typeof lastId !== 'string' || !lastId) { searchComplete = false; break; }
                startingAfter = lastId;
                // If this is the last allowed page and has_more is true → incomplete
                if (pages >= MAX_PAGES && list.has_more) { searchComplete = false; break; }
              }

              // Only CAS when search completed + exactly one valid match + no malformed candidates
              if (searchComplete && matches.length === 1 && malformedCandidates === 0) {
                resolved = await checkedCAS({
                  gateway_reference: matches[0].id,
                  provider_init_state: 'provider_confirmed',
                  metadata: { ...meta, checkout_url: matches[0].url, stripe_session_id: matches[0].id },
                });
              }
              // zero, multiple, no url, or pagination error → ambiguous
            } catch { /* ambiguous */ }
          }
          } // close saved-card else branch
        }
        // Square/PayPal: no cron recovery (cannot safely re-POST). Webhook-only.

        // Quarantine: old dispatched rows that were not resolved by any path above
        if (!resolved && paymentAge > 24 * 60 * 60 * 1000) {
          const { data: stillRow, error: rereadErr } = await supabase.from('payments')
            .select('provider_init_state').eq('id', dp.id).single();
          if (!rereadErr && stillRow?.provider_init_state === 'dispatched') {
            const { error: qErr, data: qRows } = await supabase.from('payments')
              .update({ gateway_status: 'dispatched_quarantine' })
              .eq('id', dp.id).eq('provider_init_state', 'dispatched')
              .select('id');
            if (qErr || !qRows || qRows.length !== 1) {
              logger.error('[CRON] Quarantine CAS failed', { paymentId: dp.id, qErr, rows: qRows?.length });
            }
          }
        }
      } catch (recoveryErr) {
        logger.error('[CRON] V1 dispatched recovery error', { paymentId: dp.id, error: String(recoveryErr) });
      }
    }
  }

  let reconciled = 0;
  let markedFailed = 0;
  let errors = 0;

  const { reconcilePayment } = await import('@/lib/payments/reconcile');

  for (const payment of stalePayments) {
    // #264: Skip v1 dispatched rows — the dedicated dispatched-recovery block owns them.
    // They must not enter ordinary reconciliation until the exact checked transition succeeds.
    const sp = payment as Record<string, unknown>;
    if (isTitanDvaPayment(sp.metadata)) continue;
    if ((sp.fee_policy_version === 1 || sp.tax_allocation || sp.campaign_id) && sp.provider_init_state === 'dispatched') {
      continue;
    }

    try {
      // M394/Phase 2D: Direct bank-transfer recovery — no provider verification needed
      const payMeta = ((payment as any).metadata || {}) as Record<string, unknown>;
      if (payment.gateway === 'direct' && payment.status === 'success'
          && (payment as any).payment_authority_version != null
          && payMeta._direct_transfer === true) {
        const { resumeSuccessfulPaymentFinalization } = await import('@/lib/payments/authority');
        const { processSuccessfulPayment } = await import('@/lib/payments/process-success');
        const { sendProactiveConfirmation } = await import('@/lib/payments/send-confirmation');
        const lifecycle = await resumeSuccessfulPaymentFinalization(
          supabase, payment.id,
          (sb, pay) => processSuccessfulPayment(sb, pay),
          (sb, pay, opts) => sendProactiveConfirmation(sb, pay, { logPrefix: '[CRON-DIRECT-RECOVERY]', exactEntityFamily: opts?.exactEntityFamily }),
        );
        if (lifecycle.status === 'completed' || lifecycle.status === 'already_completed') {
          reconciled++;
          logger.info(`[PAYMENT-RECONCILIATION] Direct transfer recovery completed: ${payment.id}`);
        } else if (lifecycle.status === 'processing' || lifecycle.status === 'retryable_failed') {
          // Leave for future retry
          logger.info(`[PAYMENT-RECONCILIATION] Direct transfer ${payment.id} ${lifecycle.status}: ${lifecycle.reason} — leaving for next cycle`);
        } else if (lifecycle.status === 'rejected' || lifecycle.status === 'not_deliverable') {
          // Unexpected for a durable direct order — high-severity alert
          logger.error(`[PAYMENT-RECONCILIATION] UNEXPECTED: Direct transfer ${payment.id} returned ${lifecycle.status}: ${lifecycle.reason}`);
          Sentry.captureException(
            new Error(`Direct transfer unexpected status: ${lifecycle.status} / ${lifecycle.reason}`),
            { tags: { component: 'payment-reconciliation', operation: 'direct-recovery' }, extra: { paymentId: payment.id } },
          );
        }
        continue;
      }

      // Use canonical reconciliation (provider adapter + Payment Authority)
      const result = await reconcilePayment(supabase, payment.id, 'cron');

      if (result.lifecycle?.status === 'completed' || result.lifecycle?.status === 'already_completed') {
        reconciled++;
        logger.info(`[PAYMENT-RECONCILIATION] Reconciled payment ${payment.id} (${payment.gateway})`);
      } else if (result.providerOutcome === 'not_paid'
        && sp.tax_allocation && payment.gateway === 'stripe' && payment.status === 'pending'
        && typeof payment.gateway_reference === 'string' && payment.gateway_reference.startsWith('cs_')
        && await verifyStripePayment(payment.gateway_reference) === 'expired') {
        // Taxed sale (#980) whose Stripe checkout has expired (a missed webhook):
        // Stripe proves it ended, so release the hold and let the customer pay again.
        if (await confirmTaxPaymentFailure(supabase, payment.id, 'stripe', payment.gateway_reference, 'expired')) markedFailed++;
      } else if (result.providerOutcome === 'not_paid') {
        // Generic not_paid is NOT proof of terminal failure.
        // Leave as pending — provider may still be processing, or the check was ambiguous.
        // Do NOT destructively mark as failed from ambiguous provider state.
        logger.info(`[PAYMENT-RECONCILIATION] Payment ${payment.id} not confirmed by provider — leaving for next cycle`);
      } else if (result.providerOutcome === 'retryable_error' || result.providerOutcome === 'config_error') {
        // Transient/config error — leave for next cycle, do not mark failed
        logger.info(`[PAYMENT-RECONCILIATION] Payment ${payment.id} provider ${result.providerOutcome} — leaving for next cycle`);
      }
      // retryable/config errors: leave payment for next cron cycle
    } catch (err) {
      errors++;
      logger.error(`[PAYMENT-RECONCILIATION] Error reconciling payment ${payment.id}:`, err);
      Sentry.captureException(err, {
        tags: { component: 'payment-reconciliation', gateway: payment.gateway },
        extra: { paymentId: payment.id, reference: payment.gateway_reference },
      });
    }
  }

  cron.completed({
    processedCount: stalePayments.length,
    successCount: reconciled,
    failureCount: markedFailed + errors,
    skippedCount: stalePayments.length - reconciled - markedFailed - errors,
  });

  return NextResponse.json({
    ok: true,
    total: stalePayments.length,
    reconciled,
    markedFailed,
    errors,
  });
  } catch (error) {
    cron.failed(error);
    throw error; // Preserve existing propagation behavior
  }
}

type GatewayVerifyResult = 'paid' | 'pending' | 'failed' | 'expired';

async function verifyWithGateway(
  gateway: string,
  reference: string,
): Promise<GatewayVerifyResult> {
  if (gateway === 'stripe') {
    return verifyStripePayment(reference);
  }
  if (gateway === 'paystack') {
    return verifyPaystackPayment(reference);
  }
  return 'pending'; // Unknown gateway — leave as-is
}

async function verifyStripePayment(reference: string): Promise<GatewayVerifyResult> {
  const stripeKey = process.env.STRIPE_SECRET_KEY;
  if (!stripeKey) return 'pending'; // Can't verify without key

  // Determine if reference is a checkout session (cs_) or payment intent (pi_)
  const isSession = reference.startsWith('cs_');
  const endpoint = isSession
    ? `https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(reference)}`
    : `https://api.stripe.com/v1/payment_intents/${encodeURIComponent(reference)}`;

  const response = await fetch(endpoint, {
    headers: { Authorization: `Bearer ${stripeKey}` },
    signal: AbortSignal.timeout(15000),
  });

  if (!response.ok) {
    // If 404, the session/intent doesn't exist — treat as failed
    if (response.status === 404) return 'failed';
    throw new Error(`Stripe API error: ${response.status}`);
  }

  const data = await response.json();

  if (isSession) {
    // Checkout session statuses
    if (data.payment_status === 'paid') return 'paid';
    if (data.status === 'expired') return 'expired';
    return 'pending';
  } else {
    // Payment intent statuses
    if (data.status === 'succeeded') return 'paid';
    if (data.status === 'canceled') return 'failed';
    if (data.status === 'requires_payment_method') return 'failed';
    return 'pending';
  }
}

async function verifyPaystackPayment(reference: string): Promise<GatewayVerifyResult> {
  const paystackKey = process.env.PAYSTACK_SECRET_KEY;
  if (!paystackKey) return 'pending'; // Can't verify without key

  const response = await fetch(
    `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
    {
      headers: { Authorization: `Bearer ${paystackKey}` },
      signal: AbortSignal.timeout(15000),
    },
  );

  if (!response.ok) {
    if (response.status === 404) return 'failed';
    throw new Error(`Paystack API error: ${response.status}`);
  }

  const data = await response.json();
  const status = data?.data?.status;

  if (status === 'success') return 'paid';
  if (status === 'failed' || status === 'abandoned') return 'failed';
  if (status === 'reversed') return 'failed';
  return 'pending';
}
