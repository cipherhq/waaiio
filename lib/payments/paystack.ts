import type { SupabaseClient } from '@supabase/supabase-js';
import { randomUUID } from 'crypto';
import type { PaymentGateway, InitPaymentOpts, InitPaymentResult, RefundPaymentOpts, RefundResult } from './types';
import { logger } from '@/lib/logger';
import { observeProvider } from '@/lib/observability';
import { normalizeError, safeLogErrorContext } from '@/lib/errors';
import { safeProviderError } from '@/lib/redact';
import { paystackValidationDiagnostic } from './paystack-validation-diagnostic';
import { paystackByoSplit, paystackMerchantSplit } from './paystack-split';
import { withAlwaysOnPaystackChannels } from './payment-channels';
import { isReservedEmailDomain } from '@/lib/bot/flows/shared/user';

const paystackSecretKey = process.env.PAYSTACK_SECRET_KEY || '';

export class PaystackGateway implements PaymentGateway {
  name = 'paystack' as const;

  async initializePayment(opts: InitPaymentOpts): Promise<InitPaymentResult | null> {
    const idempotencyKey = randomUUID();
    const amountInKobo = Math.round(opts.amount * 100);
    // For shared-platform Paystack (non-BYO, non-Connect): ALWAYS use the deterministic
    // internal email alias from canonical phone. This ensures the authorization email is
    // consistent for later charge_authorization (Paystack requires email match).
    // BYO/Connect may keep their existing email behavior (not eligible for global saved card).
    const isSharedPlatform = !opts.isByo && !opts.connectAccountId;
    const { internalPaymentEmailAlias, canonicalSavedCardPhone } = await import('./saved-card-compat');
    const canonicalPhone = canonicalSavedCardPhone(opts.phone);
    if (!canonicalPhone) {
      logger.error('[PAYSTACK] Invalid phone for payment initialization — fail closed', { phone: opts.phone?.slice(0, 6) });
      return null;
    }
    // A reserved test domain (e.g. @example.invalid) can never receive mail and Paystack
    // rejects it (#1062), so treat it as no email and use the alias.
    const customerEmail = opts.userEmail && !isReservedEmailDomain(opts.userEmail) ? opts.userEmail : undefined;
    const email = isSharedPlatform
      ? internalPaymentEmailAlias(canonicalPhone)
      : (customerEmail || internalPaymentEmailAlias(canonicalPhone));

    // Connect mode: use platform key; BYO: business's own key; else: platform key
    const secretKey = opts.connectAccountId
      ? paystackSecretKey
      : (opts.isByo && opts.byoSecretKey ? opts.byoSecretKey : paystackSecretKey);

    try {
      if (!secretKey) {
        if (process.env.NODE_ENV === 'production') {
          throw new Error('Payment gateway not configured: missing Paystack secret key');
        }
        const mockRef = `mock_ps_${idempotencyKey}`;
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
          gateway: 'paystack',
          gateway_reference: mockRef,
          status: 'pending',
          metadata: { reference_code: opts.referenceCode, channel: 'whatsapp', order_id: opts.orderId || null, byo: !!opts.isByo },
        });
        return { url: `${process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com'}/pay?ref=${mockRef}`, reference: mockRef };
      }

      // Build split params
      let splitParams: Record<string, unknown> = {};
      if (opts.connectAccountId) {
        // Connect mode: split is pre-configured at account level, no params needed
      } else if (opts.isByo && opts.byoPlatformSubaccount && opts.platformFeeAmount != null) {
        // BYO reversed split: platform subaccount on business's account receives platform fee
        // transaction_charge = amount business keeps (total minus platform fee) in kobo
        // The business (main account) bears Paystack's fee — see paystack-split.ts.
        const businessKeeps = Math.round((opts.amount - opts.platformFeeAmount) * 100);
        splitParams = paystackByoSplit(opts.byoPlatformSubaccount, businessKeeps);
      } else if (opts.subaccountCode) {
        // Normal platform split: business subaccount on platform account.
        // The business (subaccount) bears Paystack's fee, and a 0 fee is sent as 0
        // (never omitted, which would apply the subaccount's default percentage).
        splitParams = paystackMerchantSplit(
          opts.subaccountCode,
          Math.round((opts.platformFeeAmount ?? 0) * 100),
        );
      }

      // Owner 2026-12-09: Pay with Transfer is always on whenever a channel list is sent.
      const channels = withAlwaysOnPaystackChannels(opts.channels);

      // Build headers — add X-Connect-Account for Connect mode
      const headers: Record<string, string> = {
        Authorization: `Bearer ${secretKey}`,
        'Content-Type': 'application/json',
      };
      if (opts.connectAccountId) {
        headers['X-Connect-Account'] = opts.connectAccountId;
      }

      let httpStatus: unknown;
      const data = await observeProvider({
        gateway: 'paystack',
        amount: opts.amount, currency: opts.currency,
        businessId: opts.businessId,
      }, async () => {
        const response = await fetch('https://api.paystack.co/transaction/initialize', {
          method: 'POST',
          headers,
          signal: AbortSignal.timeout(15000),
          body: JSON.stringify({
            email,
            amount: amountInKobo,
            currency: opts.currency,
            reference: opts.referenceCode,
            callback_url: `${process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com'}/payment-success?ref=${opts.referenceCode}`,
            ...(channels ? { channels } : {}),
            ...splitParams,
            metadata: {
              booking_id: opts.bookingId || null,
              order_id: opts.orderId || null,
              user_id: opts.userId,
              reference_code: opts.referenceCode,
              channel: 'whatsapp',
              byo: !!opts.isByo,
              connect: !!opts.connectAccountId,
              byo_business_id: opts.byoBusinessId || null,
              custom_fields: [
                { display_name: 'Business', variable_name: 'business', value: opts.businessName },
                { display_name: 'Ref', variable_name: 'ref', value: opts.referenceCode },
                // WD-F21: the shop's items and Waaiio Delivery as separate lines (Waaiio Delivery is Waaiio's).
                ...(opts.waaiioDeliveryAmount ? [
                  { display_name: 'Items', variable_name: 'items_amount',
                    value: (Math.round((opts.amount - opts.waaiioDeliveryAmount) * 100) / 100).toFixed(2) },
                  { display_name: 'Waaiio Delivery (by Waaiio)', variable_name: 'waaiio_delivery_amount',
                    value: opts.waaiioDeliveryAmount.toFixed(2) },
                ] : []),
              ],
            },
          }),
        });
        httpStatus = response.status;
        return response.json();
      });
      if (!data.status) {
        logger.error('[PAYSTACK] Initialize failed:', safeProviderError(data), paystackValidationDiagnostic(data, httpStatus));
        throw new Error(data.message || 'Payment gateway rejected the request');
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
          gateway: 'paystack',
          gateway_reference: data.data.reference,
          status: 'pending',
          metadata: {
            access_code: data.data.access_code,
            reference_code: opts.referenceCode,
            channel: 'whatsapp',
            order_id: opts.orderId || null,
            ...(opts.isByo && { byo: true, byo_business_id: opts.byoBusinessId }),
            ...(opts.connectAccountId && { connect: true, connect_account_id: opts.connectAccountId }),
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

      return { url: data.data.authorization_url, reference: data.data.reference };
    } catch (error) {
      logger.withContext({ op: 'paystack.init', ...safeLogErrorContext(error) }).error('Paystack init error');
      return null;
    }
  }

  async verifyPayment(supabase: SupabaseClient, reference: string, byoSecretKey?: string): Promise<boolean> {
    const secretKey = byoSecretKey || paystackSecretKey;
    if (!secretKey || reference.startsWith('mock_')) {
      if (process.env.NODE_ENV === 'production') {
        throw new Error('Payment gateway not configured: missing Paystack secret key');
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
      const data = await observeProvider({
        gateway: 'paystack', providerRef: reference,
      }, async () => {
        const response = await fetch(
          `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
          { headers: { Authorization: `Bearer ${secretKey}` }, signal: AbortSignal.timeout(15000) },
        );
        return response.json();
      });

      if (data?.data?.status === 'success') {
        const { data: payment } = await supabase
          .from('payments')
          .select('id, booking_id, amount')
          .eq('gateway_reference', reference)
          .single();

        if (payment) {
          const webhookAmountKobo = data.data.amount as number;
          const expectedKobo = payment.amount * 100;
          if (webhookAmountKobo !== expectedKobo) return false;

          const authorization = data.data.authorization as Record<string, string> | undefined;
          await supabase
            .from('payments')
            .update({
              status: 'success',
              gateway_status: 'success',
              payment_method: (data.data.channel as string) || 'card',
              card_last_four: authorization?.last4 || null,
              card_brand: authorization?.brand || null,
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
      logger.withContext({ op: 'paystack.verify', ...safeLogErrorContext(error) }).error('Paystack verify error');
      return false;
    }
  }

  async refundPayment(opts: RefundPaymentOpts): Promise<RefundResult> {
    const secretKey = opts.byoSecretKey || paystackSecretKey;

    // Mock mode
    if (!secretKey || opts.gatewayReference.startsWith('mock_')) {
      if (process.env.NODE_ENV === 'production') {
        throw new Error('Payment gateway not configured: missing Paystack secret key');
      }
      return {
        success: true,
        outcome: 'terminal_success' as const,
        gatewayRefundReference: `mock_refund_ps_${Date.now()}`,
        gatewayResponse: { mock: true },
      };
    }

    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${secretKey}`,
        'Content-Type': 'application/json',
      };
      if (opts.connectAccountId) {
        headers['X-Connect-Account'] = opts.connectAccountId;
      }

      const body: Record<string, unknown> = {
        transaction: opts.gatewayReference,
      };
      if (opts.amount != null) {
        body.amount = Math.round(opts.amount * 100); // convert to kobo
      }

      const response = await fetch('https://api.paystack.co/refund', {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });

      const data = await response.json();

      if (data.status === true) {
        const refundData = data.data as Record<string, unknown> | undefined;
        const providerRefundId = refundData?.id?.toString() || (refundData?.transaction as Record<string, unknown>)?.reference?.toString();
        const providerStatus = (refundData?.status as string) || 'unknown';
        // Paystack lifecycle: pending → processing → processed | failed
        const outcome = providerStatus === 'processed' ? 'terminal_success' as const
          : providerStatus === 'failed' ? 'terminal_failure' as const
          : 'provider_pending' as const; // pending, processing, or unknown = conservative
        return {
          success: outcome === 'terminal_success',
          outcome,
          providerRefundId,
          providerStatus,
          gatewayRefundReference: providerRefundId,
          gatewayResponse: data.data,
        };
      }

      // Explicit API rejection (status !== true with a response)
      return {
        success: false,
        outcome: 'terminal_failure' as const,
        errorMessage: data.message || 'Paystack refund failed',
        gatewayResponse: data,
      };
    } catch (error) {
      return {
        success: false,
        outcome: 'transport_unknown' as const,
        errorMessage: `Paystack refund error: ${normalizeError(error).message}`,
      };
    }
  }

  async queryRefundStatus(refundReference: string, queryOpts?: { byoSecretKey?: string; connectAccountId?: string }): Promise<import('./types').RefundStatusResult> {
    const secretKey = queryOpts?.byoSecretKey || paystackSecretKey;
    // Same headers as the refund POST in refundPayment.
    const headers: Record<string, string> = { Authorization: `Bearer ${secretKey}` };
    if (queryOpts?.connectAccountId) {
      headers['X-Connect-Account'] = queryOpts.connectAccountId;
    }
    const response = await fetch(`https://api.paystack.co/refund/${encodeURIComponent(refundReference)}`, {
      headers,
      signal: AbortSignal.timeout(15000),
    });
    // A non-OK or unreadable answer says nothing about the refund: never read it as a status.
    if (!response.ok) return { providerStatus: `http_${response.status}`, outcome: 'transport_unknown' };
    let data;
    try {
      data = await response.json();
    } catch {
      return { providerStatus: 'unreadable_body', outcome: 'transport_unknown' };
    }
    const status = (data.data?.status as string) || 'unknown';
    return {
      providerStatus: status,
      outcome: status === 'processed' ? 'terminal_success'
        : status === 'failed' ? 'terminal_failure'
        : 'provider_pending',
      providerRefundId: data.data?.id?.toString(),
    };
  }
}
