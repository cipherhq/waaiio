/**
 * A customer paid an online link that Waaiio had already closed, for a booking or invoice
 * with a tax record. The payment is refused as before; this tells people about it, once:
 * a dashboard alert to the shop and an email to Waaiio's admin (shop name, reference and
 * amount only). Orders are not handled here: they have their own late payment record and
 * notices (late-payment-notices.ts).
 */
import { after } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { sendEmail } from '@/lib/email/client';
import { wrap, p, esc } from '@/lib/email/templates';
import { reportFailure } from '@/lib/observability/report-failure';
import { decideLateCustody, type LateCustody } from './late-payment-custody';
import { formatAmount } from './late-payment-notices';
import { shopCustodySentence } from './late-payment-words';
import { ADMIN_ALERT_ADDRESS } from './refund-approval-notify';

/** Approved by the Owner, 2026-12-25. `sale` is "invoice INV-1024" or "booking BK-7". */
export function closedLinkWords(n: { shop: string; sale: string; amount: string; custody: LateCustody }) {
  const holder = n.custody === 'waaiio_held' ? 'Waaiio holds the money.'
    : n.custody === 'merchant_own' ? "The money is in the shop's own Paystack account."
      : 'Check in Paystack who holds the money.';
  return {
    alertTitle: 'Payment on a closed link',
    alertText: `${n.amount} was paid online for ${n.sale} after its payment link was closed, so it was not added to the sale. If you also confirmed a bank transfer for it, the customer has paid twice. ${shopCustodySentence(n.custody)}`,
    emailSubject: `Payment on a closed link: ${n.shop}`,
    emailText: `${n.shop}: a payment of ${n.amount} for ${n.sale} arrived after its link was closed. It is not counted on the sale. ${holder} Please arrange the refund.`,
  };
}

/** Sends the two notices for one refused payment. Never throws. */
export async function sendClosedLinkNotice(service: SupabaseClient, paymentId: string): Promise<void> {
  const report = (op: string, err: unknown) => reportFailure(err, { area: 'payment_success', op, paymentId });
  try {
    const { data: payment, error } = await service.from('payments')
      .select('business_id, amount, currency, gateway, status, gateway_status, metadata, fee_basis, tax_allocation, booking_id, invoice_id')
      .eq('id', paymentId).maybeSingle();
    if (error) throw error;
    const saleId = payment?.booking_id ?? payment?.invoice_id;
    // Only a link that Waaiio closed because the provider said it was not paid.
    if (!payment?.tax_allocation || !saleId || payment.status !== 'failed'
      || !payment.gateway_status?.startsWith('provider_terminal_')) return;
    const [kind, table] = payment.booking_id ? ['booking', 'bookings'] : ['invoice', 'invoices'];

    const [shop, sale, { custody }] = await Promise.all([
      service.from('businesses').select('name').eq('id', payment.business_id).single(),
      service.from(table).select('reference_code').eq('id', saleId).eq('business_id', payment.business_id).single(),
      decideLateCustody(service, payment),
    ]);
    if (shop.error || sale.error) throw shop.error || sale.error;
    const words = closedLinkWords({
      shop: shop.data.name, sale: `${kind} ${sale.data.reference_code}`,
      amount: formatAmount(payment.amount, payment.currency), custody,
    });

    // The alert's own ID is the payment's ID, so the database keeps one alert per payment
    // even when Paystack sends the same message twice at once. Only its creator sends the email.
    const { error: alertError } = await service.from('alerts').insert({
      id: paymentId, business_id: payment.business_id, type: 'late_payment', severity: 'critical',
      title: words.alertTitle, message: words.alertText, metadata: { payment_id: paymentId },
    });
    if (alertError?.code === '23505') return;
    if (alertError) report('closed_link_alert', alertError); // the email still goes; the next repeat tries the alert again

    const sent = await sendEmail({
      to: ADMIN_ALERT_ADDRESS, subject: words.emailSubject, html: wrap(p(esc(words.emailText)), { whyLine: 'none' }),
      idempotencyKey: `closed-link-admin/${paymentId}`,
    });
    if (!sent.success) report('closed_link_email', new Error('closed link email not sent'));
  } catch (err) {
    report('closed_link_notice', err);
  }
}

/** Starts the notice beside the payment path: never awaited, never changes the payment's answer. */
export function sendClosedLinkNoticeNow(service: SupabaseClient, paymentId: string): void {
  const notice = sendClosedLinkNotice(service, paymentId);
  try { after(notice); } catch { /* outside a request (cron, tests): it is already running */ }
}
