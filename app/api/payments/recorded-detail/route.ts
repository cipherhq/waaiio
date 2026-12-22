import { NextResponse, type NextRequest } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { merchantReportId, merchantReportOwner, currentMerchantReportOwner } from '@/lib/payments/merchant-report-owner';
import { buildPaymentPanel, feeRowFor, readRecordedDeliveryEvidence, PANEL_PAYMENT_INTERNAL_FIELDS, type PanelPayment } from '@/lib/admin-payment-panel';

const respond = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: { 'Cache-Control': 'private, no-store' } });

export async function GET(request: NextRequest) {
  try {
    const businessKey = merchantReportId.safeParse(request.nextUrl.searchParams.get('businessId'));
    const paymentKey = merchantReportId.safeParse(request.nextUrl.searchParams.get('paymentId'));
    if (!businessKey.success || !paymentKey.success) return respond({ error: 'Invalid payment scope' }, 400);
    const owner = await merchantReportOwner(businessKey.data.toLowerCase());
    if (!owner) return respond({ error: 'Unable to access payment' }, 403);
    const paymentId = paymentKey.data.toLowerCase();
    const service = createServiceClient();
    const readPayment = () => service.from('payments').select(PANEL_PAYMENT_INTERNAL_FIELDS)
      .eq('business_id', owner.business.id).eq('id', paymentId).eq('status', 'success').eq('dva_sale_visible', true).is('deleted_at', null).maybeSingle<PanelPayment>();
    const initial = await readPayment();
    if (initial.error) return respond({ error: 'Unable to load payment detail' }, 503);
    const payment = initial.data;
    if (!payment || payment.id !== paymentId || payment.business_id !== owner.business.id) return respond({ error: 'Payment not found' }, 404);
    const [candidate, delivery, refunds] = await Promise.all([
      feeRowFor(service, payment), readRecordedDeliveryEvidence(service, payment),
      service.from('refunds').select('status', { count: 'exact' }).eq('business_id', owner.business.id).eq('payment_id', paymentId).limit(50),
    ]);
    if (refunds.error || !Array.isArray(refunds.data) || refunds.count !== refunds.data.length) return respond({ error: 'Unable to verify payment detail' }, 503);
    const fee = candidate?.business_id === owner.business.id ? candidate : null;
    const panel = buildPaymentPanel({ role: 'support', payment, fee, refunds: refunds.data, lastPayout: null, delivery });
    const [current, currentFee, currentDelivery, currentRefunds] = await Promise.all([
      readPayment(), feeRowFor(service, payment), readRecordedDeliveryEvidence(service, payment),
      service.from('refunds').select('status', { count: 'exact' }).eq('business_id', owner.business.id).eq('payment_id', paymentId).limit(50),
    ]);
    if (current.error || !current.data || JSON.stringify(current.data) !== JSON.stringify(payment) || JSON.stringify(currentFee) !== JSON.stringify(candidate)
      || JSON.stringify(currentDelivery) !== JSON.stringify(delivery) || currentRefunds.error || currentRefunds.count !== refunds.count
      || JSON.stringify(currentRefunds.data) !== JSON.stringify(refunds.data) || !await currentMerchantReportOwner(owner)) {
      return respond({ error: 'Payment or access changed. Refresh before retrying.' }, 409);
    }
    // Exactly the selected sale display, no role-specific admin balance,
    // internal routing proofs, receipt token, or stored customer fields.
    return respond({ paymentId, currency: payment.currency, route: panel.route, gross: panel.received, merchant_gross: panel.merchant_gross,
      not_received: panel.not_received, waaiio_fee: panel.waaiio_fee, provider_fee: panel.provider_fee, shop_gets: panel.shop_gets,
      refunded: panel.refunded, tax: panel.tax, refund_words: panel.refund_words });
  } catch {
    return respond({ error: 'Unable to verify payment detail' }, 503);
  }
}
