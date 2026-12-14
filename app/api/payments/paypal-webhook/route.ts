import { NextResponse, type NextRequest } from 'next/server';
import { createHmac, timingSafeEqual } from 'crypto';
import * as Sentry from '@sentry/nextjs';
import { createServiceClient } from '@/lib/supabase/service';
import { logger } from '@/lib/logger';
import { createAlert } from '@/lib/alerts/create-alert';
import { processSuccessfulPayment } from '@/lib/payments/process-success';
import { sendProactiveConfirmation } from '@/lib/payments/send-confirmation';
import { markFirstFailed, firePaymentFailedOnce } from '@/lib/bot/automation/payment-failed-automation';

export const maxDuration = 60;

const PAYPAL_WEBHOOK_ID = process.env.PAYPAL_WEBHOOK_ID || '';
const PAYPAL_CLIENT_ID = process.env.PAYPAL_CLIENT_ID || '';
const PAYPAL_CLIENT_SECRET = process.env.PAYPAL_CLIENT_SECRET || '';
const PAYPAL_ENVIRONMENT = process.env.PAYPAL_ENVIRONMENT || 'sandbox';

function getPayPalBaseUrl(): string {
  return PAYPAL_ENVIRONMENT === 'production'
    ? 'https://api-m.paypal.com'
    : 'https://api-m.sandbox.paypal.com';
}

/**
 * Verify PayPal webhook signature using PayPal's verification API.
 * PayPal uses a complex CRC32 + certificate chain — easier to use their endpoint.
 */
async function verifyPayPalWebhook(
  headers: Headers,
  rawBody: string,
): Promise<boolean> {
  if (!PAYPAL_WEBHOOK_ID || !PAYPAL_CLIENT_ID || !PAYPAL_CLIENT_SECRET) return false;

  try {
    // Get access token
    const tokenRes = await fetch(`${getPayPalBaseUrl()}/v1/oauth2/token`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${PAYPAL_CLIENT_ID}:${PAYPAL_CLIENT_SECRET}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: 'grant_type=client_credentials',
      signal: AbortSignal.timeout(10000),
    });
    const tokenData = await tokenRes.json() as { access_token?: string };
    if (!tokenData.access_token) return false;

    // Call PayPal's webhook verification endpoint
    const verifyRes = await fetch(`${getPayPalBaseUrl()}/v1/notifications/verify-webhook-signature`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenData.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        auth_algo: headers.get('paypal-auth-algo') || '',
        cert_url: headers.get('paypal-cert-url') || '',
        transmission_id: headers.get('paypal-transmission-id') || '',
        transmission_sig: headers.get('paypal-transmission-sig') || '',
        transmission_time: headers.get('paypal-transmission-time') || '',
        webhook_id: PAYPAL_WEBHOOK_ID,
        webhook_event: JSON.parse(rawBody),
      }),
      signal: AbortSignal.timeout(10000),
    });

    const verifyData = await verifyRes.json() as { verification_status?: string };
    return verifyData.verification_status === 'SUCCESS';
  } catch (err) {
    logger.error('[PAYPAL WEBHOOK] Signature verification error:', err);
    return false;
  }
}

export async function POST(request: NextRequest) {
  let eventId: string | null = null;
  try {
    const rawBody = await request.text();

    // Fail-closed: reject if webhook is not configured
    if (!PAYPAL_WEBHOOK_ID || !PAYPAL_CLIENT_ID || !PAYPAL_CLIENT_SECRET) {
      logger.error('[PAYPAL WEBHOOK] PayPal credentials not configured — rejecting');
      return NextResponse.json({ message: 'Webhook not configured' }, { status: 500 });
    }

    const isValid = await verifyPayPalWebhook(request.headers, rawBody);
    if (!isValid) {
      logger.warn('[PAYPAL WEBHOOK] Invalid signature — rejecting');
      return NextResponse.json({ message: 'Invalid signature' }, { status: 401 });
    }

    const body = JSON.parse(rawBody);
    const eventType = body.event_type as string;
    const resource = body.resource as Record<string, unknown> | undefined;

    if (!resource) {
      return NextResponse.json({ received: true });
    }

    const supabase = createServiceClient();

    // Idempotency: check if already processed (mark AFTER processing succeeds)
    eventId = (body.id as string) || null;
    if (eventId) {
      const { data: existingEvent } = await supabase
        .from('processed_webhook_events')
        .select('id')
        .eq('event_id', `paypal-${eventId}`)
        .maybeSingle();

      if (existingEvent) {
        return NextResponse.json({ received: true, duplicate: true });
      }
    }

    // CHECKOUT.ORDER.APPROVED — customer approved, need to capture
    if (eventType === 'CHECKOUT.ORDER.APPROVED') {
      const orderId = resource.id as string;
      if (!orderId) return NextResponse.json({ received: true });

      // Capture the payment
      try {
        const tokenRes = await fetch(`${getPayPalBaseUrl()}/v1/oauth2/token`, {
          method: 'POST',
          headers: {
            Authorization: `Basic ${Buffer.from(`${PAYPAL_CLIENT_ID}:${PAYPAL_CLIENT_SECRET}`).toString('base64')}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: 'grant_type=client_credentials',
          signal: AbortSignal.timeout(10000),
        });
        const tokenData = await tokenRes.json() as { access_token?: string };
        if (tokenData.access_token) {
          await fetch(`${getPayPalBaseUrl()}/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${tokenData.access_token}`,
              'Content-Type': 'application/json',
            },
            body: '{}',
            signal: AbortSignal.timeout(15000),
          });
        }
      } catch (captureErr) {
        logger.error('[PAYPAL WEBHOOK] Auto-capture failed:', captureErr);
      }
    }

    // PAYMENT.CAPTURE.COMPLETED — payment fully captured (success)
    if (eventType === 'PAYMENT.CAPTURE.COMPLETED') {
      const captureAmount = resource.amount as { value?: string; currency_code?: string } | undefined;
      const webhookAmount = captureAmount?.value ? parseFloat(captureAmount.value) : 0;

      // The supplementary_data contains the order ID that links to our payment record
      const supplementaryData = resource.supplementary_data as Record<string, unknown> | undefined;
      const relatedIds = supplementaryData?.related_ids as Record<string, string> | undefined;
      const orderId = relatedIds?.order_id || '';

      // Also check custom_id fallback
      const purchaseUnits = (resource as Record<string, unknown>).purchase_units as Array<{ reference_id?: string }> | undefined;
      const referenceId = purchaseUnits?.[0]?.reference_id;

      // Find payment by PayPal order ID
      let payment: { id: string; booking_id: string | null; order_id: string | null; amount: number; status: string; gateway_reference?: string; payment_authority_version?: number; finalization_completed_at?: string } | null = null;

      if (orderId) {
        const { data } = await supabase
          .from('payments')
          .select('id, booking_id, order_id, amount, status, gateway_reference, payment_authority_version, finalization_completed_at')
          .eq('gateway_reference', orderId)
          .eq('gateway', 'paypal')
          .maybeSingle();
        payment = data;
      }

      if (!payment && orderId) {
        const { data: payments } = await supabase
          .from('payments')
          .select('id, booking_id, order_id, amount, status, metadata, gateway_reference, payment_authority_version, finalization_completed_at')
          .eq('gateway', 'paypal');

        payment = payments?.find(p => {
          const meta = p.metadata as Record<string, string> | null;
          return meta?.paypal_order_id === orderId;
        }) || null;
      }

      // #264: V1 dispatched recovery — authoritative Order read for Capture events.
      // PAYMENT.CAPTURE.COMPLETED resource is a Capture, not an Order.
      // Read the Order to get purchase_units[].reference_id (= referenceCode).
      // #264: V1 dispatched recovery — authoritative Order read with explicit outcome tracking.
      // Outcomes: waaiio_ref_found | success_no_waaiio_ref | retryable_error
      let orderReadOutcome: 'waaiio_ref_found' | 'success_no_waaiio_ref' | 'retryable_error' | 'not_attempted' = 'not_attempted';
      let recoveredRef: string | null = null;
      if (!payment && orderId) {
        try {
          const ppEnv = process.env.PAYPAL_ENVIRONMENT || 'sandbox';
          const ppBase = ppEnv === 'sandbox' ? 'https://api-m.sandbox.paypal.com' : 'https://api-m.paypal.com';
          const ppClientId = process.env.PAYPAL_CLIENT_ID;
          const ppSecret = process.env.PAYPAL_CLIENT_SECRET;
          if (ppClientId && ppSecret) {
            const tokenRes = await fetch(`${ppBase}/v1/oauth2/token`, {
              method: 'POST',
              headers: { Authorization: `Basic ${Buffer.from(`${ppClientId}:${ppSecret}`).toString('base64')}`, 'Content-Type': 'application/x-www-form-urlencoded' },
              body: 'grant_type=client_credentials',
              signal: AbortSignal.timeout(15000),
            });
            if (!tokenRes.ok) {
              orderReadOutcome = 'retryable_error';
            } else {
              const { access_token } = await tokenRes.json();
              const orderRes = await fetch(`${ppBase}/v2/checkout/orders/${orderId}`, {
                headers: { Authorization: `Bearer ${access_token}` },
                signal: AbortSignal.timeout(15000),
              });
              if (orderRes.ok) {
                const orderData = await orderRes.json();
                const units = orderData.purchase_units as Array<{ reference_id?: string }> | undefined;
                recoveredRef = units?.[0]?.reference_id || null;
                orderReadOutcome = recoveredRef ? 'waaiio_ref_found' : 'success_no_waaiio_ref';
              } else if (orderRes.status === 404) {
                // Definitive Order-not-found
                orderReadOutcome = 'success_no_waaiio_ref';
              } else {
                orderReadOutcome = 'retryable_error';
              }
            }
          } else {
            orderReadOutcome = 'retryable_error'; // no credentials
          }
        } catch {
          orderReadOutcome = 'retryable_error';
        }

        if (recoveredRef) {
          const { data: dispatchedRow } = await supabase
            .from('payments')
            .select('id, booking_id, order_id, amount, status, gateway_reference, payment_authority_version, finalization_completed_at')
            .eq('gateway_reference', recoveredRef)
            .eq('gateway', 'paypal')
            .eq('provider_init_state', 'dispatched')
            .maybeSingle();
          if (dispatchedRow) {
            const { data: repaired, error: repairErr } = await supabase.from('payments')
              .update({ gateway_reference: orderId, provider_init_state: 'provider_confirmed' })
              .eq('id', dispatchedRow.id)
              .eq('provider_init_state', 'dispatched')
              .select('id, booking_id, order_id, amount, status, gateway_reference, payment_authority_version, finalization_completed_at')
              .single();
            if (repairErr || !repaired) {
              return NextResponse.json({ error: 'PayPal dispatched CAS repair failed' }, { status: 500 });
            }
            payment = repaired;
          }
        }
      }

      // #264: Unresolved correlation decision based on explicit Order-read outcome
      if (!payment) {
        const captureRef = referenceId; // from Capture resource (may be absent)
        if (orderReadOutcome === 'waaiio_ref_found') {
          // Order had a Waaiio reference but we couldn't find/repair the canonical row
          return NextResponse.json({ error: 'V1 paid event unresolved' }, { status: 500 });
        }
        if (captureRef) {
          // Capture itself carried a Waaiio reference but no row found
          return NextResponse.json({ error: 'V1 paid event unresolved' }, { status: 500 });
        }
        if (orderReadOutcome === 'retryable_error') {
          // Could not determine if this is a v1 payment — retryable
          return NextResponse.json({ error: 'PayPal Order read failed' }, { status: 500 });
        }
        // success_no_waaiio_ref or not_attempted: proven non-v1/legacy → acknowledge
        return NextResponse.json({ received: true });
      }
      // Skip only if fully finalized (not just provider-paid)
      if (payment.status === 'success' && (payment.payment_authority_version !== 1 || payment.finalization_completed_at)) {
        return NextResponse.json({ received: true });
      }

      // Verify amount matches (allow small rounding tolerance)
      if (Math.abs(webhookAmount - payment.amount) > 0.02) {
        logger.warn(`[PAYPAL WEBHOOK] Amount mismatch: expected ${payment.amount}, got ${webhookAmount}`);
        await supabase
          .from('payments')
          .update({ status: 'failed', gateway_status: 'amount_mismatch' })
          .eq('id', payment.id);
        return NextResponse.json({ received: true });
      }

      // Update payment status
      // Persist non-authoritative metadata — authority owns Stage 1 transition
      await supabase
        .from('payments')
        .update({ payment_method: 'paypal' })
        .eq('id', payment.id);

      // Fetch invoice_id, campaign_id, reservation_id (not on the initial select)
      const { data: fullPayment } = await supabase
        .from('payments')
        .select('invoice_id, campaign_id, reservation_id')
        .eq('id', payment.id)
        .single();

      // Extract PayPal processing fee from seller_receivable_breakdown
      let paypalGatewayFee = 0;
      try {
        const breakdown = (resource.seller_receivable_breakdown || {}) as Record<string, unknown>;
        const paypalFeeObj = breakdown.paypal_fee as { value?: string } | undefined;
        if (paypalFeeObj?.value) {
          // PayPal fee value is in dollars (string) — payment.amount is also in dollars
          paypalGatewayFee = Math.round(Number(paypalFeeObj.value) * 100) / 100;
        }
      } catch {
        logger.warn('[PAYPAL WEBHOOK] Failed to extract gateway fee from seller_receivable_breakdown');
      }

      const paymentForShared = {
        id: payment.id,
        amount: payment.amount,
        booking_id: payment.booking_id,
        invoice_id: fullPayment?.invoice_id || null,
        campaign_id: fullPayment?.campaign_id || null,
        reservation_id: fullPayment?.reservation_id || null,
        order_id: payment.order_id || null,
        gateway_fee: paypalGatewayFee,
      };

      // ── Canonical Payment Authority ──
      const { reconcilePayment } = await import('@/lib/payments/reconcile');
      const { throwUnlessAcknowledged } = await import('@/lib/payments/late-payment-record');
      throwUnlessAcknowledged(await reconcilePayment(supabase, payment.id, 'webhook', {
        status: 'verified',
        result: {
          provider: 'paypal', waaiioReference: payment.gateway_reference || orderId,
          providerTransactionId: (resource.id as string) || '',
          amount: webhookAmount,
          currency: (captureAmount?.currency_code || 'USD').toUpperCase(),
          paymentMethod: 'paypal', gatewayFee: paypalGatewayFee,
          providerStatus: 'COMPLETED', verifiedAt: new Date().toISOString(),
        },
      }));
    }

    // PAYMENT.CAPTURE.DENIED — payment failed
    if (eventType === 'PAYMENT.CAPTURE.DENIED' || eventType === 'PAYMENT.CAPTURE.DECLINED') {
      const supplementaryData = resource.supplementary_data as Record<string, unknown> | undefined;
      const relatedIds = supplementaryData?.related_ids as Record<string, string> | undefined;
      const orderId = relatedIds?.order_id || '';

      if (orderId) {
        const { data: failedPayment } = await supabase
          .from('payments')
          .select('id, amount, business_id')
          .eq('gateway_reference', orderId)
          .eq('gateway', 'paypal')
          .neq('status', 'success')
          .maybeSingle();

        if (failedPayment) {
          // Rules "Payment Failed" (Owner Q2): a guarded twin reports whether this is the
          // payment's first move into 'failed'. The original update below is unchanged.
          const firstFailedIds = await markFirstFailed(() => supabase
            .from('payments')
            .update({ status: 'failed', gateway_status: 'denied' })
            .eq('id', failedPayment.id)
            .neq('status', 'failed')
            .neq('status', 'success')
            .neq('status', 'refunded')
            .select('id'));
          await supabase
            .from('payments')
            .update({ status: 'failed', gateway_status: 'denied' })
            .eq('id', failedPayment.id);
          await firePaymentFailedOnce(supabase, firstFailedIds, 'denied');

          if (failedPayment.business_id) {
            await createAlert(supabase, {
              businessId: failedPayment.business_id,
              type: 'payment_failed',
              severity: 'warning',
              title: 'Payment Failed',
              message: `A PayPal payment of ${failedPayment.amount} was denied.`,
              metadata: { paymentId: failedPayment.id, amount: failedPayment.amount, gateway: 'paypal' },
            });
          }
        }
      }
    }

    // PAYMENT.CAPTURE.REFUNDED — refund processed
    if (eventType === 'PAYMENT.CAPTURE.REFUNDED') {
      logger.info('[PAYPAL WEBHOOK] Refund processed:', resource.id);
    }

    // Mark event as processed AFTER all financial writes succeeded
    if (eventId) {
      await supabase
        .from('processed_webhook_events')
        .upsert(
          { event_id: `paypal-${eventId}`, gateway: 'paypal', event_type: `paypal_${eventType}`, processed_at: new Date().toISOString() },
          { onConflict: 'event_id', ignoreDuplicates: true },
        );
    }

    return NextResponse.json({ received: true });
  } catch (error) {
    logger.error('[PAYPAL WEBHOOK] Error:', (error as Error).message);
    Sentry.captureException(error);

    // Mark event as failed so PayPal retries
    if (eventId) {
      try {
        const supabase = createServiceClient();
        await supabase.from('processed_webhook_events')
          .update({
            status: 'failed',
            last_error: String(error).slice(0, 500),
            last_attempted_at: new Date().toISOString(),
          })
          .eq('event_id', `paypal-${eventId}`);
      } catch {
        // Best-effort — don't mask the original error
      }
    }

    // Return 500 so PayPal retries
    return NextResponse.json({ error: 'Processing failed' }, { status: 500 });
  }
}

