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

/**
 * N24's subject and text from the database figures now, or null when they cannot
 * be written yet (figures refused or no shop name: N24 has no words for those).
 * Used by the send below and by the mark's one retry (the hourly job).
 */
export async function buildRefundWaitingAlert(service: SupabaseClient, refundId: string): Promise<{ subject: string; text: string } | null> {
  const { refund, currency, shop } = await refundContext(service, refundId);
  const shopName = shop?.name;
  const owing = await shopOwing(service, refund.business_id, currency);
  if (owing === null || !shopName) return null;
  const amount = formatCurrencyCode(Number(refund.amount), currency);
  const owingText = formatCurrencyCode(owing, currency);
  // N24 (approved words, B34/B31).
  return {
    subject: `Refund waiting for approval: ${shopName}`,
    text: `${shopName} asked to refund ${amount}. It would leave the shop owing ${owingText}. Approve or decline it in Admin, Payments.`,
  };
}

/**
 * N24, once per waiting refund. Never throws: a refund never fails because of an
 * email. When its figures are refused (or the shop has no name) the mark stays
 * claimed with nothing saved; its one retry, an hour later, builds N24 again from
 * the figures then, and is used up either way. The refund is in Admin's queue
 * regardless.
 */
export async function sendRefundWaitingAlert(service: SupabaseClient, refundId: string): Promise<'sent' | 'skipped' | 'failed'> {
  try {
    const { refund, currency } = await refundContext(service, refundId);
    // The mark is keyed per refund; the database checks the refund belongs to that shop and currency.
    const { data: mark, error: markErr } = await service.rpc('svc_claim_email_mark', {
      p_kind: 'N24', p_refund_id: refundId, p_business_id: refund.business_id, p_currency: currency,
    });
    if (markErr) throw new Error(`email_mark_claim_failed: ${markErr.message}`);
    const claimed = mark as { status?: string; mark_id?: string } | null;
    if (claimed?.status !== 'claimed' || !claimed.mark_id) return 'skipped';

    const email = await buildRefundWaitingAlert(service, refundId);
    if (!email) throw new Error('n24_figures_unavailable');
    // Saved on the mark (never the address) so the one retry resends this email (refund fix PR 7a, R6).
    const { error: saveErr } = await service.rpc('svc_set_email_mark_payload', { p_mark_id: claimed.mark_id, p_subject: email.subject, p_text: email.text });
    if (saveErr) Sentry.captureException(new Error(`email_payload_save_failed: ${saveErr.message}`), { tags: { op: 'email_mark.payload' }, extra: { mark_id: claimed.mark_id } });
    const result = await sendEmail({ to: ADMIN_ALERT_ADDRESS, subject: email.subject, html: wrap(p(esc(email.text))), noRetry: true,
      idempotencyKey: `payout-email-mark/${claimed.mark_id}/1` });
    if (!result.success) return 'failed'; // the mark stays claimed and is resent once after an hour (F63, the hourly job)
    const { error: stampErr } = await service.rpc('svc_stamp_email_mark', { p_mark_id: claimed.mark_id });
    if (stampErr) Sentry.captureException(new Error(`email_mark_stamp_failed: ${stampErr.message}`), { tags: { op: 'email_mark.stamp' }, extra: { mark_id: claimed.mark_id } });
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
