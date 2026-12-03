import type { SupabaseClient } from '@supabase/supabase-js';
import { randomUUID } from 'crypto';
import type { PaymentGateway, InitPaymentOpts, InitPaymentResult, RefundPaymentOpts, RefundResult } from './types';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { safeProviderError } from '@/lib/redact';

const squareAccessToken = process.env.SQUARE_ACCESS_TOKEN || '';
const squareLocationId = process.env.SQUARE_LOCATION_ID || '';
const squareEnvironment = process.env.SQUARE_ENVIRONMENT || 'sandbox';

function getSquareBaseUrl(): string {
  return squareEnvironment === 'production'
    ? 'https://connect.squareup.com'
    : 'https://connect.squareupsandbox.com';
}

async function squareRequest(path: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const response = await fetch(`${getSquareBaseUrl()}${path}`, {
    method: 'POST',
    headers: {
      'Square-Version': '2024-12-18',
      Authorization: `Bearer ${squareAccessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  return response.json() as Promise<Record<string, unknown>>;
}

async function squareGet(path: string): Promise<Record<string, unknown>> {
  const response = await fetch(`${getSquareBaseUrl()}${path}`, {
    headers: {
      'Square-Version': '2024-12-18',
      Authorization: `Bearer ${squareAccessToken}`,
    },
    signal: AbortSignal.timeout(15000),
  });
  return response.json() as Promise<Record<string, unknown>>;
}

export class SquareGateway implements PaymentGateway {
  name = 'square' as const;

  async initializePayment(opts: InitPaymentOpts): Promise<InitPaymentResult | null> {
    const idempotencyKey = opts.referenceCode || randomUUID();

    try {
      if (!squareAccessToken) {
        if (process.env.NODE_ENV === 'production') {
          throw new Error('Payment gateway not configured: missing Square access token');
        }
        const mockRef = `mock_square_${idempotencyKey}`;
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
          gateway: 'square',
          gateway_reference: mockRef,
          status: 'pending',
          metadata: { reference_code: opts.referenceCode, channel: 'whatsapp', order_id: opts.orderId || null },
        });
        return { url: `${process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com'}/pay?ref=${mockRef}`, reference: mockRef };
      }

      // Square uses smallest currency unit (cents for USD)
      const amountInCents = Math.round(opts.amount * 100);
      const callbackUrl = opts.callbackUrl || process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com';

      // Use merchant's own token + location if connected via OAuth, else platform's
      const useToken = opts.squareAccessToken || squareAccessToken;
      const useLocation = squareLocationId; // TODO: fetch merchant's location via their token

      const paymentLinkBody: Record<string, unknown> = {
        idempotency_key: idempotencyKey,
        payment_note: opts.referenceCode,
        quick_pay: {
          name: `${opts.businessName} - ${opts.referenceCode}`,
          price_money: {
            amount: amountInCents,
            currency: opts.currency.toUpperCase(),
          },
          location_id: useLocation,
        },
        checkout_options: {
          redirect_url: `${callbackUrl}/api/payments/square-callback?ref=${idempotencyKey}`,
          accepted_payment_methods: {
            cash_app_pay: true,
            apple_pay: true,
            google_pay: true,
          },
        },
        pre_populated_data: {
          buyer_email: opts.userEmail || undefined,
          buyer_phone_number: opts.phone || undefined,
        },
      };

      // Add platform fee for connected merchants (split payment)
      if (opts.squareMerchantId && opts.platformFeeAmount) {
        const feeInCents = Math.round(opts.platformFeeAmount * 100);
        (paymentLinkBody.checkout_options as Record<string, unknown>).app_fee_money = {
          amount: feeInCents,
          currency: opts.currency.toUpperCase(),
        };
      }

      // Use the connected merchant's token if available
      const requestFn = opts.squareAccessToken
        ? async (path: string, body: Record<string, unknown>) => {
            const response = await fetch(`${getSquareBaseUrl()}${path}`, {
              method: 'POST',
              headers: {
                'Square-Version': '2024-12-18',
                Authorization: `Bearer ${opts.squareAccessToken}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify(body),
              signal: AbortSignal.timeout(15000),
            });
            return response.json() as Promise<Record<string, unknown>>;
          }
        : squareRequest;

      const result = await requestFn('/v2/online-checkout/payment-links', paymentLinkBody);

      const paymentLink = result.payment_link as Record<string, unknown> | undefined;
      if (!paymentLink?.id || !paymentLink?.url) {
        logger.error('[SQUARE] Payment link creation failed:', safeProviderError(result));
        return null;
      }

      const squareRef = paymentLink.id as string;
      const orderId = paymentLink.order_id as string | undefined;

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
          gateway: 'square',
          gateway_reference: squareRef,
          status: 'pending',
          metadata: {
            square_payment_link_id: squareRef,
            square_order_id: orderId || null,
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

      return { url: paymentLink.url as string, reference: squareRef };
    } catch (error) {
      logger.withContext({ op: 'square.init', ...safeLogErrorContext(error) }).error('[SQUARE] init error');
      return null;
    }
  }

  async verifyPayment(supabase: SupabaseClient, reference: string): Promise<boolean> {
    if (!squareAccessToken || reference.startsWith('mock_')) {
      if (process.env.NODE_ENV === 'production') {
        throw new Error('Payment gateway not configured: missing Square access token');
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
      // Look up the order ID from the payment metadata
      const { data: paymentRecord } = await supabase
        .from('payments')
        .select('id, booking_id, amount, metadata')
        .eq('gateway_reference', reference)
        .single();

      if (!paymentRecord) return false;

      const metadata = paymentRecord.metadata as Record<string, string> | null;
      const squareOrderId = metadata?.square_order_id;

      if (!squareOrderId) return false;

      const orderResult = await squareGet(`/v2/orders/${encodeURIComponent(squareOrderId)}`);
      const order = orderResult.order as Record<string, unknown> | undefined;

      if (order?.state === 'COMPLETED') {
        // Detect actual payment method from order tenders
        const tenders = (order.tenders || []) as Array<{ type?: string }>;
        const tenderType = tenders[0]?.type || '';
        const paymentMethod = tenderType === 'CASH_APP' ? 'cash_app_pay'
          : tenderType === 'WALLET' ? 'apple_pay'
          : tenderType === 'CARD' ? 'card'
          : 'square';

        await supabase
          .from('payments')
          .update({
            status: 'success',
            gateway_status: 'completed',
            payment_method: paymentMethod,
            paid_at: new Date().toISOString(),
          })
          .eq('id', paymentRecord.id);

        if (paymentRecord.booking_id) {
          await supabase
            .from('bookings')
            .update({ deposit_status: 'paid', status: 'confirmed', confirmed_at: new Date().toISOString() })
            .eq('id', paymentRecord.booking_id);
        }
        return true;
      }
      return false;
    } catch (error) {
      logger.withContext({ op: 'square.verify', ...safeLogErrorContext(error) }).error('Square verify error');
      return false;
    }
  }

  async refundPayment(opts: RefundPaymentOpts): Promise<RefundResult> {
    // Mock mode
    if (!squareAccessToken || opts.gatewayReference.startsWith('mock_')) {
      if (process.env.NODE_ENV === 'production') {
        throw new Error('Payment gateway not configured: missing Square access token');
      }
      return {
        success: true,
        outcome: 'terminal_success' as const,
        gatewayRefundReference: `mock_refund_square_${Date.now()}`,
        gatewayResponse: { mock: true },
      };
    }

    try {
      // Square payment links use order IDs — we need to find the payment_id from the order
      // The gateway_reference for Square is the payment link ID; the order ID is in metadata.
      // First, try to retrieve the order to find associated payment IDs.
      const orderResult = await squareGet(`/v2/orders/${encodeURIComponent(opts.gatewayReference)}`);
      let paymentId: string | undefined;

      const order = orderResult.order as Record<string, unknown> | undefined;
      if (order) {
        // Extract payment ID from order tenders
        const tenders = (order.tenders || []) as Array<{ id?: string; payment_id?: string }>;
        paymentId = tenders[0]?.payment_id || tenders[0]?.id;
      }

      // If the reference is already a payment ID (starts with a known pattern or order lookup failed)
      if (!paymentId) {
        // Assume the gateway_reference might be a payment ID directly
        paymentId = opts.gatewayReference;
      }

      const refundBody: Record<string, unknown> = {
        idempotency_key: opts.idempotencyKey || randomUUID(),
        payment_id: paymentId,
        reason: opts.reason || 'Refund requested',
      };

      // Amount is optional — omit for full refund
      if (opts.amount != null) {
        refundBody.amount_money = {
          amount: Math.round(opts.amount * 100), // convert to cents
          currency: (opts.currency || 'USD').toUpperCase(),
        };
      }

      const result = await squareRequest('/v2/refunds', refundBody);

      const refund = result.refund as Record<string, unknown> | undefined;
      if (refund?.id) {
        // Square lifecycle: PENDING, COMPLETED, FAILED, REJECTED
        const providerStatus = (refund.status as string) || 'unknown';
        const outcome = providerStatus === 'COMPLETED' ? 'terminal_success' as const
          : (providerStatus === 'FAILED' || providerStatus === 'REJECTED') ? 'terminal_failure' as const
          : 'provider_pending' as const; // PENDING or unknown
        return {
          success: outcome === 'terminal_success',
          outcome,
          providerRefundId: refund.id as string,
          providerStatus,
          gatewayRefundReference: refund.id as string,
          gatewayResponse: result,
        };
      }

      const errors = result.errors as Array<{ detail?: string; code?: string }> | undefined;
      if (errors?.length) {
        const errorMsg = errors[0]?.detail || 'Square refund failed';
        logger.error('[SQUARE] Refund failed:', safeProviderError(result));
        return { success: false, outcome: 'terminal_failure' as const, errorMessage: errorMsg, gatewayResponse: result };
      }
      // No refund ID and no explicit error = unknown
      return { success: false, outcome: 'transport_unknown' as const, errorMessage: 'Square refund: unexpected response', gatewayResponse: result };
    } catch (error) {
      logger.withContext({ op: 'square.refund', ...safeLogErrorContext(error) }).error('[SQUARE] Refund error');
      return { success: false, outcome: 'transport_unknown' as const, errorMessage: (error as Error).message };
    }
  }

  async queryRefundStatus(refundReference: string): Promise<import('./types').RefundStatusResult> {
    const response = await fetch(`${getSquareBaseUrl()}/v2/refunds/${encodeURIComponent(refundReference)}`, {
      headers: {
        'Square-Version': '2024-12-18',
        Authorization: `Bearer ${squareAccessToken}`,
      },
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
    const refund = data.refund as Record<string, unknown> | undefined;
    const status = (refund?.status as string) || 'unknown';
    return {
      providerStatus: status,
      outcome: status === 'COMPLETED' ? 'terminal_success'
        : (status === 'FAILED' || status === 'REJECTED') ? 'terminal_failure'
        : status === 'PENDING' ? 'provider_pending'
        : 'transport_unknown', // unknown/unrecognized status → conservative
      providerRefundId: refund?.id as string,
    };
  }
}
