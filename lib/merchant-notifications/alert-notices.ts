import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { sendEmail } from '@/lib/email/client';
import { logger } from '@/lib/logger';
import { formatAlertPrice } from './types';
import { wrap } from '@/lib/email/layout';

/**
 * #1193 one-time merchant notices about paid WhatsApp alerts (dashboard alert + email to the owner).
 * Each notice has a deterministic `alerts.id` per business, kind and episode, so two refusals at the
 * same moment, retries and later sends in the same episode create exactly one notice (F18).
 *   paused_balance  W4   episode = newest messaging allowance (a top-up starts a new episode)
 *   paused_cap      W4b  episode = UTC calendar month
 *   number_now_bot  W11  episode = the number
 *   price_rise      W16  episode = the agreement + the new price
 *   existing_confirm W12 episode = once per business
 */
export type MerchantAlertNoticeKind = 'paused_balance' | 'paused_cap' | 'number_now_bot' | 'price_rise' | 'existing_confirm';
export const MERCHANT_ALERT_NOTICE_TYPE = 'whatsapp_alerts';

export function merchantAlertNoticeId(businessId: string, kind: MerchantAlertNoticeKind, episode: string): string {
  const h = createHash('sha256').update(`merchant-alert-notice:v1:${businessId}:${kind}:${episode}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${((parseInt(h[16], 16) & 0x3) | 0x8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const appUrl = () => process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com';

interface NoticeContext { number?: string; oldPrice?: { minor: number; currency: string }; newPrice?: { minor: number; currency: string }; episode?: string }

/** The approved wording (#1193 W4, W4b, W11, W12, W16). */
export function merchantAlertNoticeText(kind: MerchantAlertNoticeKind, businessName: string, ctx: NoticeContext, now = new Date()) {
  const topUp = `${appUrl()}/dashboard/billing`;
  switch (kind) {
    case 'paused_balance':
      return { subject: `WhatsApp alerts paused — ${businessName}`, title: 'WhatsApp alerts paused',
        body: `Your messaging balance has run out, so WhatsApp alerts for ${businessName} are paused. Email alerts are still on. Top up to turn WhatsApp alerts back on: ${topUp}` };
    case 'paused_cap': {
      const reset = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toLocaleDateString('en', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
      return { subject: `WhatsApp alerts paused — ${businessName}`, title: 'WhatsApp alerts paused',
        body: `You've reached this month's messaging spending limit, so WhatsApp alerts for ${businessName} are paused until ${reset} or until you raise the limit. Email alerts are still on.` };
    }
    case 'number_now_bot':
      return { subject: `WhatsApp alerts stopped for ${ctx.number}`, title: `WhatsApp alerts stopped for ${ctx.number}`,
        body: `${ctx.number} is now connected as your business's WhatsApp bot number, so we've stopped sending alerts to it. Add a different number to keep getting WhatsApp alerts. Email alerts are still on.` };
    case 'price_rise':
      return { subject: 'WhatsApp alert price changed — please confirm', title: 'WhatsApp alert price changed — please confirm',
        body: `The price of a WhatsApp alert has gone up from ${ctx.oldPrice ? formatAlertPrice(ctx.oldPrice.minor, ctx.oldPrice.currency) : ''} to ${ctx.newPrice ? formatAlertPrice(ctx.newPrice.minor, ctx.newPrice.currency) : ''}. We've paused WhatsApp alerts for ${businessName} until you confirm the new price. Email alerts are still on.` };
    case 'existing_confirm':
      return { subject: 'Confirm your WhatsApp alerts', title: 'Confirm your WhatsApp alerts',
        body: `WhatsApp alerts now cost ${ctx.newPrice ? formatAlertPrice(ctx.newPrice.minor, ctx.newPrice.currency) : ''} each from your messaging balance. Confirm to keep getting them on ${ctx.number}. Until you confirm, we'll only send alerts by email.` };
  }
}

/**
 * Raise a notice once per episode. Never throws; returns true only for the call that created it.
 * The dashboard alert is the claim: only its creator emails the owner.
 */
export async function raiseMerchantAlertNotice(db: SupabaseClient, businessId: string, kind: MerchantAlertNoticeKind, ctx: NoticeContext = {}): Promise<boolean> {
  try {
    let episode = ctx.episode;
    if (!episode && kind === 'paused_balance') {
      const { data } = await db.from('messaging_allowances').select('id').eq('business_id', businessId)
        .order('created_at', { ascending: false }).limit(1).maybeSingle();
      episode = (data as { id?: string } | null)?.id || 'none';
    }
    if (!episode && kind === 'paused_cap') episode = new Date().toISOString().slice(0, 7);
    if (!episode && kind === 'number_now_bot') episode = ctx.number || 'unknown';
    if (!episode && kind === 'existing_confirm') episode = 'v1';
    if (!episode) return false;
    // W12 states the price; without a resolvable price the notice is not raised (retried on a later alert).
    if (kind === 'existing_confirm' && !ctx.newPrice) return false;

    const { data: biz } = await db.from('businesses').select('name, profiles:owner_id (email)').eq('id', businessId).maybeSingle();
    const b = biz as { name?: string; profiles?: { email?: string | null } | null } | null;
    const name = b?.name || 'your business';
    const text = merchantAlertNoticeText(kind, name, ctx);
    const { error } = await db.from('alerts').insert({
      id: merchantAlertNoticeId(businessId, kind, episode), business_id: businessId, type: MERCHANT_ALERT_NOTICE_TYPE,
      severity: kind === 'existing_confirm' ? 'info' : 'warning', title: text.title, message: text.body,
      metadata: { kind, episode },
    });
    if (error) {
      // 23505: this episode's notice already exists (another refusal won); nothing more to send.
      if (error.code !== '23505') logger.warn('[MERCHANT-ALERT-NOTICE] insert failed:', error.message);
      return false;
    }
    const to = b?.profiles?.email;
    if (to) {
      const button = kind === 'existing_confirm' ? 'Confirm WhatsApp alerts' : kind === 'price_rise' ? 'Confirm new price'
        : kind === 'paused_balance' ? 'Top up' : 'Open alert settings';
      const href = kind === 'paused_balance' ? `${appUrl()}/dashboard/billing` : `${appUrl()}/dashboard/settings`;
      await sendEmail({ to, subject: text.subject, html: wrap(`<p>${esc(text.body)}</p><p><a href="${href}">${button}</a></p>`), noRetry: true })
        .catch(err => logger.warn('[MERCHANT-ALERT-NOTICE] email failed:', (err as Error).message));
    }
    return true;
  } catch (err) {
    logger.warn('[MERCHANT-ALERT-NOTICE] failed:', (err as Error).message);
    return false;
  }
}
