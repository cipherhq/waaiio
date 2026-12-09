/**
 * Fair-use reply warnings (R-L1, R-D1–R-D3): the 80%, 100% and credit-empty words, the dashboard card and
 * banner text, and the one email per level per month.
 *
 * - The numbers come from private.business_reply_status (M602), read through svc_business_reply_status.
 * - The once-per-level rule is the database's: svc_claim_reply_usage_warning stamps warned_*_at under the
 *   usage row lock, so two sends at once give one email. A failed email gives the stamp back
 *   (svc_release_reply_usage_warning) so a later reply tries again.
 * - Words are the Owner-accepted R-D3 drafts (r4.2 §7). Nothing here changes billing or what can be sent.
 */
import { createServiceClient } from '@/lib/supabase/service';
import { sendEmail } from '@/lib/email/client';
import { wrap, h, p, btn, esc } from '@/lib/email/templates';
import { within } from '@/lib/channels/own-number-notice';
import { formatAlertPrice } from '@/lib/merchant-notifications/types';
import { TIER_LABELS } from '@/lib/capabilities/types';
import { logger } from '@/lib/logger';
import { REPLY_TOP_UP_LABEL, REPLY_UPGRADE_LABEL, REPLY_TOP_UP_PATH, REPLY_UPGRADE_PATH } from './reply-links';

export type ReplyWarningLevel = '80' | '100' | 'no_credit';

export interface ReplyStatus {
  active: boolean;
  pays_meta_itself: boolean;
  period_start?: string;
  resets_at?: string;
  plan?: string;
  trial?: boolean;
  used?: number;
  included?: number;
  topup?: number;
  exempt_count?: number;
  over_limit_count?: number;
  grace_count?: number;
  grace_cap?: number;
  grace_left?: number;
  currency?: string | null;
  price_minor?: number;
  price_source?: 'none' | 'country' | 'override';
  credit_minor?: number;
  soft?: boolean;
  soft_until?: string | null;
  level?: 'ok' | ReplyWarningLevel;
  warned_80_at?: string | null;
  warned_100_at?: string | null;
  warned_no_credit_at?: string | null;
}

export const REPLY_CARD_TITLE = 'WhatsApp replies this month';
/** For a Free shop in its trial (Owner 2026-12-08: "during your trial"); also the warning email subject. */
export const REPLY_CARD_TITLE_TRIAL = 'WhatsApp replies during your trial';

/**
 * A trial's free replies are for the whole trial, so its words say "during your trial" where the others say
 * "this month" (Owner 2026-12-08). The grace in the credit-empty words stays per month (it is a monthly cap),
 * and the soft-month "This month they're free" is about the soft month, not the allowance.
 */
const period = (st: Pick<ReplyStatus, 'trial'>) => (st.trial ? 'during your trial' : 'this month');

/** The card title and warning email subject for this shop. */
export function replyCardTitle(st: Pick<ReplyStatus, 'trial'>): string {
  return st.trial ? REPLY_CARD_TITLE_TRIAL : REPLY_CARD_TITLE;
}
export const REPLY_CARD_INFO =
  'Receipts, bills, refunds, delivery updates and security codes are never counted. Messages while a customer is paying are free, up to 30 a day per customer.';
export { REPLY_TOP_UP_LABEL, REPLY_UPGRADE_LABEL, REPLY_TOP_UP_PATH, REPLY_UPGRADE_PATH };

const EMAIL_LIMIT_MS = 8_000;

/** "1 January 2027", in UTC: the month and its reset are UTC (R-C, Month). */
export function replyDate(iso: string): string {
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(iso));
}

const count = (n: number) => new Intl.NumberFormat('en').format(n);
/** "1 reply" / "2 replies" (Owner 2026-12-09: singular for 1, every other count plural). */
const replies = (n: number) => `${count(n)} ${n === 1 ? 'reply' : 'replies'}`;

/** The card line: "{used} of {included} free replies used on your {Plan} plan. Resets on {date}." */
export function replyCardLine(st: ReplyStatus): string | null {
  if (!st.active || st.used == null || st.included == null || !st.resets_at) return null;
  const plan = TIER_LABELS[(st.plan ?? 'free') as keyof typeof TIER_LABELS] ?? 'Free';
  // A trial's free replies are for the whole trial and do not reset each month (Owner 2026-12-08).
  const free = `${count(st.used)} of ${count(st.included)} free ${st.included === 1 ? 'reply' : 'replies'} used`;
  if (st.trial) return `${free} during your trial.`;
  return `${free} on your ${plan} plan. Resets on ${replyDate(st.resets_at)}.`;
}

/**
 * The card's other rows (R-D1, R-P7): the extra-reply price that applies to the shop (never whether it is an
 * override, never a reason), the credit balance, and the replies never counted this month (exempt_count).
 * The price row is left out when there is no price to quote. Words approved by the Owner (2026-12-08).
 */
export function replyCardRows(st: ReplyStatus): string[] {
  if (!st.active) return [];
  const rows: string[] = [];
  if (warnable(st)) {
    const price = formatAlertPrice(st.price_minor!, st.currency!);
    rows.push(st.soft && st.soft_until
      ? `Each extra reply: free this month, then ${price} from ${replyDate(st.soft_until)}.`
      : `Each extra reply: ${price} from your messaging credit.`);
  }
  if (st.currency) rows.push(`Messaging credit: ${formatAlertPrice(st.credit_minor ?? 0, st.currency)}`);
  rows.push(`Never counted ${period(st)}: ${replies(st.exempt_count ?? 0)}`);
  return rows;
}

/**
 * Whether the warnings apply: counting is on and an extra reply would cost something now or after the soft month.
 * With no price at all (missing currency or a 0 price outside the soft month), extra replies are not charged,
 * so there is nothing to warn about and the words, which quote a price, would be wrong.
 */
function warnable(st: ReplyStatus): boolean {
  return st.active && !!st.currency && (st.price_minor ?? 0) > 0;
}

/** The approved banner and email words for a level (R-D3), or null when no warning applies. */
export function replyWarningText(level: ReplyWarningLevel, st: ReplyStatus): string | null {
  if (!warnable(st) || st.included == null) return null;
  const price = formatAlertPrice(st.price_minor!, st.currency!);
  const included = count(st.included);
  const start = st.soft && st.soft_until ? replyDate(st.soft_until) : null;
  if (level === '80') {
    return start
      ? `You've used 80% of your free WhatsApp replies ${period(st)}. From ${start}, extra replies will cost ${price} each. This month they're free.`
      : `You've used 80% of your free WhatsApp replies ${period(st)}. After ${included}, each extra reply costs ${price} from your messaging credit.`;
  }
  if (level === '100') {
    return start
      ? `You've used all ${included} free WhatsApp replies. This month extra replies are still free. From ${start} they will cost ${price} each from your messaging credit.`
      : `You've used all ${included} free WhatsApp replies ${period(st)}. Extra replies now cost ${price} each from your messaging credit. Top up so your bot keeps replying, or upgrade your plan for more free replies.`;
  }
  // The database never reports no_credit in the soft month (nothing is charged then).
  if (start) return null;
  return `Your messaging credit has run out. Your bot will still send receipts and help customers who are paying. It will finish orders already in progress for a short while (up to ${count(st.grace_left ?? 0)} more ${(st.grace_left ?? 0) === 1 ? 'reply' : 'replies'} this month), but can't start new conversations until you top up.`;
}

/** The banner for the shop's level now (billing card and dashboard home), or null. */
export function replyBanner(st: ReplyStatus): { level: ReplyWarningLevel; text: string } | null {
  const level = st.level;
  if (!level || level === 'ok') return null;
  const text = replyWarningText(level, st);
  return text ? { level, text } : null;
}

/** Reads the shop's reply status (service role). Null for an unknown shop or a read error. */
export async function readReplyStatus(businessId: string): Promise<ReplyStatus | null> {
  const { data, error } = await createServiceClient().rpc('svc_business_reply_status', { p_business_id: businessId });
  if (error) {
    logger.warn('[REPLY-WARN] Status read failed:', error.message);
    return null;
  }
  return (data as ReplyStatus | null) ?? null;
}

export function replyWarningEmailHtml(text: string, title: string = REPLY_CARD_TITLE): string {
  const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com';
  return wrap(
    h(esc(title)) + p(esc(text))
    + btn(REPLY_TOP_UP_LABEL, `${appUrl}${REPLY_TOP_UP_PATH}`)
    + btn(REPLY_UPGRADE_LABEL, `${appUrl}${REPLY_UPGRADE_PATH}`),
  );
}

type Claim = { claimed?: boolean; level?: ReplyWarningLevel; claimed_at?: string; period_start?: string; status?: ReplyStatus };
export type ReplyWarningOutcome = 'not_due' | 'sent' | 'no_owner_email' | 'released' | 'release_failed';

/**
 * One email per level per month (per trial for a shop in its trial). Called after a send whose check said a warning may be due (warn_due).
 * Never throws: the caller does not wait for it and a send is never held up by it.
 */
export async function maybeSendReplyWarning(businessId: string): Promise<ReplyWarningOutcome> {
  try {
    const service = createServiceClient();
    const { data, error } = await service.rpc('svc_claim_reply_usage_warning', { p_business_id: businessId });
    if (error) {
      logger.warn('[REPLY-WARN] Claim failed:', error.message);
      return 'not_due';
    }
    const claim = (data ?? {}) as Claim;
    if (!claim.claimed || !claim.level || !claim.status || !claim.claimed_at || !claim.period_start) return 'not_due';

    const text = replyWarningText(claim.level, claim.status);
    // No price to quote: keep the stamp (nothing to tell the owner later either) and send nothing.
    if (!text) return 'not_due';

    const { data: biz, error: bizErr } = await service.from('businesses')
      .select('name, profiles:owner_id (email)').eq('id', businessId).maybeSingle();
    const to = (biz as { profiles?: { email?: string | null } | null } | null)?.profiles?.email;
    // No address: the dashboard banner still shows; retrying on every reply would only repeat this read.
    // A failed read is not "no address": it is handled like a failed email, so the stamp is given back.
    if (!bizErr && !to) return 'no_owner_email';
    if (bizErr) logger.warn('[REPLY-WARN] Owner email read failed:', bizErr.message);

    let accepted = false;
    if (to) try {
      const sent = await within(EMAIL_LIMIT_MS, sendEmail({
        to, subject: replyCardTitle(claim.status), html: replyWarningEmailHtml(text, replyCardTitle(claim.status)), noRetry: true,
        idempotencyKey: `reply-warning:${businessId}:${claim.period_start}:${claim.level}`,
      })) as { success?: boolean; id?: string; alreadySent?: boolean };
      accepted = sent.success === true && (!!sent.id || sent.alreadySent === true);
    } catch {
      accepted = false;
    }
    if (accepted) return 'sent';

    // Give the stamp back so a later reply tries again.
    const { error: relErr } = await service.rpc('svc_release_reply_usage_warning', {
      p_business_id: businessId, p_period_start: claim.period_start, p_claimed_at: claim.claimed_at,
    });
    if (relErr) {
      logger.warn('[REPLY-WARN] Release after a failed email failed:', relErr.message);
      return 'release_failed';
    }
    return 'released';
  } catch (err) {
    logger.warn('[REPLY-WARN] Warning failed (non-critical):', (err as Error).message);
    return 'not_due';
  }
}
