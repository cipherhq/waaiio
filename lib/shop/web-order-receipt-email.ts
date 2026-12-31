/**
 * Web shop emailed receipt (#1201 step 2, Owner Q9; wording approved 2026-12-17).
 *
 * Who gets it: only the email a customer confirmed with a code at checkout
 * (web_checkout_tokens.email_verified), and only for a payment that started on the web.
 * When: once per payment, as the `customer_order_email` terminal effect of payment
 * confirmation (lib/payments/send-confirmation.ts); a failed send throws, so the effect
 * is retried, never recorded as sent.
 */
import { managedTender, bankRpc, type ManagedTender } from './web-bank-service';
import type { SupabaseClient } from '@supabase/supabase-js';

/** The confirmed email for this web order's payment, or null when none applies. */
export async function loadWebOrderReceiptEmail(
  supabase: SupabaseClient, paymentId: string, orderId: string,
): Promise<string | null> {
  const { data: pay } = await supabase.from('payments').select('metadata').eq('id', paymentId).maybeSingle();
  const meta = (pay?.metadata || {}) as Record<string, unknown>;
  if (meta._confirmation_origin !== 'web' && meta.source !== 'web_shop') return null;
  const tender = await managedTender(supabase, orderId);
  if (tender) return loadManagedReceiptEmail(supabase, tender, paymentId);
  const { data: token } = await supabase
    .from('web_checkout_tokens').select('email, email_verified')
    .eq('order_id', orderId).maybeSingle();
  const email = typeof token?.email === 'string' ? token.email.trim() : '';
  return token?.email_verified === true && email ? email : null;
}

export async function loadManagedReceiptEmail(supabase: SupabaseClient, tender: ManagedTender, paymentId: string): Promise<string | null> {
  if (tender.winner_payment_id !== paymentId) return null;
  const contact = await bankRpc<{ verified_email: string | null } | null>(supabase, 'receipt_contact', {
    p_business: tender.business_id, p_order: tender.order_id, p_payment: paymentId,
  });
  return contact?.verified_email?.trim() || null;
}

export async function sendWebOrderReceiptEmail(params: {
  to: string; paymentId: string; orderId: string; businessName: string; amount: string; referenceCode: string;
}): Promise<void> {
  const { canonicalPublicOrigin } = await import('@/lib/url');
  const { webOrderPageHref } = await import('./shop-url');
  const { webOrderReceiptEmail } = await import('@/lib/email/templates');
  const { sendEmail } = await import('@/lib/email/client');
  const mail = webOrderReceiptEmail({
    businessName: params.businessName,
    amount: params.amount,
    referenceCode: params.referenceCode,
    orderUrl: webOrderPageHref(params.orderId, canonicalPublicOrigin()),
  });
  const result = await sendEmail({ to: params.to, ...mail, idempotencyKey: `web-order-receipt-${params.paymentId}` });
  if (!(result as { success?: boolean })?.success) throw new Error('web order receipt email not accepted');
}
