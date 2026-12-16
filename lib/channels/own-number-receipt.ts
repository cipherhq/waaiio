/**
 * Own number left by its shop (r5 §6.1, slice S6a). Server only.
 *
 * For 30 days a left number may still send the receipt of a payment that started on it. The database decides
 * (svc_own_number_pass, M593): 'open' it may, 'closed' it never will again (window over, key erased, row gone),
 * 'none' the channel was never left by this shop, so today's behaviour applies unchanged.
 *
 * When a receipt cannot be sent on the left number, the shop owner and Waaiio are told once per payment
 * (Card B words, Owner 2026-12-08), then the payment's confirmation ends as not_deliverable.
 */
import { createHmac } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { logAdminAudit } from '@/lib/admin-audit';
import { PLACEHOLDER_EMAIL_DOMAIN } from '@/lib/auth/signin-pause-notice';
import { ownNumberTake } from '@/lib/channels/own-number-connect';
import { noticeEmailAccepted } from '@/lib/channels/own-number-notice';
import { WAAIIO_ALERT_EMAIL } from '@/lib/channels/own-number-waaiio-side';
import { esc } from '@/lib/email/templates';
import { logger } from '@/lib/logger';
import { reportFailure } from '@/lib/observability/report-failure';
import { wrap } from '@/lib/email/layout';

export type LeftNumberWindow = 'none' | 'open' | 'closed';

/** The database's answer; an unreadable answer is 'none', so nothing ends that might still be sent. */
export async function leftNumberWindow(db: SupabaseClient, channelId: string | undefined, businessId: string | null | undefined): Promise<LeftNumberWindow> {
  if (!channelId || !businessId) return 'none';
  const { data, error } = await db.rpc('svc_own_number_pass', { p_channel_id: channelId, p_business_id: businessId });
  if (error || (data !== 'none' && data !== 'open' && data !== 'closed')) {
    logger.error('[OWN_NUMBER_RECEIPT] Receipt window could not be read', { channelId, businessId });
    return 'none';
  }
  return data;
}

// Meta's rate-limit replies (HTTP 429, or a 4xx carrying one of these codes): "try later", not a refusal.
// 4 app calls, 80007 account, 130429 throughput, 131048 spam rate, 131056 pair rate.
const RATE_LIMIT_CODES = new Set([4, 80007, 130429, 131048, 131056]);

/** True when Meta refused this send for good: a 4xx reply that is not a rate limit. */
export function metaRefusedForGood(err: unknown): boolean {
  const e = err as { name?: string; httpStatus?: number; metaErrorCode?: number } | null;
  if (!e || e.name !== 'MetaApiError' || typeof e.httpStatus !== 'number') return false;
  if (e.httpStatus < 400 || e.httpStatus >= 500 || e.httpStatus === 429) return false;
  return !(e.metaErrorCode !== undefined && RATE_LIMIT_CODES.has(e.metaErrorCode));
}

/** Prefix of a delivery's failure_reason when Meta refused the receipt on a left number for good. */
export const LEFT_NUMBER_REFUSED = 'left_number_refused: ';
/**
 * Prefix of a delivery's failure_reason when the receipt on a left number was not sent but may go later: a Meta
 * rate limit, or the pass check blocked it before any Meta call (S6a follow-up 1).
 */
export const LEFT_NUMBER_RETRY = 'left_number_retry: ';
/** Customer WhatsApp receipt attempts per payment (claim_confirmation_delivery, M342). */
const RECEIPT_ATTEMPTS = 3;

/**
 * What the receipt attempts on a left number say, when none was sent or is unclear:
 *  'refused'   every attempt was refused by Meta for good;
 *  'retry'     one was only rate-limited or blocked before sending, and attempts remain;
 *  'exhausted' the same, but no attempt remains;
 *  'other'     anything else (one sent or unclear, no attempt, a read error): finalized as today.
 */
export async function leftReceiptState(db: SupabaseClient, paymentId: string): Promise<'refused' | 'retry' | 'exhausted' | 'other'> {
  const { data, error } = await db.from('payment_confirmation_deliveries').select('delivery_status, failure_reason, attempt_number').eq('payment_id', paymentId);
  if (error || !data?.length || data.some(row => row.delivery_status !== 'failed')) return 'other';
  const reasons = data.map(row => String(row.failure_reason ?? ''));
  if (reasons.every(r => r.startsWith(LEFT_NUMBER_REFUSED))) return 'refused';
  if (!reasons.some(r => r.startsWith(LEFT_NUMBER_RETRY))) return 'other';
  return Math.max(...data.map(row => Number(row.attempt_number) || 0)) >= RECEIPT_ATTEMPTS ? 'exhausted' : 'retry';
}

const SENT = 'own_number_receipt_alert_sent';
/** Tries per payment before Waaiio gives up telling and the payment ends anyway (logged). */
const TRIES = 3;

export interface ReceiptNotSent {
  paymentId: string;
  businessId: string;
  /** The customer's name, else their phone number. */
  customer: string;
  /** Formatted with the shop's currency. */
  amount: string;
  reference: string;
}

/** Card B words, approved by the Owner 2026-12-08. */
export function receiptNotSentText(r: Pick<ReceiptNotSent, 'customer' | 'amount' | 'reference'>): string {
  return `We couldn't send ${r.customer}'s receipt for ${r.amount} (${r.reference}) on WhatsApp because your old number was left. Please contact them.`;
}

/**
 * Tells the shop owner (stored notice address and account email) and Waaiio, each once per payment.
 * 'told' when all have it on record; 'retry' when one failed and tries remain; 'gave_up' when the tries
 * are used up (reported, the payment may end). Never throws.
 */
export async function tellReceiptNotSent(db: SupabaseClient, r: ReceiptNotSent): Promise<'told' | 'retry' | 'gave_up'> {
  try {
    const sent = await db.from('admin_audit_logs').select('details').eq('action', SENT).eq('entity_id', r.paymentId);
    if (sent.error) throw sent.error;
    const done = new Set((sent.data ?? []).map(row => (row.details as { notice?: string } | null)?.notice));

    const shop = await db.from('businesses').select('name, owner_id').eq('id', r.businessId).maybeSingle();
    if (shop.error || !shop.data) throw shop.error ?? new Error('shop not found');
    const [notice, account] = await Promise.all([
      db.from('own_number_notice_addresses').select('email').eq('owner_id', shop.data.owner_id).maybeSingle(),
      db.auth.admin.getUserById(shop.data.owner_id),
    ]);
    const to = new Map<string, string>();
    for (const email of [notice.data?.email, account.data?.user?.email]) {
      const address = String(email ?? '').trim();
      if (address && !address.toLowerCase().endsWith(PLACEHOLDER_EMAIL_DOMAIN)) to.set(address.toLowerCase(), address);
    }
    const owners = [...to].map(([key, address]) => ({
      notice: `owner:${createHmac('sha256', r.paymentId).update(key).digest('hex').slice(0, 16)}`, address }));
    const pending = [...owners, { notice: 'waaiio', address: WAAIIO_ALERT_EMAIL }].filter(n => !done.has(n.notice));
    if (!pending.length && owners.length) return 'told';

    if (!await ownNumberTake(db, `receipt_alert:${r.paymentId}`, TRIES, '31 days')) {
      reportFailure(new Error('receipt-not-sent alert gave up'), { area: 'payment_success', op: 'own_number_receipt_alert', businessId: r.businessId });
      return 'gave_up';
    }
    const text = esc(receiptNotSentText(r));
    const results = await Promise.all(pending.map(async n => {
      const mail = n.notice === 'waaiio'
        ? { subject: 'A receipt could not be sent on a left WhatsApp number',
            // Waaiio's own inbox: the shared layout with no "why you got this" line.
            html: wrap(`<p>${esc(shop.data!.name)}: ${text}</p><p>Shop ${r.businessId}, payment ${r.paymentId}.</p>`, { whyLine: 'none' }) }
        : { subject: 'A customer did not get their receipt on WhatsApp', html: `<p>${text}</p>` };
      // No address in the audit.
      return await noticeEmailAccepted(n.address, mail.subject, mail.html)
        && !(await logAdminAudit({ actorId: null, action: SENT, entityType: 'payment', entityId: r.paymentId, details: { notice: n.notice } })).error;
    }));
    if (notice.error || account.error || !owners.length) throw new Error('shop owner has no address on record');
    return results.includes(false) ? 'retry' : 'told';
  } catch (err) {
    reportFailure(err, { area: 'payment_success', op: 'own_number_receipt_alert', businessId: r.businessId });
    return 'retry';
  }
}
