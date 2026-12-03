import type { SupabaseClient } from '@supabase/supabase-js';
import { randomUUID } from 'crypto';
import type { PaymentGateway, InitPaymentOpts, InitPaymentResult, RefundPaymentOpts, RefundResult } from './types';
import { logger } from '@/lib/logger';
import { observeProvider } from '@/lib/observability';
import { normalizeError } from '@/lib/errors';

const flutterwaveSecretKey = process.env.FLUTTERWAVE_SECRET_KEY || '';

export class FlutterwaveGateway implements PaymentGateway {
  name = 'flutterwave' as const;

  async initializePayment(opts: InitPaymentOpts): Promise<InitPaymentResult | null> {
    // #264: v1 uses canonical referenceCode as tx_ref for deterministic verify/recovery.
    // v0 (legacy) preserves the random flw_ prefix for backward compatibility.
    const txRef = opts.existingPaymentId ? opts.referenceCode : `flw_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
    const email = opts.userEmail || `${opts.phone.replace('+', '')}@${process.env.FALLBACK_EMAIL_DOMAIN || 'whatsapp.waaiio.com'}`;

    // BYO: use business's own API key; platform flow: use platform key
    const secretKey = opts.isByo && opts.byoSecretKey ? opts.byoSecretKey : flutterwaveSecretKey;

    try {
      // Mock mode when no secret key
      if (!secretKey) {
        if (process.env.NODE_ENV === 'production') {
          throw new Error('Payment gateway not configured: missing Flutterwave secret key');
        }
        const mockRef = `mock_flw_${randomUUID()}`;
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
          gateway: 'flutterwave',
          gateway_reference: mockRef,
          status: 'pending',
          metadata: { reference_code: opts.referenceCode, channel: 'whatsapp', order_id: opts.orderId || null, byo: !!opts.isByo },
        });
        return { url: `${process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com'}/pay?ref=${mockRef}`, reference: mockRef };
      }

      const callbackUrl = opts.callbackUrl || process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com';

      // Build split params
      let splitParams: Record<string, unknown> = {};
      if (opts.isByo && opts.byoPlatformSubaccount && opts.platformFeeAmount != null) {
        // BYO reversed split: platform subaccount on business's account
        // transaction_charge = amount business keeps (their share)
        const businessKeeps = opts.amount - opts.platformFeeAmount;
        splitParams = {
          subaccounts: [{
            id: opts.byoPlatformSubaccount,
            transaction_charge_type: 'flat',
            transaction_charge: businessKeeps,
          }],
        };
      } else if (opts.subaccountCode) {
        // Normal platform split
        splitParams = {
          subaccounts: [{
            id: opts.subaccountCode,
            transaction_charge_type: 'flat',
            transaction_charge: opts.platformFeeAmount || 0,
          }],
        };
      }

      const data = await observeProvider({
        gateway: 'flutterwave',
        amount: opts.amount, currency: opts.currency,
        businessId: opts.businessId,
      }, async () => {
        const response = await fetch('https://api.flutterwave.com/v3/payments', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${secretKey}`,
            'Content-Type': 'application/json',
            'X-Idempotency-Key': opts.referenceCode || txRef,
          },
          signal: AbortSignal.timeout(15000),
          body: JSON.stringify({
            tx_ref: txRef,
            amount: opts.amount,
            currency: opts.currency,
            redirect_url: `${callbackUrl}/payment-success?ref=${opts.referenceCode}`,
            ...splitParams,
            ...(opts.channels?.length ? { payment_options: opts.channels.join(',') } : {}),
            customer: {
              email,
              phonenumber: opts.phone,
              name: opts.businessName,
            },
            meta: {
              booking_id: opts.bookingId || null,
              order_id: opts.orderId || null,
              user_id: opts.userId,
              reference_code: opts.referenceCode,
              channel: 'whatsapp',
              byo: !!opts.isByo,
              byo_business_id: opts.byoBusinessId || null,
            },
            customizations: {
              title: opts.businessName,
              description: `Payment - ${opts.referenceCode}`,
            },
          }),
        });
        return response.json();
      });

      if (data.status !== 'success' || !data.data?.link) {
        logger.error('Flutterwave init failed:', data);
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
          gateway: 'flutterwave',
          gateway_reference: txRef,
          status: 'pending',
          metadata: {
            flw_link: data.data.link,
            reference_code: opts.referenceCode,
            channel: 'whatsapp',
            order_id: opts.orderId || null,
            ...(opts.isByo && { byo: true, byo_business_id: opts.byoBusinessId }),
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

      return { url: data.data.link, reference: txRef };
    } catch (error) {
      logger.error('Flutterwave init error:', normalizeError(error).message);
      return null;
    }
  }

  async verifyPayment(supabase: SupabaseClient, reference: string, byoSecretKey?: string): Promise<boolean> {
    const secretKey = byoSecretKey || flutterwaveSecretKey;
    // Mock mode
    if (!secretKey || reference.startsWith('mock_')) {
      if (process.env.NODE_ENV === 'production') {
        throw new Error('Payment gateway not configured: missing Flutterwave secret key');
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
      const searchData = await observeProvider({
        gateway: 'flutterwave', providerRef: reference,
      }, async () => {
        const searchRes = await fetch(
          `https://api.flutterwave.com/v3/transactions/verify_by_reference?tx_ref=${encodeURIComponent(reference)}`,
          { headers: { Authorization: `Bearer ${secretKey}` }, signal: AbortSignal.timeout(15000) },
        );
        return searchRes.json();
      });

      if (searchData.status === 'success' && searchData.data?.status === 'successful') {
        const { data: payment } = await supabase
          .from('payments')
          .select('id, booking_id, amount')
          .eq('gateway_reference', reference)
          .single();

        if (payment) {
          const webhookAmount = searchData.data.amount as number;
          if (webhookAmount !== payment.amount) return false;

          await supabase
            .from('payments')
            .update({
              status: 'success',
              gateway_status: 'successful',
              payment_method: (searchData.data.payment_type as string) || 'card',
              card_last_four: searchData.data.card?.last_4digits || null,
              card_brand: searchData.data.card?.type || null,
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
      logger.error('Flutterwave verify error:', normalizeError(error).message);
      return false;
    }
  }

  async refundPayment(opts: RefundPaymentOpts): Promise<RefundResult> {
    const secretKey = opts.byoSecretKey || flutterwaveSecretKey;

    // Mock mode
    if (!secretKey || opts.gatewayReference.startsWith('mock_')) {
      if (process.env.NODE_ENV === 'production') {
        throw new Error('Payment gateway not configured: missing Flutterwave secret key');
      }
      return {
        success: true,
        outcome: 'terminal_success' as const,
        gatewayRefundReference: `mock_refund_flw_${Date.now()}`,
        gatewayResponse: { mock: true },
      };
    }

    try {
      // First resolve tx_ref to transaction id via verify-by-reference
      const verifyRes = await fetch(
        `https://api.flutterwave.com/v3/transactions/verify_by_reference?tx_ref=${encodeURIComponent(opts.gatewayReference)}`,
        { headers: { Authorization: `Bearer ${secretKey}` }, signal: AbortSignal.timeout(15000) },
      );
      const verifyData = await verifyRes.json();

      if (verifyData.status !== 'success' || !verifyData.data?.id) {
        return {
          success: false,
          outcome: 'terminal_failure' as const,
          errorMessage: 'Could not resolve Flutterwave transaction reference',
          gatewayResponse: verifyData,
        };
      }

      const transactionId = verifyData.data.id as number;

      const body: Record<string, unknown> = {};
      if (opts.amount != null) {
        body.amount = Math.round(opts.amount * 100) / 100; // 2 decimals, no float noise
      }

      const refundRes = await fetch(
        `https://api.flutterwave.com/v3/transactions/${transactionId}/refund`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${secretKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(15000),
        },
      );

      const refundData = await refundRes.json();

      // Flutterwave lifecycle: new → pending → succeeded | failed
      // API response status:'success' means request accepted, NOT refund completed
      const providerRefundId = refundData.data?.id?.toString();
      if (refundData.status === 'success') {
        return {
          success: false, // conservative: accepted ≠ completed
          outcome: 'provider_pending' as const,
          providerRefundId,
          providerStatus: 'pending',
          gatewayRefundReference: providerRefundId,
          gatewayResponse: refundData.data,
        };
      }

      // Explicit API error
      if (refundData.status === 'error' || refundData.message) {
        return {
          success: false,
          outcome: 'terminal_failure' as const,
          errorMessage: refundData.message || 'Flutterwave refund failed',
          gatewayResponse: refundData,
        };
      }

      return {
        success: false,
        outcome: 'transport_unknown' as const,
        errorMessage: 'Flutterwave refund: unexpected response',
        gatewayResponse: refundData,
      };
    } catch (error) {
      return {
        success: false,
        outcome: 'transport_unknown' as const,
        errorMessage: `Flutterwave refund error: ${normalizeError(error).message}`,
      };
    }
  }

  async queryRefundStatus(refundReference: string, queryOpts?: { byoSecretKey?: string }): Promise<import('./types').RefundStatusResult> {
    const secretKey = queryOpts?.byoSecretKey || flutterwaveSecretKey;
    const response = await fetch(`https://api.flutterwave.com/v3/refunds/${encodeURIComponent(refundReference)}`, {
      headers: { Authorization: `Bearer ${secretKey}` },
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
    // Flutterwave's refund statuses (developer.flutterwave.com/docs/payment-operations/refunds):
    // plain "completed" means initiated and still pending disbursement; the refund is done
    // only at a "completed-*" value (bank transfer, momo, mpgs, offline, preauth).
    // "processing" and "pending-*" are still in progress.
    return {
      providerStatus: status,
      outcome: status.startsWith('completed-') ? 'terminal_success'
        : status === 'failed' ? 'terminal_failure'
        : 'provider_pending',
      providerRefundId: data.data?.id?.toString(),
    };
  }
}
