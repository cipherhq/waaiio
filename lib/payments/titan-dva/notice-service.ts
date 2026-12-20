import type { SupabaseClient } from '@supabase/supabase-js';
import { titanDvaEntryEnabled, titanDvaStagingConfig } from './config';

type NoticeKind = 'w11a' | 'w11b';
type Delivery = 'sent' | 'skipped' | 'failed' | 'n/a';
export type TitanDvaNoticeResult = { shop: Delivery; admin: Delivery; customer: Delivery; customerReturn: Delivery; whatsapp: 'unavailable' };
type ResendMail = { to: string; subject: string; text: string; key: string };
type Dependencies = { sendEmail?: (mail: ResendMail) => Promise<boolean> };

function amountText(kobo: number): string {
  const digits = String(kobo).padStart(3, '0');
  return '₦' + digits.slice(0, -2).replace(/\B(?=(\d{3})+(?!\d))/g, ',') + '.' + digits.slice(-2);
}

/** Approved r16 customer copy. Never includes account number, sender account or raw provider reference. */
function message(which: NoticeKind, facts: { shop: string; order_ref: string; amount_kobo: number }): { subject: string; text: string } {
  const amount = amountText(facts.amount_kobo);
  return {
    subject: `About your payment for order ${facts.order_ref}`,
    text: which === 'w11a'
      ? `⚠️ We received ${amount}, but order ${facts.order_ref} was already closed.\n\n${facts.shop} and Waaiio have been told. Please don't send it again. Someone will contact you about it.`
      : `↩️ We've returned ${amount} to the account it was sent from.\n\nIt may take up to 24 hours to show.`,
  };
}

async function sendVerifiedEmail(mail: ResendMail): Promise<boolean> {
  if (!process.env.RESEND_API_KEY) return false;
  try {
    const { Resend } = await import('resend');
    const { data, error } = await new Resend(process.env.RESEND_API_KEY).emails.send({
      to: mail.to, from: process.env.EMAIL_FROM || 'Waaiio <noreply@waaiio.com>',
      subject: mail.subject, text: mail.text,
    }, { idempotencyKey: mail.key });
    return Boolean(data?.id) && !error;
  } catch { return false; }
}

function safeFacts(data: unknown): data is { status: 'authorized'; email: string; shop: string; order_ref: string; amount_kobo: number } {
  if (!data || typeof data !== 'object') return false;
  const d = data as Record<string, unknown>;
  return d.status === 'authorized' && typeof d.email === 'string' && d.email.length <= 254
    && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(d.email)
    && !/@(whatsapp|pay)\.waaiio\.com$/i.test(d.email)
    && typeof d.shop === 'string' && d.shop.trim().length > 0
    && typeof d.order_ref === 'string' && d.order_ref.length > 0 && !/[\r\n]/.test(d.order_ref)
    && typeof d.amount_kobo === 'number' && Number.isSafeInteger(d.amount_kobo) && d.amount_kobo > 0;
}

/**
 * Dashboard and W30 are durable local records. Email is allowed only after
 * explicit staging notice enablement and the DB's exact provider/rollout
 * fence. No WhatsApp send or paid merchant alert is attempted until approved
 * Meta templates and the preference authority are available.
 */
export async function processTitanDvaNotice(
  db: SupabaseClient, recordId: string, deps: Dependencies = {},
): Promise<TitanDvaNoticeResult> {
  const result: TitanDvaNoticeResult = {
    shop: 'n/a', admin: 'n/a', customer: 'n/a', customerReturn: 'n/a', whatsapp: 'unavailable',
  };
  try {
    const dashboard = await db.rpc('svc_dva_notice_dashboard', { p_record_id: recordId });
    if (dashboard.error) result.shop = 'failed';
    else if (dashboard.data?.status === 'told_dashboard') result.shop = 'sent';
    else if (dashboard.data?.status === 'invalid') result.shop = 'failed';
    const w30 = await db.from('dva_late_notices').select('w30_created_at').eq('late_payment_id', recordId).maybeSingle();
    result.admin = w30.error ? 'failed' : w30.data?.w30_created_at ? 'sent' : 'n/a';
  } catch { result.shop = 'failed'; }

  const config = titanDvaStagingConfig();
  const emailEnabled = Boolean(config && titanDvaEntryEnabled()
    && process.env.TITAN_DVA_NOTICES_ENABLED === 'true' && process.env.RESEND_API_KEY);
  async function deliver(which: NoticeKind): Promise<Delivery> {
    try {
      // Evaluate resolved/expired/not-told outcomes even when external sends
      // are disabled, without consuming a new delivery claim.
      const claim = await db.rpc('svc_dva_notice_claim', {
        p_record_id: recordId, p_which: which,
        p_provider_domain: config?.provider.domain ?? null,
        p_provider_integration_id: config?.provider.integrationId ?? null,
        p_email_enabled: emailEnabled,
      });
      if (claim.error) return 'failed';
      if (claim.data?.status === 'already_sent') return 'sent';
      if (claim.data?.status !== 'claimed') return claim.data?.status === 'invalid' ? 'failed' : 'skipped';
      if (!emailEnabled || typeof claim.data.token !== 'string') return 'failed';
      const dispatch = await db.rpc('svc_dva_notice_dispatch', {
        p_record_id: recordId, p_which: which, p_token: claim.data.token,
      });
      if (dispatch.error || !safeFacts(dispatch.data)) return 'failed';
      const words = message(which, dispatch.data);
      if (!await (deps.sendEmail ?? sendVerifiedEmail)({
        to: dispatch.data.email, ...words, key: `dva-late-${which}/${recordId}`,
      })) return 'failed';
      const stamp = await db.rpc('svc_dva_notice_stamp', {
        p_record_id: recordId, p_which: which, p_token: claim.data.token,
      });
      return !stamp.error && stamp.data === true ? 'sent' : 'failed';
    } catch { return 'failed'; }
  }

  // Always evaluate W11a first, including expired or resolved-first claims.
  result.customer = await deliver('w11a');
  result.customerReturn = await deliver('w11b');
  return result;
}

/** Bounded retry worker, separate from provider payment and refund mutations. */
export async function sweepTitanDvaNotices(db: SupabaseClient): Promise<{ processed: number; failed: number }> {
  try {
    const candidates = await db.rpc('svc_dva_notice_candidates', {
      p_limit: 20, p_email_enabled: Boolean(titanDvaEntryEnabled()
        && process.env.TITAN_DVA_NOTICES_ENABLED === 'true' && process.env.RESEND_API_KEY),
    });
    if (candidates.error || !Array.isArray(candidates.data)) return { processed: 0, failed: 1 };
    let failed = 0;
    let processed = 0;
    for (const candidate of candidates.data as Array<{ late_payment_id?: unknown }>) {
      if (typeof candidate.late_payment_id !== 'string') { failed++; continue; }
      const result = await processTitanDvaNotice(db, candidate.late_payment_id);
      processed++;
      if ([result.shop, result.admin, result.customer, result.customerReturn].includes('failed')) failed++;
    }
    return { processed, failed };
  } catch { return { processed: 0, failed: 1 }; }
}
