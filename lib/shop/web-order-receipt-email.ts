/**
 * Web shop emailed receipt (#1201 step 2, Owner Q9; wording approved 2026-12-17).
 *
 * Who gets it: only the email a customer confirmed with a code at checkout
 * (web_checkout_tokens.email_verified), and only for a payment that started on the web.
 * When: once per payment, as the `customer_order_email` terminal effect of payment
 * confirmation (lib/payments/send-confirmation.ts); a failed send throws, so the effect
 * is retried, never recorded as sent.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

/** The confirmed email for this web order's payment, or null when none applies. */
export async function loadWebOrderReceiptEmail(
  supabase: SupabaseClient, paymentId: string, orderId: string,
): Promise<string | null> {
  const { data: pay } = await supabase.from('payments').select('metadata').eq('id', paymentId).maybeSingle();
  const meta = (pay?.metadata || {}) as Record<string, unknown>;
  if (meta._confirmation_origin !== 'web' && meta.source !== 'web_shop') return null;
  const { data: token } = await supabase
    .from('web_checkout_tokens').select('email, email_verified')
    .eq('order_id', orderId).maybeSingle();
  const email = typeof token?.email === 'string' ? token.email.trim() : '';
  return token?.email_verified === true && email ? email : null;
}

export async function sendWebOrderReceiptEmail(params: {
  to: string; paymentId: string; orderId: string; businessName: string; amount: string; referenceCode: string;
}): Promise<void> {
  const { canonicalPublicOrigin } = await import('@/lib/url');
  const { webOrderReceiptEmail } = await import('@/lib/email/templates');
  const { sendEmail } = await import('@/lib/email/client');
  const mail = webOrderReceiptEmail({
    businessName: params.businessName,
    amount: params.amount,
    referenceCode: params.referenceCode,
    orderUrl: `${canonicalPublicOrigin()}/order/${params.orderId}`,
  });
  const result = await sendEmail({ to: params.to, ...mail, idempotencyKey: `web-order-receipt-${params.paymentId}` });
  if (!(result as { success?: boolean })?.success) throw new Error('web order receipt email not accepted');
}
