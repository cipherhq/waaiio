import type { SupabaseClient } from '@supabase/supabase-js';
import { randomUUID } from 'crypto';
import type { PaymentGateway, InitPaymentOpts, InitPaymentResult, RefundPaymentOpts, RefundResult } from './types';
import { logger } from '@/lib/logger';
import { observeProvider } from '@/lib/observability';
import { normalizeError, safeLogErrorContext } from '@/lib/errors';
import { safeProviderError } from '@/lib/redact';
import { mayFallbackFromLegacyPaymentMethodTypes, mayFallbackFromSaveCardOptions, stripeCheckoutErrorEvidence } from './stripe-checkout-failure';

function getStripeKey(): string {
  return process.env.STRIPE_SECRET_KEY || '';
}

async function stripeRequest(path: string, body: Record<string, string>, idempotencyKey?: string, recovery?: RefundPaymentOpts['recovery'], expectedKey?: string): Promise<Record<string, unknown>> {
  const key = getStripeKey();
  const headers: Record<string, string> = {
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/x-www-form-urlencoded',
  };
  if (idempotencyKey) {
    headers['Idempotency-Key'] = idempotencyKey;
  }
  if (recovery) {
    const deadline = await recovery.authorizePost();
    if (deadline === null || deadline - performance.now() < 20_000 || key !== expectedKey || key !== getStripeKey()) {
      throw new Error('Refund recovery authority no longer current');
    }
  }
  const response = await fetch(`https://api.stripe.com/v1${path}`, {
    method: 'POST',
    headers,
    body: new URLSearchParams(body).toString(),
    signal: AbortSignal.timeout(15000),
  });
  const payload = await response.json() as Record<string, unknown>;
  if (recovery && !response.ok && (!payload.error || payload.id)) throw new Error('Refund recovery provider answer unavailable');
  // Stripe error text can include sensitive data. Persist only safe bounded
  // request metadata that will be allowlisted before it is logged.
  if (response.ok === false && payload && typeof payload.error === 'object') {
    const headerId = response.headers?.get?.('request-id');
    return {
      ...payload,
      __waaiio_http_status: response.status,
      ...(headerId && { __waaiio_request_id: headerId }),
    };
  }
  return payload;
}

async function createCheckoutSession(
  params: Record<string, string>, idempotencyKey: string, expiresAnchor?: string,
): Promise<Record<string, unknown>> {
  const data = await stripeRequest('/checkout/sessions', params, idempotencyKey);
  // Web shop: a checkout is sent either with the order's fixed close time or, when that is
  // already under Stripe's 30-minute floor, without one. If this key was first used with the
  // other of those two parameter sets, send that set: Stripe returns the checkout it already
  // made under this key, never a second one.
  if ((data?.error as Record<string, unknown> | undefined)?.type === 'idempotency_error' && expiresAnchor) {
    const other = { ...params };
    if (other.expires_at) delete other.expires_at; else other.expires_at = expiresAnchor;
    return stripeRequest('/checkout/sessions', other, idempotencyKey);
  }
  if ((data?.error as Record<string, unknown> | undefined)?.type !== 'idempotency_error'
      || !params['payment_intent_data[capture_method]']) return data;
  // This checkout was opened before capture_method was sent. Same key, same original
  // parameters: Stripe returns that checkout again, never a second one.
  const original = { ...params };
  delete original['payment_intent_data[capture_method]'];
  return stripeRequest('/checkout/sessions', original, idempotencyKey);
}

async function stripeGet(path: string, key = getStripeKey(), requireOk = false): Promise<Record<string, unknown>> {
  const response = await fetch(`https://api.stripe.com/v1${path}`, {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(15000),
  });
  if (requireOk && !response.ok) throw new Error('Refund recovery provider proof unavailable');
  return response.json() as Promise<Record<string, unknown>>;
}

/**
 * A Stripe list read on Waaiio's own key that throws instead of returning an error
 * body (provider refund pickup, S3/F1): a non-2xx answer or one that is not a list
 * is an error, so the webhook answers 500 and Stripe retries.
 */
export async function stripeReadList(path: string): Promise<Array<Record<string, unknown>>> {
  const body = await stripeGet(path, getStripeKey(), true);
  if (body?.object !== 'list' || !Array.isArray(body.data)) throw new Error('stripe_list_unavailable');
  return body.data as Array<Record<string, unknown>>;
}

export class StripeGateway implements PaymentGateway {
  name = 'stripe' as const;

  async initializePayment(opts: InitPaymentOpts): Promise<InitPaymentResult | null> {
    // Stable idempotency key derived from the authoritative referenceCode.
    // Same logical payment retry → same Stripe key. Different payment → different key.
    // Taxed sale (#980): the DB allows one open attempt per sale, so each attempt gets its
    // own key. A replay of that attempt keeps its key; a new attempt after an expired
    // checkout gets a new session instead of Stripe's cached expired one.
    const idempotencyKey = opts.taxAttemptId
      ? `checkout_${opts.referenceCode}_${opts.taxAttemptId}`
      : `checkout_${opts.referenceCode}`;

    try {
      const stripeSecretKey = getStripeKey();
      if (!stripeSecretKey) {
        if (process.env.NODE_ENV === 'production') {
          throw new Error('Payment gateway not configured: missing Stripe secret key');
        }
        const mockRef = `mock_stripe_${opts.referenceCode}`;
        await opts.supabase.from('payments').insert({
          booking_id: opts.bookingId || null,
          invoice_id: opts.invoiceId || null,
          campaign_id: opts.campaignId || null,
          reservation_id: opts.reservationId || null,
          order_id: opts.orderId || null,
          business_id: opts.businessId || null,
          user_id: opts.userId,
          amount: opts.amount,
          currency: opts.currency,
          gateway: 'stripe',
          gateway_reference: mockRef,
          status: 'pending',
          metadata: { reference_code: opts.referenceCode, channel: 'whatsapp', order_id: opts.orderId || null },
        });
        return { url: `${process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com'}/pay?ref=${mockRef}`, reference: mockRef };
      }

      // Convert amount to cents (Stripe uses smallest currency unit)
      const amountInCents = Math.round(opts.amount * 100);
      const callbackUrl = opts.callbackUrl || process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com';

      const sessionParams: Record<string, string> = {
        'payment_method_types[0]': 'card',
        'line_items[0][price_data][currency]': opts.currency.toLowerCase(),
        'line_items[0][price_data][product_data][name]': `${opts.businessName} - ${opts.referenceCode}`,
        'line_items[0][price_data][unit_amount]': String(amountInCents),
        'line_items[0][quantity]': '1',
        mode: 'payment',
        success_url: `${callbackUrl}/payment-success?ref={CHECKOUT_SESSION_ID}`,
        cancel_url: `${callbackUrl}`,
        'metadata[booking_id]': opts.bookingId || '',
        'metadata[order_id]': opts.orderId || '',
        ...(opts.userId !== null ? { 'metadata[user_id]': opts.userId } : {}),
        'metadata[reference_code]': opts.referenceCode,
        'metadata[channel]': 'whatsapp',
        client_reference_id: opts.referenceCode,
      };
      // Web shop: the page closes with the order hold (Owner 2026-12-17). The close time is
      // fixed per order, so a retry under the same idempotency key sends the same value.
      // Stripe needs it at least 30 minutes ahead; when it no longer is (a late "Pay now"),
      // the checkout keeps Stripe's default and the 30-minute release still frees the order.
      const expiresAnchor = opts.checkoutExpiresAt ? String(Math.floor(opts.checkoutExpiresAt)) : undefined;
      if (expiresAnchor && Number(expiresAnchor) >= Math.floor(Date.now() / 1000) + 30 * 60 + 30) {
        sessionParams.expires_at = expiresAnchor;
      }
      // F3: Phone-first Stripe checkout — invalid phone fails closed.
      // #353: When a canonical phone exists and business is save-eligible,
      // provision a Stripe Customer and enable Save Card checkbox.
      if (opts.phone) {
        const { internalPaymentEmailAlias, canonicalSavedCardPhone } = await import('./saved-card-compat');
        const canonical = canonicalSavedCardPhone(opts.phone);
        if (!canonical) {
          logger.error('[STRIPE] Invalid phone for phone-first checkout — fail closed');
          return null;
        }

        // #353: Try to provision/retrieve canonical Stripe Customer for Save Card
        let stripeCustomerId: string | null = null;
        if (opts.businessId && !opts.skipSaveCard) {
          try {
            const { isCompatibleForSavedCard } = await import('./saved-card-compat');
            const compat = await isCompatibleForSavedCard(opts.supabase, opts.businessId, 'stripe');
            if (compat.compatible) {
              const { provisionStripeCustomer } = await import('./provision-stripe-customer');
              const emailAlias = internalPaymentEmailAlias(canonical);
              const customerResult = await provisionStripeCustomer(opts.supabase, canonical, 'platform', emailAlias);
              if (customerResult) {
                stripeCustomerId = customerResult.customerId;
              }
            }
          } catch (custErr) {
            // Non-fatal: Customer provisioning failure should not block payment
            logger.warn('[STRIPE] Customer provisioning failed — proceeding without Save Card', { custErr });
          }
        }

        if (stripeCustomerId) {
          // Pass canonical Customer — do NOT pass customer_email alongside customer
          sessionParams.customer = stripeCustomerId;
          // Enable native Save Card checkbox
          sessionParams['saved_payment_method_options[payment_method_save]'] = 'enabled';
          // Filter: only show PMs with allow_redisplay=always (our saved PMs are downgraded to 'limited')
          sessionParams['saved_payment_method_options[allow_redisplay_filters][0]'] = 'always';
        } else {
          // No canonical Customer — use email alias as before
          sessionParams.customer_email = internalPaymentEmailAlias(canonical);
        }
      } else if (opts.userEmail) {
        // Genuinely non-phone flow (no phone available)
        sessionParams.customer_email = opts.userEmail;
      }

      // Stripe Connect split payment
      if (opts.stripeAccountId) {
        sessionParams['payment_intent_data[application_fee_amount]'] = String(
          opts.platformFeeAmount ? Math.round(opts.platformFeeAmount * 100) : 0,
        );
        sessionParams['payment_intent_data[transfer_data][destination]'] = opts.stripeAccountId;
      } else if (!opts.isByo && !opts.connectAccountId) {
        // Waaiio-held: capture at once, so Stripe's fee is ready when the payment succeeds
        // (Stripe's default, automatic_async, may report it up to an hour later).
        sessionParams['payment_intent_data[capture_method]'] = 'automatic';
      }

      let sessionData = await observeProvider({
        gateway: 'stripe',
        amount: opts.amount, currency: opts.currency,
        businessId: opts.businessId,
      }, () => createCheckoutSession(sessionParams, idempotencyKey, expiresAnchor));

      // Stripe Endive (2026-09-30) removed the legacy Checkout
      // payment_method_types parameter. On a confirmed parameter-scoped HTTP
      // 400 only, replace it with the *card-only* Endive allowlist; older
      // Stripe API versions keep their existing, successful code path.
      // A validated 400 means Stripe did not create a Checkout Session.
      let activeSessionParams = sessionParams;
      let activeIdempotencyKey = idempotencyKey;
      if (mayFallbackFromLegacyPaymentMethodTypes(sessionData, Boolean(sessionParams['payment_method_types[0]']))) {
        logger.warn('[STRIPE-CHECKOUT] Legacy payment_method_types rejected; using Endive card allowlist', {
          ...stripeCheckoutErrorEvidence(sessionData),
          businessId: opts.businessId,
        });
        activeSessionParams = { ...sessionParams };
        delete activeSessionParams['payment_method_types[0]'];
        activeSessionParams['allowed_payment_method_types[0]'] = 'card';
        activeIdempotencyKey = idempotencyKey + '_endive_card';
        sessionData = await observeProvider({
          gateway: 'stripe', amount: opts.amount, currency: opts.currency,
          businessId: opts.businessId,
        }, () => createCheckoutSession(activeSessionParams, activeIdempotencyKey));
      }

      // Preserve checkout availability if Stripe explicitly rejects ONLY the
      // optional Save Card UI settings. Do not retry any other rejection:
      // checkout amounts, account authority, splits and payment safety must
      // always fail closed. The first response is a validation failure.
      const hasSavedCardOptions = Boolean(sessionParams['saved_payment_method_options[payment_method_save]']);
      if (mayFallbackFromSaveCardOptions(sessionData, hasSavedCardOptions)) {
        logger.warn('[STRIPE-CHECKOUT] Optional saved-card parameter rejected; retrying regular Checkout', {
          ...stripeCheckoutErrorEvidence(sessionData), businessId: opts.businessId,
        });
        const basicCheckoutParams = { ...activeSessionParams };
        delete basicCheckoutParams['saved_payment_method_options[payment_method_save]'];
        delete basicCheckoutParams['saved_payment_method_options[allow_redisplay_filters][0]'];
        // A distinct key avoids a Stripe idempotency-parameters-mismatch.
        // A strict 4xx validation failure has not created a Checkout Session.
        sessionData = await observeProvider({
          gateway: 'stripe', amount: opts.amount, currency: opts.currency,
          businessId: opts.businessId,
        }, () => createCheckoutSession(basicCheckoutParams, activeIdempotencyKey + '_without_save_options'));
      }

      if (!sessionData.id || !sessionData.url) {
        // Store detailed error for debug endpoint
        (globalThis as Record<string, unknown>).__stripeDebug = {
          keyPresent: !!stripeSecretKey,
          currency: sessionParams['line_items[0][price_data][currency]'],
          amount: sessionParams['line_items[0][price_data][unit_amount]'],
        };
        logger.error('Stripe session creation failed:', safeProviderError(sessionData));
        logger.error('[STRIPE-CHECKOUT] Rejection evidence (redacted)', {
          ...stripeCheckoutErrorEvidence(sessionData),
          businessId: opts.businessId,
          currency: opts.currency,
          hadSavedCardOptions: hasSavedCardOptions,
          hadCustomer: Boolean(sessionParams.customer),
        });
        return null;
      }

      const stripeRef = sessionData.id as string;

      // #264: Skip INSERT when v1 pre-provider row already exists
      let payment: Record<string, unknown> | null = null;
      if (!opts.existingPaymentId) {
        // Insert payment record — if gateway_reference already exists (idempotent retry),
        // the UNIQUE constraint prevents a duplicate; look up the existing row instead.
        const { data: inserted } = await opts.supabase.from('payments').insert({
          booking_id: opts.bookingId || null,
          invoice_id: opts.invoiceId || null,
          campaign_id: opts.campaignId || null,
          reservation_id: opts.reservationId || null,
          order_id: opts.orderId || null,
          business_id: opts.businessId || null,
          user_id: opts.userId,
          amount: opts.amount,
          currency: opts.currency,
          gateway: 'stripe',
          gateway_reference: stripeRef,
          status: 'pending',
          metadata: {
            stripe_session_id: stripeRef,
            reference_code: opts.referenceCode,
            channel: 'whatsapp',
            order_id: opts.orderId || null,
          },
        }).select().single();
        payment = inserted;

        if (!payment) {
          // Likely UNIQUE constraint on gateway_reference — reuse existing payment
          const { data: existing } = await opts.supabase
            .from('payments')
            .select()
            .eq('gateway_reference', stripeRef)
            .single();
          payment = existing;
        }
      }

      if (payment && opts.bookingId && !opts.preserveEntityPaymentLink) {
        await opts.supabase.from('bookings').update({ payment_id: payment.id }).eq('id', opts.bookingId);
      }
      if (payment && opts.invoiceId && !opts.preserveEntityPaymentLink) {
        await opts.supabase.from('invoices').update({ payment_id: payment.id }).eq('id', opts.invoiceId);
      }

      return { url: sessionData.url as string, reference: stripeRef };
    } catch (error) {
      logger.withContext({ op: 'stripe.init', ...safeLogErrorContext(error) }).error('Stripe init error');
      return null;
    }
  }

  async verifyPayment(supabase: SupabaseClient, reference: string): Promise<boolean> {
    if (!getStripeKey() || reference.startsWith('mock_')) {
      if (process.env.NODE_ENV === 'production') {
        throw new Error('Payment gateway not configured: missing Stripe secret key');
      }
      await supabase
        .from('payments')
        .update({ status: 'success', paid_at: new Date().toISOString() })
        .eq('gateway_reference', reference);

      const { data: payment } = await supabase
        .from('payments')
        .select('booking_id')
        .eq('gateway_reference', reference)
        .single();

      if (payment?.booking_id) {
        await supabase
          .from('bookings')
          .update({ deposit_status: 'paid', status: 'confirmed', confirmed_at: new Date().toISOString() })
          .eq('id', payment.booking_id);
      }
      return true;
    }

    try {
      const session = await observeProvider({
        gateway: 'stripe', providerRef: reference,
      }, () => stripeGet(`/checkout/sessions/${encodeURIComponent(reference)}`));

      if (session.payment_status === 'paid') {
        const { data: payment } = await supabase
          .from('payments')
          .select('id, booking_id, amount')
          .eq('gateway_reference', reference)
          .single();

        if (payment) {
          await supabase
            .from('payments')
            .update({
              status: 'success',
              gateway_status: 'paid',
              payment_method: 'card',
              paid_at: new Date().toISOString(),
            })
            .eq('id', payment.id);

          if (payment.booking_id) {
            await supabase
              .from('bookings')
              .update({ deposit_status: 'paid', status: 'confirmed', confirmed_at: new Date().toISOString() })
              .eq('id', payment.booking_id);
          }
        }
        return true;
      }
      return false;
    } catch (error) {
      logger.withContext({ op: 'stripe.verify', ...safeLogErrorContext(error) }).error('Stripe verify error');
      return false;
    }
  }

  async refundPayment(opts: RefundPaymentOpts): Promise<RefundResult> {
    // Mock mode only for the existing initial path, never accepted as recovery evidence.
    const key = getStripeKey();
    if ((!key || opts.gatewayReference.startsWith('mock_')) && opts.recovery) {
      return { success: false, outcome: 'transport_unknown', errorMessage: 'Refund recovery provider unavailable' };
    }
    if (!key || opts.gatewayReference.startsWith('mock_')) {
      if (process.env.NODE_ENV === 'production') {
        throw new Error('Payment gateway not configured: missing Stripe secret key');
      }
      return {
        success: true,
        outcome: 'terminal_success' as const,
        gatewayRefundReference: `mock_refund_stripe_${Date.now()}`,
        gatewayResponse: { mock: true },
      };
    }

    try {
      // If reference starts with cs_, it's a checkout session — resolve to payment_intent first
      let paymentIntent = opts.gatewayReference;
      if (opts.gatewayReference.startsWith('cs_')) {
        const session = await stripeGet(`/checkout/sessions/${encodeURIComponent(opts.gatewayReference)}`, key, !!opts.recovery);
        if (opts.recovery && session.id !== opts.gatewayReference) {
          return { success: false, outcome: 'transport_unknown', errorMessage: 'Refund recovery checkout identity unavailable' };
        }
        paymentIntent = session.payment_intent as string;
        if (!paymentIntent) {
          return { success: false, outcome: 'terminal_failure' as const, errorMessage: 'Could not resolve checkout session to payment intent' };
        }
      }

      if (opts.recovery) {
        const intent = paymentIntent.startsWith('pi_') ? await stripeGet(`/payment_intents/${encodeURIComponent(paymentIntent)}`, key, true) : null;
        const transfer = intent?.transfer_data as { destination?: string } | null | undefined;
        if (!intent || intent.id !== paymentIntent || intent.currency !== opts.currency.toLowerCase()
            || intent.amount !== Math.round(opts.recovery.paymentAmount * 100)
            || (transfer?.destination ?? null) !== opts.recovery.destination) {
          return { success: false, outcome: 'transport_unknown', errorMessage: 'Refund recovery payment or destination identity unavailable' };
        }
      }
      const refundParams: Record<string, string> = {
        payment_intent: paymentIntent,
      };
      if (opts.amount != null) {
        refundParams.amount = String(Math.round(opts.amount * 100)); // convert to cents
      }
      if (opts.reason) {
        refundParams.reason = 'requested_by_customer';
      }

      const refundIdempotencyKey = opts.idempotencyKey || `refund_${opts.gatewayReference}_${opts.amount ?? 'full'}`;
      const data = await stripeRequest('/refunds', refundParams, refundIdempotencyKey, opts.recovery, key);

      if (data.id) {
        if (opts.recovery && (data.payment_intent !== paymentIntent || data.currency !== opts.currency.toLowerCase()
            || data.amount !== Math.round(Number(opts.amount) * 100))) {
          return { success: false, outcome: 'transport_unknown', errorMessage: 'Refund recovery response identity unavailable' };
        }
        // Stripe Refund lifecycle: pending, requires_action, succeeded, failed, canceled
        const providerStatus = (data.status as string) || 'unknown';
        const outcome = providerStatus === 'succeeded' ? 'terminal_success' as const
          : (providerStatus === 'failed' || providerStatus === 'canceled') ? 'terminal_failure' as const
          : 'provider_pending' as const; // pending, requires_action, or unknown
        return {
          success: outcome === 'terminal_success',
          outcome,
          providerRefundId: data.id as string,
          providerStatus,
          gatewayRefundReference: data.id as string,
          gatewayResponse: data,
        };
      }

      // No refund ID — check if this is an explicit API error or unknown
      const error = data.error as Record<string, unknown> | undefined;
      // The same idempotency key with a different body (a refund first sent with other
      // parameters, e.g. before exact amounts) or a key still in use: Stripe says nothing
      // about whether the first request refunded, so the outcome stays unknown, never failed.
      if (error?.type === 'idempotency_error' || data.__waaiio_http_status === 409) {
        return {
          success: false,
          outcome: 'transport_unknown' as const,
          errorMessage: 'Stripe refund: idempotency conflict, outcome unknown',
          gatewayResponse: data,
        };
      }
      if (error?.type || error?.code) {
        // Explicit Stripe error = terminal failure
        return {
          success: false,
          outcome: 'terminal_failure' as const,
          errorMessage: (error?.message as string) || 'Stripe refund failed',
          gatewayResponse: data,
        };
      }
      // No ID and no explicit error = transport_unknown (conservative)
      return {
        success: false,
        outcome: 'transport_unknown' as const,
        errorMessage: 'Stripe refund: unexpected response shape',
        gatewayResponse: data,
      };
    } catch (error) {
      return {
        success: false,
        outcome: 'transport_unknown' as const,
        errorMessage: `Stripe refund error: ${normalizeError(error).message}`,
      };
    }
  }

  async queryRefundStatus(refundReference: string): Promise<import('./types').RefundStatusResult> {
    // No Stripe-Account header: refundPayment creates the refund on the platform account
    // (Connect splits are destination charges), so the refund must be read from there too.
    const response = await fetch(`https://api.stripe.com/v1/refunds/${encodeURIComponent(refundReference)}`, {
      headers: { Authorization: `Bearer ${getStripeKey()}` },
      signal: AbortSignal.timeout(15000),
    });
    // A non-OK or unreadable answer says nothing about the refund: never read it as a status.
    if (!response.ok) return { providerStatus: `http_${response.status}`, outcome: 'transport_unknown' };
    let data: Record<string, unknown>;
    try {
      data = await response.json() as Record<string, unknown>;
    } catch {
      return { providerStatus: 'unreadable_body', outcome: 'transport_unknown' };
    }
    const status = (data.status as string) || 'unknown';
    return {
      providerStatus: status,
      outcome: status === 'succeeded' ? 'terminal_success'
        : (status === 'failed' || status === 'canceled') ? 'terminal_failure'
        : (status === 'pending' || status === 'requires_action') ? 'provider_pending'
        : 'transport_unknown', // unknown/unrecognized status → conservative
      providerRefundId: data.id as string,
    };
  }
}
