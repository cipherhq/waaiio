/**
 * Late payment part 3 (L3): the shop alert and email (F20) and the admin email
 * (LU1), sent once per case through the M616 claim/stamp marks (S11).
 *
 * For a late or payment-review case this sends, at most once:
 *  - a critical dashboard alert to the shop and the LW10 / LW10r email to the shop owner;
 *  - the LU1 admin email to the Q8a address (hello@waaiio.com).
 *
 * An internal-review case (P2) is admin-list-only (r6.1 §4): no shop text and no
 * admin email. It is surfaced only by the admin "Late payments" list (F21), so this
 * sends nothing for it.
 *
 * R9: the admin email carries the shop name, order reference and amount only — no
 * customer data, no link, no token. R10: these are not payout emails, so they are
 * sent even while payouts are off. Each send is gated by a claim (svc_late_payment_
 * claim_notice): claimed → send → stamp (svc_late_payment_stamp_notice). A failed
 * send leaves the claim unstamped, and the reconciliation job reclaims and resends
 * it an hour later. The dashboard alert fires on the first claim only (`retry`
 * false), so a resend never duplicates it. Never throws: a case never fails because
 * of a notice.
 */
import * as Sentry from '@sentry/nextjs';
import type { SupabaseClient } from '@supabase/supabase-js';
import { sendEmail } from '@/lib/email/client';
import { wrap, p, esc } from '@/lib/email/templates';
import { COUNTRIES, formatCurrencyCode } from '@/lib/constants';
import { logger } from '@/lib/logger';
import { createAlert } from '@/lib/alerts/create-alert';
import { ADMIN_ALERT_ADDRESS } from './refund-approval-notify';
import { shopNoticeWords, adminEmailWords, type LateKind, type LateReason, type LateCustody } from './late-payment-words';

type LateNoticeRow = {
  id: string;
  business_id: string;
  order_id: string | null;
  kind: LateKind;
  reason: LateReason;
  custody: LateCustody;
  amount: number | string;
  currency: string;
};

/** Only a late or payment-review case is notified; internal review is admin-list-only (r6.1 §4). */
const NOTIFY_KINDS: ReadonlySet<LateKind> = new Set<LateKind>(['late', 'payment_review']);

type ClaimResult = { status?: string; which?: string; retry?: boolean } | null;

function formatAmount(amount: number | string, currency: string): string {
  const locale = Object.values(COUNTRIES).find((c) => c.currencyCode === currency)?.currencyLocale;
  return formatCurrencyCode(Number(amount), currency, locale);
}

/**
 * Send the outstanding notices for one late_payments case. Reads the record (service
 * role may read), resolves the shop and order reference, and sends whatever is still
 * unsent. Returns a per-notice outcome for logging and tests. Never throws.
 */
type NoticeOutcome = 'sent' | 'skipped' | 'failed' | 'n/a';
export async function sendLatePaymentNotices(
  service: SupabaseClient,
  recordId: string,
): Promise<{ shop: NoticeOutcome; admin: NoticeOutcome }> {
  const result: { shop: NoticeOutcome; admin: NoticeOutcome } = { shop: 'n/a', admin: 'n/a' };
  const report = (op: string, err: unknown) => {
    Sentry.captureException(err, { tags: { op: `late_payment.notice.${op}` }, extra: { record_id: recordId } });
    logger.error(`[LATE PAYMENT] Notice (${op}) not sent`, { record_id: recordId, error: (err as Error).message });
  };

  let row: LateNoticeRow;
  let shopName: string;
  let ownerEmail: string | null = null;
  let orderRef: string;
  let amountText: string;
  try {
    const { data, error } = await service
      .from('late_payments')
      .select('id, business_id, order_id, kind, reason, custody, amount, currency')
      .eq('id', recordId)
      .maybeSingle();
    if (error) throw new Error(`late_record_unreadable: ${error.message}`);
    if (!data) throw new Error('late_record_not_found');
    row = data as LateNoticeRow;

    const [{ data: shop, error: shopErr }, order] = await Promise.all([
      service.from('businesses').select('name, owner_id').eq('id', row.business_id).maybeSingle(),
      row.order_id
        ? service.from('orders').select('reference_code').eq('id', row.order_id).eq('business_id', row.business_id).maybeSingle()
        : Promise.resolve({ data: null, error: null }),
    ]);
    if (shopErr) throw new Error(`shop_unreadable: ${shopErr.message}`);
    shopName = (shop?.name as string | undefined)?.trim() || 'the business';
    const ownerId = shop?.owner_id as string | undefined;
    if (ownerId) {
      const { data: owner } = await service.from('profiles').select('email').eq('id', ownerId).maybeSingle();
      ownerEmail = (owner?.email as string | undefined) || null;
    }
    orderRef = ((order?.data as { reference_code?: string } | null)?.reference_code) || 'unknown';
    amountText = formatAmount(row.amount, row.currency);
  } catch (err) {
    report('read', err);
    return result;
  }

  // Internal review (P2) is admin-list-only: no shop text, no admin email (r6.1 §4).
  if (!NOTIFY_KINDS.has(row.kind)) return result;

  // ── Shop notice (F20): the critical alert (once) and the LW10 / LW10r email ──
  {
    result.shop = 'failed';
    try {
      const { data: claim, error: claimErr } = await service.rpc('svc_late_payment_claim_notice', {
        p_record_id: recordId,
        p_which: 'shop',
      });
      if (claimErr) throw new Error(`shop_claim_failed: ${claimErr.message}`);
      const c = claim as ClaimResult;
      if (c?.status !== 'claimed') {
        result.shop = 'skipped';
      } else {
        const words = shopNoticeWords(row.kind as 'late' | 'payment_review', row.reason, row.custody, {
          ref: orderRef,
          amount: amountText,
        });
        // The dashboard alert fires on the first claim only; a resend never duplicates it.
        if (!c.retry) {
          try {
            await createAlert(service, {
              businessId: row.business_id,
              type: 'late_payment',
              severity: 'critical',
              title: words.title,
              message: words.body,
              metadata: { late_payment_id: recordId, kind: row.kind },
            });
          } catch (alertErr) {
            report('shop_alert', alertErr);
          }
        }
        // The email is retried until it is accepted (then the mark is stamped).
        if (!ownerEmail) throw new Error('shop_owner_email_missing');
        const sent = await sendEmail({
          to: ownerEmail,
          subject: words.title,
          html: wrap(p(esc(words.body))),
          noRetry: true,
          idempotencyKey: `late-payment-shop/${recordId}`,
        });
        if (!sent.success) throw new Error('shop_email_not_sent');
        const { error: stampErr } = await service.rpc('svc_late_payment_stamp_notice', { p_record_id: recordId, p_which: 'shop' });
        if (stampErr) report('shop_stamp', stampErr);
        result.shop = 'sent';
      }
    } catch (err) {
      report('shop', err);
      result.shop = 'failed';
    }
  }

  // ── Admin email (LU1): per case, to the Q8a address ──
  try {
    const { data: claim, error: claimErr } = await service.rpc('svc_late_payment_claim_notice', {
      p_record_id: recordId,
      p_which: 'admin',
    });
    if (claimErr) throw new Error(`admin_claim_failed: ${claimErr.message}`);
    const c = claim as ClaimResult;
    if (c?.status !== 'claimed') {
      result.admin = 'skipped';
    } else {
      const words = adminEmailWords({ shop: shopName, ref: orderRef, amount: amountText });
      const sent = await sendEmail({
        to: ADMIN_ALERT_ADDRESS,
        subject: words.subject,
        html: wrap(p(esc(words.text)), { whyLine: 'none' }),
        noRetry: true,
        idempotencyKey: `late-payment-admin/${recordId}`,
      });
      if (!sent.success) throw new Error('admin_email_not_sent');
      const { error: stampErr } = await service.rpc('svc_late_payment_stamp_notice', { p_record_id: recordId, p_which: 'admin' });
      if (stampErr) report('admin_stamp', stampErr);
      result.admin = 'sent';
    }
  } catch (err) {
    report('admin', err);
    result.admin = 'failed';
  }

  return result;
}
