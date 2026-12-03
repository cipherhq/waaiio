/**
 * Emails of the refund approval gate (refund fix PR 5; approved words N24, N14).
 *
 * N24 goes to admins (hello@waaiio.com, B31) once per waiting refund: the mark
 * (svc_claim_email_mark, F63) is claimed first, the email sent once, then the
 * mark stamped, so two requests never both send. No action link, no token and
 * no customer data. N14 "not approved" goes to the shop owner after an admin
 * declines; N14 "approved" goes once from the send (lib/payouts/refund-emails).
 *
 * The "would leave the shop owing" figure is the shop's debt from the database
 * figures (max(0, -debt_view)): the debt view already counts every waiting
 * refund by its settlement effect. The decision function works it out again
 * under the shop lock when an admin decides.
 */
import * as Sentry from '@sentry/nextjs';
import type { SupabaseClient } from '@supabase/supabase-js';
import { sendEmail } from '@/lib/email/client';
import { wrap, p, esc } from '@/lib/email/templates';
import { formatCurrencyCode } from '@/lib/constants';
import { logger } from '@/lib/logger';
import { payoutFigures, figuresRefused } from '@/lib/payouts/one-sum';

export const ADMIN_ALERT_ADDRESS = 'hello@waaiio.com';

type RefundRow = { id: string; amount: number; business_id: string; payment_id: string };

async function refundContext(service: SupabaseClient, refundId: string) {
  const { data: refund, error } = await service.from('refunds')
    .select('id, amount, business_id, payment_id').eq('id', refundId).single();
  if (error || !refund) throw new Error(`refund_read_failed: ${error?.message ?? 'not found'}`);
  const r = refund as RefundRow;
  const [{ data: payment }, { data: shop }] = await Promise.all([
    service.from('payments').select('currency').eq('id', r.payment_id).single(),
    service.from('businesses').select('name, owner_id').eq('id', r.business_id).single(),
  ]);
  const currency = (payment?.currency as string | undefined) || 'NGN';
  return { refund: r, currency, shop: shop as { name: string; owner_id: string } | null };
}

/** The shop's debt now (0 or more), from the database figures; null if they are refused. */
export async function shopOwing(service: SupabaseClient, businessId: string, currency: string): Promise<number | null> {
  const f = await payoutFigures(service, businessId, currency);
  if (figuresRefused(f)) return null;
  return Math.max(0, -Number(f.debt_view));
}

/** N24, once per waiting refund. Never throws: a refund never fails because of an email. */
export async function sendRefundWaitingAlert(service: SupabaseClient, refundId: string): Promise<'sent' | 'skipped' | 'failed'> {
  try {
    const { refund, currency, shop } = await refundContext(service, refundId);
    // The mark is keyed per refund; the database checks the refund belongs to that shop and currency.
    const { data: mark, error: markErr } = await service.rpc('svc_claim_email_mark', {
      p_kind: 'N24', p_refund_id: refundId, p_business_id: refund.business_id, p_currency: currency,
    });
    if (markErr) throw new Error(`email_mark_claim_failed: ${markErr.message}`);
    const claimed = mark as { status?: string; mark_id?: string } | null;
    if (claimed?.status !== 'claimed' || !claimed.mark_id) return 'skipped';

    const shopName = shop?.name;
    const owing = await shopOwing(service, refund.business_id, currency);
    // N24 has no words for a missing figure or shop name: it waits (the mark stays
    // claimed and is retried once after an hour); the refund is in Admin's queue either way.
    if (owing === null || !shopName) throw new Error(owing === null ? 'figures_refused' : 'shop_name_missing');
    const amount = formatCurrencyCode(Number(refund.amount), currency);
    const owingText = formatCurrencyCode(owing, currency);
    // N24 (approved words, B34/B31).
    const subject = `Refund waiting for approval: ${shopName}`;
    const text = `${shopName} asked to refund ${amount}. It would leave the shop owing ${owingText}. Approve or decline it in Admin, Payments.`;
    // Saved on the mark (never the address) so the one retry resends this email (refund fix PR 7a, R6).
    await service.rpc('svc_set_email_mark_payload', { p_mark_id: claimed.mark_id, p_subject: subject, p_text: text });
    const result = await sendEmail({ to: ADMIN_ALERT_ADDRESS, subject, html: wrap(p(esc(text))), noRetry: true });
    if (!result.success) return 'failed'; // the mark stays claimed and is resent once after an hour (F63, the hourly job)
    await service.rpc('svc_stamp_email_mark', { p_mark_id: claimed.mark_id });
    return 'sent';
  } catch (err) {
    Sentry.captureException(err, { tags: { op: 'refund.waiting_alert' }, extra: { refund_id: refundId } });
    logger.error('[REFUND] Waiting alert not sent', { refund_id: refundId, error: (err as Error).message });
    return 'failed';
  }
}

/** N14 "not approved" to the shop owner after an admin declines (the "approved" one goes from the send, refund-emails). Never throws. */
export async function sendRefundDecisionEmail(service: SupabaseClient, refundId: string, reason: string): Promise<'sent' | 'failed'> {
  try {
    const { refund, currency, shop } = await refundContext(service, refundId);
    if (!shop?.owner_id) throw new Error('shop_owner_missing');
    const { data: owner } = await service.from('profiles').select('email').eq('id', shop.owner_id).single();
    if (!owner?.email) throw new Error('shop_owner_email_missing');
    const amount = formatCurrencyCode(Number(refund.amount), currency);
    // N14 "not approved" (approved words): the sentence is the whole email, and its subject.
    const text = `Your refund of ${amount} was not approved: ${reason}. Please contact Waaiio.`;
    const result = await sendEmail({ to: owner.email, subject: text.replace(/[\r\n]+/g, ' ').slice(0, 200), html: wrap(p(esc(text))) });
    return result.success ? 'sent' : 'failed';
  } catch (err) {
    Sentry.captureException(err, { tags: { op: 'refund.decision_email' }, extra: { refund_id: refundId } });
    logger.error('[REFUND] Decision email not sent', { refund_id: refundId, error: (err as Error).message });
    return 'failed';
  }
}
