import type { SupabaseClient } from '@supabase/supabase-js';
import { randomUUID } from 'crypto';
import type { PaymentGateway, InitPaymentOpts, InitPaymentResult, RefundPaymentOpts, RefundResult } from './types';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { safeProviderError } from '@/lib/redact';

const paypalClientId = process.env.PAYPAL_CLIENT_ID || '';
const paypalClientSecret = process.env.PAYPAL_CLIENT_SECRET || '';
const paypalEnvironment = process.env.PAYPAL_ENVIRONMENT || 'sandbox';

function getPayPalBaseUrl(): string {
  return paypalEnvironment === 'production'
    ? 'https://api-m.paypal.com'
    : 'https://api-m.sandbox.paypal.com';
}

let cachedToken: { token: string; expiresAt: number } | null = null;

async function getAccessToken(): Promise<string> {
  // Reuse token if not expired (with 60s buffer)
  if (cachedToken && Date.now() < cachedToken.expiresAt - 60_000) {
    return cachedToken.token;
  }

  const response = await fetch(`${getPayPalBaseUrl()}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${paypalClientId}:${paypalClientSecret}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
    signal: AbortSignal.timeout(15000),
  });

  const data = await response.json() as { access_token?: string; expires_in?: number };
  if (!data.access_token) {
    throw new Error('Failed to get PayPal access token');
  }

  cachedToken = {
    token: data.access_token,
    expiresAt: Date.now() + (data.expires_in || 3600) * 1000,
  };

  return cachedToken.token;
}

async function paypalRequest(path: string, body: Record<string, unknown>, method = 'POST', requestId?: string, recovery?: RefundPaymentOpts['recovery']): Promise<Record<string, unknown>> {
  const token = await getAccessToken();
  if (recovery) {
    const deadline = await recovery.authorizePost();
    if (deadline === null || deadline - performance.now() < 20_000) throw new Error('Refund recovery authority no longer current');
  }
  const response = await fetch(`${getPayPalBaseUrl()}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'PayPal-Request-Id': requestId || randomUUID(),
    },
    ...(method !== 'GET' ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15000),
  });
  if (recovery && !response.ok) throw new Error('Refund recovery provider answer unavailable');
  return response.json() as Promise<Record<string, unknown>>;
}

async function paypalGet(path: string, requireOk = false): Promise<Record<string, unknown>> {
  const token = await getAccessToken();
  const response = await fetch(`${getPayPalBaseUrl()}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15000),
  });
  if (requireOk && !response.ok) throw new Error('Refund recovery provider proof unavailable');
  return response.json() as Promise<Record<string, unknown>>;
}

export class PayPalGateway implements PaymentGateway {
  name = 'paypal' as const;

  async initializePayment(opts: InitPaymentOpts): Promise<InitPaymentResult | null> {
    try {
      logger.info(`[PAYPAL] Init: clientId=${paypalClientId ? 'SET' : 'MISSING'}, secret=${paypalClientSecret ? 'SET' : 'MISSING'}, env=${paypalEnvironment}, amount=${opts.amount}, currency=${opts.currency}`);
      if (!paypalClientId || !paypalClientSecret) {
        if (process.env.NODE_ENV === 'production') {
          throw new Error('Payment gateway not configured: missing PayPal credentials');
        }
        const mockRef = `mock_paypal_${randomUUID()}`;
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
          gateway: 'paypal',
          gateway_reference: mockRef,
          status: 'pending',
          metadata: { reference_code: opts.referenceCode, channel: 'whatsapp', order_id: opts.orderId || null },
        });
        return { url: `${process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com'}/pay?ref=${mockRef}`, reference: mockRef };
      }

      const callbackUrl = opts.callbackUrl || process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com';

      // Build PayPal order with platform fee via payment_instruction
      const orderBody: Record<string, unknown> = {
        intent: 'CAPTURE',
        purchase_units: [{
          reference_id: opts.referenceCode,
          description: `${opts.businessName} - ${opts.referenceCode}`,
          amount: {
            currency_code: opts.currency.toUpperCase(),
            value: opts.amount.toFixed(2),
          },
          // PayPal Commerce Platform split: payee is merchant, platform_fees go to platform
          ...(opts.platformFeeAmount != null && opts.platformFeeAmount > 0 ? {
            payment_instruction: {
              disbursement_mode: 'INSTANT',
              platform_fees: [{
                amount: {
                  currency_code: opts.currency.toUpperCase(),
                  value: opts.platformFeeAmount.toFixed(2),
                },
              }],
            },
          } : {}),
        }],
        payment_source: {
          paypal: {
            experience_context: {
              payment_method_preference: 'IMMEDIATE_PAYMENT_REQUIRED',
              brand_name: 'Waaiio',
              locale: 'en-US',
              landing_page: 'LOGIN',
              user_action: 'PAY_NOW',
              return_url: `${callbackUrl}/payment-success?ref=${opts.referenceCode}`,
              cancel_url: callbackUrl,
            },
          },
        },
      };

      let orderData: Record<string, unknown>;
      try {
        orderData = await paypalRequest('/v2/checkout/orders', orderBody, 'POST', opts.referenceCode);
      } catch (fetchErr) {
        logger.withContext({ op: 'paypal.order-fetch', ...safeLogErrorContext(fetchErr) }).error('[PAYPAL] Order API fetch failed');
        (globalThis as Record<string, unknown>).__paypalDebug = {
          clientIdPresent: !!paypalClientId,
          environment: paypalEnvironment,
          currency: opts.currency,
          amount: opts.amount,
        };
        return null;
      }

      if (!orderData.id || orderData.status === 'error') {
        logger.error('[PAYPAL] Order creation failed:', safeProviderError(orderData));
        (globalThis as Record<string, unknown>).__paypalDebug = {
          response: safeProviderError(orderData),
          currency: opts.currency,
          amount: opts.amount,
        };
        return null;
      }

      const paypalOrderId = orderData.id as string;

      // Find the approve URL from HATEOAS links
      const links = (orderData.links || []) as Array<{ rel: string; href: string }>;
      const approveLink = links.find(l => l.rel === 'payer-action')?.href
        || links.find(l => l.rel === 'approve')?.href;

      if (!approveLink) {
        logger.error('[PAYPAL] No approve link in order response');
        return null;
      }

      // #264: Skip INSERT when v1 pre-provider row already exists
      let paymentId: string | null = opts.existingPaymentId || null;
      if (!opts.existingPaymentId) {
        const { data: payment } = await opts.supabase.from('payments').insert({
          booking_id: opts.bookingId || null,
          invoice_id: opts.invoiceId || null,
          campaign_id: opts.campaignId || null,
          reservation_id: opts.reservationId || null,
          order_id: opts.orderId || null,
          business_id: opts.businessId || null,
          user_id: opts.userId,
          amount: opts.amount,
          currency: opts.currency,
          gateway: 'paypal',
          gateway_reference: paypalOrderId,
          status: 'pending',
          metadata: {
            paypal_order_id: paypalOrderId,
            reference_code: opts.referenceCode,
            channel: 'whatsapp',
            order_id: opts.orderId || null,
          },
        }).select().single();
        paymentId = payment?.id || null;
      }

      if (paymentId && opts.bookingId && !opts.preserveEntityPaymentLink) {
        await opts.supabase.from('bookings').update({ payment_id: paymentId }).eq('id', opts.bookingId);
      }
      if (paymentId && opts.invoiceId && !opts.preserveEntityPaymentLink) {
        await opts.supabase.from('invoices').update({ payment_id: paymentId }).eq('id', opts.invoiceId);
      }

      return { url: approveLink, reference: paypalOrderId };
    } catch (error) {
      logger.withContext({ op: 'paypal.init', ...safeLogErrorContext(error) }).error('[PAYPAL] init error');
      (globalThis as Record<string, unknown>).__paypalDebug = {
        clientIdPresent: !!paypalClientId,
        secretPresent: !!paypalClientSecret,
        environment: paypalEnvironment,
      };
      return null;
    }
  }

  async verifyPayment(supabase: SupabaseClient, reference: string): Promise<boolean> {
    if (!paypalClientId || !paypalClientSecret || reference.startsWith('mock_')) {
      if (process.env.NODE_ENV === 'production') {
        throw new Error('Payment gateway not configured: missing PayPal credentials');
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
      const orderData = await paypalGet(`/v2/checkout/orders/${encodeURIComponent(reference)}`);

      if (orderData.status === 'COMPLETED') {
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
              gateway_status: 'completed',
              payment_method: 'paypal',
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

      // If order is APPROVED but not yet captured, capture it now
      if (orderData.status === 'APPROVED') {
        const captureData = await paypalRequest(`/v2/checkout/orders/${encodeURIComponent(reference)}/capture`, {});
        if (captureData.status === 'COMPLETED') {
          const { data: payment } = await supabase
            .from('payments')
            .select('id, booking_id')
            .eq('gateway_reference', reference)
            .single();

          if (payment) {
            await supabase
              .from('payments')
              .update({
                status: 'success',
                gateway_status: 'completed',
                payment_method: 'paypal',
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
      }

      return false;
    } catch (error) {
      logger.withContext({ op: 'paypal.verify', ...safeLogErrorContext(error) }).error('[PAYPAL] verify error');
      return false;
    }
  }

  async refundPayment(opts: RefundPaymentOpts): Promise<RefundResult> {
    if (opts.recovery && (!paypalClientId || !paypalClientSecret || opts.gatewayReference.startsWith('mock_'))) {
      return { success: false, outcome: 'transport_unknown', errorMessage: 'Refund recovery provider unavailable' };
    }
    if (!paypalClientId || !paypalClientSecret || opts.gatewayReference.startsWith('mock_')) {
      if (process.env.NODE_ENV === 'production') {
        throw new Error('Payment gateway not configured: missing PayPal credentials');
      }
      return {
        success: true,
        outcome: 'terminal_success' as const,
        gatewayRefundReference: `mock_refund_paypal_${Date.now()}`,
        gatewayResponse: { mock: true },
      };
    }

    try {
      // Get the capture ID from the completed order
      const orderData = await paypalGet(`/v2/checkout/orders/${encodeURIComponent(opts.gatewayReference)}`, !!opts.recovery);
      const purchaseUnits = (orderData.purchase_units || []) as Array<{ payments?: { captures?: Array<{ id: string; amount?: { value?: string; currency_code?: string } }> } }>;
      const capture = purchaseUnits[0]?.payments?.captures?.[0];
      const captureId = capture?.id;
      if (opts.recovery && (orderData.id !== opts.gatewayReference || purchaseUnits.length !== 1
          || purchaseUnits[0]?.payments?.captures?.length !== 1 || opts.recovery.destination !== null
          || capture?.amount?.currency_code !== opts.currency.toUpperCase()
          || Number(capture?.amount?.value) !== opts.recovery.paymentAmount)) {
        return { success: false, outcome: 'transport_unknown', errorMessage: 'Refund recovery capture identity unavailable' };
      }

      if (!captureId) {
        return { success: false, outcome: 'terminal_failure' as const, errorMessage: 'Could not find PayPal capture ID for refund' };
      }

      const refundBody: Record<string, unknown> = {};
      if (opts.amount != null) {
        refundBody.amount = {
          value: opts.amount.toFixed(2),
          currency_code: opts.currency.toUpperCase(),
        };
      }
      if (opts.reason) {
        refundBody.note_to_payer = opts.reason.slice(0, 255);
      }

      const refundData = await paypalRequest(`/v2/payments/captures/${encodeURIComponent(captureId)}/refund`, refundBody, 'POST', opts.idempotencyKey, opts.recovery);

      const providerStatus = (refundData.status as string) || 'unknown';
      const providerRefundId = refundData.id as string | undefined;
      const returnedAmount = refundData.amount as { value?: string; currency_code?: string } | undefined;
      if (opts.recovery && providerRefundId && (Number(returnedAmount?.value) !== opts.amount || returnedAmount?.currency_code !== opts.currency.toUpperCase())) {
        return { success: false, outcome: 'transport_unknown', errorMessage: 'Refund recovery response identity unavailable' };
      }

      if (providerRefundId && providerStatus === 'COMPLETED') {
        return {
          success: true,
          outcome: 'terminal_success' as const,
          providerRefundId,
          providerStatus,
          gatewayRefundReference: providerRefundId,
          gatewayResponse: refundData,
        };
      }

      if (providerRefundId && providerStatus === 'PENDING') {
        return {
          success: false,
          outcome: 'provider_pending' as const,
          providerRefundId,
          providerStatus,
          gatewayRefundReference: providerRefundId,
          gatewayResponse: refundData,
        };
      }

      // Explicit failure or unrecognized with ID
      if (providerRefundId) {
        return {
          success: false,
          outcome: (providerStatus === 'CANCELLED') ? 'terminal_failure' as const : 'transport_unknown' as const,
          providerRefundId,
          providerStatus,
          errorMessage: (refundData.message as string) || 'PayPal refund not completed',
          gatewayResponse: refundData,
        };
      }

      // No ID = transport_unknown (conservative)
      return {
        success: false,
        outcome: 'transport_unknown' as const,
        errorMessage: (refundData.message as string) || 'PayPal refund failed',
        gatewayResponse: refundData,
      };
    } catch (error) {
      return {
        success: false,
        outcome: 'transport_unknown' as const,
        errorMessage: `PayPal refund error: ${(error as Error).message}`,
      };
    }
  }

  async queryRefundStatus(refundReference: string): Promise<import('./types').RefundStatusResult> {
    const token = await getAccessToken();
    const response = await fetch(`${getPayPalBaseUrl()}/v2/payments/refunds/${encodeURIComponent(refundReference)}`, {
      headers: { Authorization: `Bearer ${token}` },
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
      outcome: status === 'COMPLETED' ? 'terminal_success'
        : (status === 'FAILED' || status === 'CANCELLED') ? 'terminal_failure'
        : 'provider_pending',
      providerRefundId: data.id as string,
    };
  }
}
