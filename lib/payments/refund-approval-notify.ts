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
 *
 * Also the stuck-request alert (Owner D3, 2026-12-07): a customer's refund request
 * held "Refund in progress" for more than 15 minutes is emailed to the admin inbox
 * from the hourly refund job.
 */
import * as Sentry from '@sentry/nextjs';
import type { SupabaseClient } from '@supabase/supabase-js';
import { sendEmail } from '@/lib/email/client';
import { wrap, p, esc } from '@/lib/email/templates';
import { COUNTRIES, formatCurrencyCode } from '@/lib/constants';
import { logger } from '@/lib/logger';
import { payoutFigures, figuresRefused } from '@/lib/payouts/one-sum';
import { currencyKey } from '@/lib/admin/platform-money';

export const ADMIN_ALERT_ADDRESS = 'hello@waaiio.com';
/** Provider refunds and disputes picked up on sales Waaiio holds (chargeback pickup B5; Owner Q1, 2026-12-28). */
export const DISPUTE_ALERT_ADDRESS = 'dispute@waaiio.com';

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
    const result = await sendEmail({ to: ADMIN_ALERT_ADDRESS, subject: email.subject, html: wrap(p(esc(email.text)), { whyLine: 'none' }), noRetry: true,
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

/** A customer's refund request, as the reject route read it. */
export type RejectedRefundRequest = {
  id: string; business_id: string; payment_id: string; amount: number; customer_name?: string | null;
};

/**
 * The shop email after an admin rejects a customer's refund request (Owner
 * 2026-12-07; Q1 A, Q2 A, Q5 A): one sentence, subject and body, with the
 * customer's name (never the phone), the amount in the payment's own currency and
 * the admin's reason. Always sent, even when the shop switched email
 * notifications off; once, never retried. Returns the formatted amount for the
 * customer notice, or null when the payment cannot be read for this shop (then
 * nothing is sent to anyone). Never throws.
 */
export async function sendRefundRequestRejectedEmail(
  service: SupabaseClient, request: RejectedRefundRequest, reason: string,
): Promise<{ amountText: string | null }> {
  const report = (err: unknown) => {
    Sentry.captureException(err, { tags: { op: 'refund_request.reject_email' }, extra: { refund_request_id: request.id } });
    logger.error('[REFUND REQUEST] Reject email not sent', { refund_request_id: request.id, error: (err as Error).message });
  };
  let amountText: string | null = null;
  try {
    // Scoped to the request's own shop: another shop's payment is never used.
    const { data: payment, error } = await service.from('payments').select('currency')
      .eq('id', request.payment_id).eq('business_id', request.business_id).maybeSingle();
    if (error || !payment?.currency) throw new Error(`payment_unreadable: ${error?.message ?? 'not found'}`);
    const currency = String(payment.currency);
    amountText = formatCurrencyCode(Number(request.amount), currency,
      Object.values(COUNTRIES).find(c => c.currencyCode === currency)?.currencyLocale);
  } catch (err) {
    report(err);
    return { amountText: null };
  }
  try {
    const { data: shop } = await service.from('businesses').select('owner_id').eq('id', request.business_id).maybeSingle();
    if (!shop?.owner_id) throw new Error('shop_owner_missing');
    const { data: owner } = await service.from('profiles').select('email').eq('id', shop.owner_id).maybeSingle();
    if (!owner?.email) throw new Error('shop_owner_email_missing');
    const who = request.customer_name?.trim() || 'a customer';
    // Approved words (Owner Q1 = A): the sentence is the whole email, and its subject.
    const text = `A refund request from ${who} for ${amountText} was rejected: ${reason}.`;
    const result = await sendEmail({
      to: owner.email, subject: text.replace(/[\r\n]+/g, ' ').slice(0, 200), html: wrap(p(esc(text))),
      noRetry: true, idempotencyKey: `refund-request-rejected/${request.id}`,
    });
    if (!result.success) throw new Error('reject_email_not_sent');
  } catch (err) {
    report(err);
  }
  return { amountText };
}

/** A request held "Refund in progress" longer than this is reported to admins (Owner D3, 2026-12-07). */
export const STUCK_REQUEST_AFTER_MS = 15 * 60 * 1000;

type StuckRequest = { id: string; business_id: string; payment_id: string; amount: number; claim_token: string | null; reviewed_at: string };

/** The stuck-request email (approved words, Owner Q3 2026-12-07); the same on every run, so its key de-duplicates. */
export function stuckRequestAlert(shopName: string, amount: number, currency: unknown): { subject: string; text: string } {
  const code = currencyKey(currency);
  const amountText = code
    ? formatCurrencyCode(Number(amount), code)
    : `${Number(amount).toLocaleString('en-US', { maximumFractionDigits: 2 })} (currency not recorded)`;
  return {
    subject: `Refund stuck in progress: ${shopName}`,
    text: `A refund request from ${shopName} for ${amountText} has shown "Refund in progress" for more than 15 minutes. Check the payment in Admin, Payments and finish it by hand.`,
  };
}

/**
 * Customer refund requests held "Refund in progress" ('processing') for more than
 * 15 minutes: one email each to the admin inbox (Owner D3; Q1 A, Q2 A). Read only:
 * no request, refund or payout is changed; they are fixed by hand. The email key is
 * the request and its approval's claim, so the hourly job sends it once a day at
 * most (Resend keeps a key 24 hours) while the same approval stays stuck, and a new
 * approval is a new alert. No customer data, link or token. Never throws: a read or
 * send error is reported and the next run tries again.
 */
export async function sendStuckRefundRequestAlerts(
  service: SupabaseClient,
  opts: { limit?: number; deadline?: number; now?: number } = {},
): Promise<{ alerted: number; failed: number }> {
  const tally = { alerted: 0, failed: 0 };
  const inTime = () => opts.deadline === undefined || Date.now() < opts.deadline;
  try {
    const before = new Date((opts.now ?? Date.now()) - STUCK_REQUEST_AFTER_MS).toISOString();
    const { data, error } = await service.from('refund_requests')
      .select('id, business_id, payment_id, amount, claim_token, reviewed_at')
      .eq('status', 'processing').lt('reviewed_at', before)
      .order('reviewed_at', { ascending: true }).order('id', { ascending: true }).limit(opts.limit ?? 25);
    if (error) throw new Error(`stuck_requests_read_failed: ${error.message}`);
    const rows = (data ?? []) as StuckRequest[];
    if (rows.length === 0) return tally;
    const [shops, payments] = await Promise.all([
      service.from('businesses').select('id, name').in('id', [...new Set(rows.map((r) => r.business_id))]),
      service.from('payments').select('id, currency').in('id', [...new Set(rows.map((r) => r.payment_id))]),
    ]);
    if (shops.error) throw new Error(`stuck_requests_shops_read_failed: ${shops.error.message}`);
    if (payments.error) throw new Error(`stuck_requests_payments_read_failed: ${payments.error.message}`);
    const shopName = new Map(((shops.data ?? []) as { id: string; name: string | null }[]).map((b) => [b.id, b.name]));
    const currency = new Map(((payments.data ?? []) as { id: string; currency: string | null }[]).map((p) => [p.id, p.currency]));
    for (const r of rows) {
      if (!inTime()) break;
      try {
        const name = shopName.get(r.business_id);
        if (!name) throw new Error('stuck_request_shop_missing');
        const email = stuckRequestAlert(name, r.amount, currency.get(r.payment_id));
        const result = await sendEmail({
          to: ADMIN_ALERT_ADDRESS, subject: email.subject, html: wrap(p(esc(email.text)), { whyLine: 'none' }), noRetry: true,
          idempotencyKey: `refund-request-stuck/${r.id}/${r.claim_token ?? 'none'}`,
        });
        if (!result.success) throw new Error('stuck_request_email_not_sent');
        tally.alerted += 1;
      } catch (err) {
        tally.failed += 1;
        Sentry.captureException(err, { tags: { op: 'refund_request.stuck_alert' }, extra: { refund_request_id: r.id } });
      }
    }
  } catch (err) {
    tally.failed += 1;
    Sentry.captureException(err, { tags: { op: 'refund_request.stuck_alert' } });
    logger.error('[REFUND REQUEST] Stuck alerts not sent', { error: (err as Error).message });
  }
  return tally;
}
