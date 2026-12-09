/**
 * O3 / R-P2a: the email a shop gets when the extra-reply price it pays changes (an override set, removed or
 * ended, or a country price change). Words approved by the Owner on 2026-12-08 (draft A, word for word). The
 * reason for a change is never included.
 *
 * The database decides whether an email is due (private.claim_reply_price_change, M602): it stores the price
 * told, so each real change gives one email whatever triggered the check. A failed email puts the old value back,
 * and the daily job (/api/cron/reply-price-notices) sends it again. Never throws; never blocks a price change.
 */
import { createServiceClient } from '@/lib/supabase/service';
import { sendEmail } from '@/lib/email/client';
import { wrap, p, btn, esc } from '@/lib/email/templates';
import { within } from '@/lib/channels/own-number-notice';
import { formatAlertPrice } from '@/lib/merchant-notifications/types';
import { replyDate } from '@/lib/messaging/reply-warnings';
import { logger } from '@/lib/logger';

export const REPLY_PRICE_SUBJECT = 'Your extra WhatsApp reply price is changing';
export const REPLY_PRICE_BUTTON = 'View billing';

export interface ReplyPriceChange {
  due: boolean;
  seeded?: boolean;
  currency?: string;
  price_minor?: number;
  starts_at?: string;
  ends_at?: string | null;
  next_price_minor?: number | null;
  previous_minor?: number | null;
  /** The change's identity from the database (M602: when it was first claimed), the email's idempotency key. */
  change_id?: string;
}

/** The approved body lines (O3, 2026-12-08). */
export function replyPriceLines(c: Required<Pick<ReplyPriceChange, 'currency' | 'price_minor' | 'starts_at'>> & ReplyPriceChange): string[] {
  const lines = [
    `From ${replyDate(c.starts_at)}, each extra WhatsApp reply over your plan's free replies costs ${formatAlertPrice(c.price_minor, c.currency)} from your messaging credit.`,
  ];
  if (c.ends_at && c.next_price_minor != null) {
    lines.push(`This price lasts until ${replyDate(c.ends_at)}. After that, each extra reply costs ${formatAlertPrice(c.next_price_minor, c.currency)}.`);
  }
  return lines;
}

export function replyPriceEmailHtml(lines: string[]): string {
  const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com';
  return wrap(lines.map(l => p(esc(l))).join('') + btn(REPLY_PRICE_BUTTON, `${appUrl}/dashboard/billing`));
}

export type ReplyPriceOutcome = 'not_due' | 'seeded' | 'sent' | 'no_owner_email' | 'released' | 'release_failed';

/**
 * Checks one shop and emails its owner when the price it pays changed. `seedMissing` (daily job only): a shop
 * never told a price is recorded without an email.
 */
export async function notifyReplyPriceChange(businessId: string, seedMissing = false): Promise<ReplyPriceOutcome> {
  try {
    const service = createServiceClient();
    const { data, error } = await service.rpc('svc_claim_reply_price_change', { p_business_id: businessId, p_seed_missing: seedMissing });
    if (error) {
      logger.warn('[REPLY-PRICE] Claim failed:', error.message);
      return 'not_due';
    }
    const c = (data ?? { due: false }) as ReplyPriceChange;
    if (c.seeded) return 'seeded';
    if (!c.due || !c.currency || c.price_minor == null || !c.starts_at || !c.change_id) return 'not_due';

    const { data: biz, error: bizErr } = await service.from('businesses')
      .select('profiles:owner_id (email)').eq('id', businessId).maybeSingle();
    const to = (biz as { profiles?: { email?: string | null } | null } | null)?.profiles?.email;
    // No address: nothing can be sent now or later; keep the stored price.
    // A failed read is not "no address": it is handled like a failed email, so the claim is given back.
    if (!bizErr && !to) return 'no_owner_email';
    if (bizErr) logger.warn('[REPLY-PRICE] Owner email read failed:', bizErr.message);

    let accepted = false;
    if (to) try {
      const sent = await within(8_000, sendEmail({
        to, subject: REPLY_PRICE_SUBJECT,
        html: replyPriceEmailHtml(replyPriceLines({ ...c, currency: c.currency, price_minor: c.price_minor, starts_at: c.starts_at })),
        noRetry: true,
        // One key per price change: the database gives each change its own id (when it was first claimed, per shop
        // and currency) and keeps it when the claim is given
        // back, so a late-answered send is not repeated by its retry, and a later change (even back to the same
        // price) is a new email.
        idempotencyKey: `reply-price:${businessId}:${c.currency}:${c.change_id}`,
      })) as { success?: boolean; id?: string; alreadySent?: boolean };
      accepted = sent.success === true && (!!sent.id || sent.alreadySent === true);
    } catch {
      accepted = false;
    }
    if (accepted) return 'sent';

    const { error: relErr } = await service.rpc('svc_release_reply_price_change', {
      p_business_id: businessId, p_currency: c.currency, p_price_minor: c.price_minor, p_previous_minor: c.previous_minor ?? null,
    });
    if (relErr) {
      logger.warn('[REPLY-PRICE] Release after a failed email failed:', relErr.message);
      return 'release_failed';
    }
    return 'released';
  } catch (err) {
    logger.warn('[REPLY-PRICE] Notice failed (non-critical):', (err as Error).message);
    return 'not_due';
  }
}
