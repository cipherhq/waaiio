/**
 * Late payment part 3 (L3): the shop alert and email (F20) and the admin email
 * (LU1), sent once per case through the M616 claim/stamp marks (S11).
 * Part 4 (L4) adds the customer notice (F16, late-payment-customer-notice.ts),
 * sent once after the shop's alert, through the M622 claim/stamp marks.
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
 * it an hour later. The dashboard alert is created at most once per case, deduped
 * on the stable key `metadata.late_payment_id`, and the shop notice is stamped only
 * once the alert is confirmed present and the email accepted — so a failed alert
 * insert leaves the claim unstamped and the cron reclaims and retries it, rather
 * than consuming the claim and losing the alert. Never throws: a case never fails
 * because of a notice.
 */
import * as Sentry from '@sentry/nextjs';
import { after } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { sendEmail } from '@/lib/email/client';
import { wrap, p, esc } from '@/lib/email/templates';
import { COUNTRIES, formatCurrencyCode } from '@/lib/constants';
import { logger } from '@/lib/logger';
import { createAlert } from '@/lib/alerts/create-alert';
import { ADMIN_ALERT_ADDRESS } from './refund-approval-notify';
import { shopNoticeWords, adminEmailWords, lateDueDate, LW10O, type LateKind, type LateReason, type LateCustody } from './late-payment-words';
import { readCustomerContact, sendCustomerNotice, CUSTOMER_NOTICE_APPROVED, type CustomerContact } from './late-payment-customer-notice';

type LateNoticeRow = {
  id: string;
  payment_id: string;
  business_id: string;
  order_id: string | null;
  kind: LateKind;
  reason: LateReason;
  custody: LateCustody;
  amount: number | string;
  currency: string;
  created_at: string;
  shop_notice_sent_at: string | null;
  customer_notice_route?: 'l4' | 'dva' | 'none_stranger';
};

/** Only a late or payment-review case is notified; internal review is admin-list-only (r6.1 §4). */
const NOTIFY_KINDS: ReadonlySet<LateKind> = new Set<LateKind>(['late', 'payment_review']);

type ClaimResult = { status?: string; which?: string; retry?: boolean } | null;

export function formatAmount(amount: number | string, currency: string): string {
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
): Promise<{ shop: NoticeOutcome; admin: NoticeOutcome; customer: NoticeOutcome }> {
  const result: { shop: NoticeOutcome; admin: NoticeOutcome; customer: NoticeOutcome } = { shop: 'n/a', admin: 'n/a', customer: 'n/a' };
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
      .select('id, payment_id, business_id, order_id, kind, reason, custody, amount, currency, created_at, shop_notice_sent_at, customer_notice_route')
      .eq('id', recordId)
      .maybeSingle();
    if (error) throw new Error(`late_record_unreadable: ${error.message}`);
    if (!data) throw new Error('late_record_not_found');
    row = data as LateNoticeRow;
    if (row.customer_notice_route && row.customer_notice_route !== 'l4') {
      const { processTitanDvaNotice } = await import('./titan-dva/notice-service');
      const notice = await processTitanDvaNotice(service, row.id);
      return { shop: notice.shop, admin: notice.admin, customer: notice.customer };
    }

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

  // L4 (F16a, Q13 = A): who the customer is and whether they sent STOP, read before the
  // shop alert so a STOP adds LW10o to it. On a read error the customer notice waits for
  // the next pass (nothing claimed); the shop alert still goes.
  let contact: CustomerContact | null = null;
  try {
    contact = await readCustomerContact(service, row);
  } catch (err) {
    report('customer_read', err);
  }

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
        // LW10o (Q13 = A): the customer sent STOP, so the shop is asked to contact them.
        if (contact?.optedOut) words.body = `${words.body} ${LW10O}`;
        // The dashboard alert is created at most once per case, deduped on the
        // stable key metadata.late_payment_id. We attempt it on every claim (first
        // or reclaim) until it exists, and only stamp the shop notice once it is
        // confirmed present — so a failed insert leaves the claim unstamped and the
        // cron reclaims and retries, rather than consuming the claim and losing the
        // alert. (The email is idempotency-keyed, so a retry never double-sends it.)
        let alertConfirmed = false;
        try {
          const { data: existing, error: existErr } = await service
            .from('alerts')
            .select('id')
            .eq('business_id', row.business_id)
            .eq('type', 'late_payment')
            .contains('metadata', { late_payment_id: recordId })
            .limit(1);
          if (existErr) throw new Error(existErr.message);
          if (existing && (existing as unknown[]).length > 0) {
            alertConfirmed = true;
          } else {
            const { error: insErr } = await createAlert(service, {
              businessId: row.business_id,
              type: 'late_payment',
              severity: 'critical',
              title: words.title,
              message: words.body,
              metadata: { late_payment_id: recordId, kind: row.kind },
            });
            if (insErr) throw new Error(insErr.message);
            alertConfirmed = true;
          }
        } catch (alertErr) {
          report('shop_alert', alertErr);
        }
        // The email is retried until it is accepted (idempotency-keyed, so a cron
        // resend after an unstamped claim does not double-send).
        if (!ownerEmail) throw new Error('shop_owner_email_missing');
        const sent = await sendEmail({
          to: ownerEmail,
          subject: words.title,
          html: wrap(p(esc(words.body))),
          noRetry: true,
          idempotencyKey: `late-payment-shop/${recordId}`,
        });
        if (!sent.success) throw new Error('shop_email_not_sent');
        // Stamp only once BOTH the alert is confirmed present and the email was
        // accepted. If the alert is not confirmed, leave the claim unstamped so the
        // reconciliation cron reclaims (after the hour) and retries it.
        if (alertConfirmed) {
          const { error: stampErr } = await service.rpc('svc_late_payment_stamp_notice', { p_record_id: recordId, p_which: 'shop' });
          if (stampErr) report('shop_stamp', stampErr);
          result.shop = 'sent';
        } else {
          result.shop = 'failed';
        }
      }
    } catch (err) {
      report('shop', err);
      result.shop = 'failed';
    }
  }

  // ── Customer notice (L4, F16): once, only after the shop's alert is saved ──
  // Held until the Owner approves the translated words (CUSTOMER_NOTICE_APPROVED).
  if (CUSTOMER_NOTICE_APPROVED && contact && (result.shop === 'sent' || row.shop_notice_sent_at)) {
    try {
      result.customer = await sendCustomerNotice(service, row as LateNoticeRow & { kind: 'late' | 'payment_review' }, {
        shopName, orderRef, amountText, dueDate: lateDueDate(row.created_at),
      }, contact);
    } catch (err) {
      report('customer', err);
      result.customer = 'failed';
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

/**
 * Send a just-committed late record's notices straight away (S11, Owner 2026-12-14),
 * off the payment hot path. The payment handler neither waits for this nor is affected
 * if it fails — a thrown or slow send is caught here, and the reconciliation cron
 * remains the retry. The same M616 claim/stamp gates every send, so this immediate
 * pass and the cron can never both send. Internal-review records are admin-list-only
 * (r6.1 §4) and send nothing, so they are not dispatched.
 *
 * The send is started now but not awaited, and kept alive past the webhook response
 * with `after()` (as `executor.ts` does) so a serverless runtime does not cut it off;
 * outside a request (the reconciliation cron, tests) `after()` throws and is caught,
 * and the already-started promise runs on its own.
 */
export function sendLatePaymentNoticesNow(
  service: SupabaseClient,
  info: { kind: LateKind | string; recordId: string },
  send: typeof sendLatePaymentNotices = sendLatePaymentNotices,
): void {
  if (!NOTIFY_KINDS.has(info.kind as LateKind)) return;
  // Promise.resolve().then(...) so even a synchronous throw inside `send` is caught here.
  const dispatch = Promise.resolve()
    .then(() => send(service, info.recordId))
    .catch((err) => {
      Sentry.captureException(err, { tags: { op: 'late_payment.notice.send_now' }, extra: { record_id: info.recordId } });
      logger.error('[LATE PAYMENT] Immediate notice dispatch failed', { record_id: info.recordId, error: (err as Error).message });
    });
  try { after(dispatch); } catch { /* outside a request (cron, tests): dispatch already runs on its own */ }
}
