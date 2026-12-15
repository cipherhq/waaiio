/**
 * Late payment part 4 (L4), F16 / F16a / S11: the customer is told once about a late
 * or payment-review payment, after the record and the shop's alert are saved.
 *
 * - WhatsApp text LW2 (late, by reason and custody) or LW18 (payment review, = LW2r)
 *   on the number and channel the customer paid from (the payment's inbound channel,
 *   Q8b = A), and an email whenever a real email is known (never a generated alias).
 * - Q13 = A: a customer who sent STOP to this business or to Waaiio as a whole gets
 *   no WhatsApp; the email still goes if known, and the shop's alert carries LW10o.
 * - Blocked or suspended customers are told, like other money messages (F16a).
 * - The chat session is never changed. The next-steps menu and "Powered by Waaiio.com"
 *   footer go with the text when the customer is in this business's chat or in none;
 *   in another business's chat the text goes alone (r6.1 §6 edge cases).
 * - Claimed once through svc_late_payment_claim_customer_notice (M622): never for a
 *   case older than 24 hours, retried once. "Sent" = an accepted WhatsApp send or an
 *   accepted email. No SMS.
 *
 * Email subject: "About your payment for order {ref}" (Owner choice B, 2026-12-14).
 *
 * HELD (Owner card 1, 2026-12-14: "Translate first"): the customer notice is not sent
 * until the Owner approves the LW2 / LW2r translations. CUSTOMER_NOTICE_APPROVED stays
 * false until then; switching it on is a reviewed one-line change. While held, nothing
 * is claimed, so a case still younger than 24 hours is told once it is switched on.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { sanitizeFilterValue } from '@/lib/utils/sanitize';
import { sendEmail } from '@/lib/email/client';
import { wrap, p, esc } from '@/lib/email/templates';
import { getPoweredByInteractiveFooter } from '@/lib/whitelabel';
import { buildPaymentNextStepsButtons } from './next-steps-menu';
import { findCustomerEmail } from '@/lib/channels/send-or-email';
import { customerNoticeText, type LateCustody, type LateReason } from './late-payment-words';

/** Owner approval gate for the F16 customer notice (see header). Do not change without that approval. */
export const CUSTOMER_NOTICE_APPROVED = false;

export type CustomerContact = {
  /** Digits only, or null when no phone is known. */
  phone: string | null;
  email: string | null;
  /** STOP to this business or to Waaiio as a whole (Q13). */
  optedOut: boolean;
};

/** Addresses Waaiio generates when a customer gave none (never a real inbox). */
export function isGeneratedAliasEmail(email: string): boolean {
  return /@(whatsapp|pay)\.waaiio\.com$/i.test(email.trim());
}

function realEmail(email: unknown): string | null {
  if (typeof email !== 'string') return null;
  const e = email.trim();
  if (!e || !e.includes('@') || isGeneratedAliasEmail(e)) return null;
  return e;
}

type ContactRow = { payment_id: string; business_id: string; order_id: string | null };

/**
 * Who to tell: the order's phone (else the paying account's phone), a real email, and
 * whether the customer sent STOP. Throws on a read error so the caller can retry later
 * rather than send to the wrong place or past a STOP.
 */
export async function readCustomerContact(service: SupabaseClient, row: ContactRow): Promise<CustomerContact> {
  const { data: pay, error: payErr } = await service.from('payments')
    .select('user_id').eq('id', row.payment_id).maybeSingle();
  if (payErr) throw new Error(`payment_unreadable: ${payErr.message}`);
  let phone: string | null = null;
  if (row.order_id) {
    const { data: order, error } = await service.from('orders').select('delivery_phone')
      .eq('id', row.order_id).eq('business_id', row.business_id).maybeSingle();
    if (error) throw new Error(`order_unreadable: ${error.message}`);
    phone = (order?.delivery_phone as string | null) || null;
  }
  let profileEmail: string | null = null;
  const userId = (pay?.user_id as string | null) || null;
  if (userId) {
    const { data: profile, error } = await service.from('profiles').select('phone, email').eq('id', userId).maybeSingle();
    if (error) throw new Error(`profile_unreadable: ${error.message}`);
    if (!phone) phone = (profile?.phone as string | null) || null;
    profileEmail = realEmail(profile?.email);
  }
  const digits = phone ? phone.replace(/\D/g, '') : '';
  let email = profileEmail;
  if (!email && digits) email = realEmail(await findCustomerEmail(service, digits, row.business_id));

  let optedOut = false;
  if (digits) {
    const { count, error } = await service.from('messaging_opt_outs')
      .select('id', { count: 'exact', head: true }).in('phone', [digits, `+${digits}`])
      .or(`business_id.eq.${sanitizeFilterValue(row.business_id)},business_id.is.null`)
      .eq('channel', 'whatsapp').eq('opt_out_type', 'all').is('resubscribed_at', null);
    if (error || count === null || count === undefined) throw new Error(`opt_out_unreadable: ${error?.message ?? 'no count'}`);
    const { data: platform, error: platErr } = await service.from('launch_subscribers')
      .select('opt_in_status').in('wa_number', [digits, `+${digits}`]).eq('opt_in_status', 'opted_out').limit(1);
    if (platErr) throw new Error(`platform_opt_out_unreadable: ${platErr.message}`);
    optedOut = count > 0 || ((platform as unknown[] | null)?.length ?? 0) > 0;
  }
  return { phone: digits || null, email, optedOut };
}

type NoticeRow = ContactRow & {
  id: string;
  kind: 'late' | 'payment_review';
  reason: LateReason;
  custody: LateCustody;
};

type Ctx = { shopName: string; orderRef: string; amountText: string; dueDate: string };

/** Whether to add the menu: the customer is in this business's chat or in none (never on a read error). */
async function menuAllowed(service: SupabaseClient, phone: string, businessId: string): Promise<boolean> {
  const { data, error } = await service.from('bot_sessions').select('business_id')
    .in('whatsapp_number', [phone, `+${phone}`]).eq('is_active', true)
    .gte('expires_at', new Date().toISOString())
    .order('updated_at', { ascending: false }).limit(1);
  if (error) return false;
  const current = (data as { business_id: string | null }[] | null)?.[0];
  return !current || !current.business_id || current.business_id === businessId;
}

/**
 * Send the customer notice for one case if it is still due. Returns 'sent' when the
 * claim was taken and the WhatsApp text or the email was accepted, 'skipped' when the
 * claim says not to send, 'failed' otherwise (the claim stays unstamped for one retry).
 */
export async function sendCustomerNotice(
  service: SupabaseClient,
  row: NoticeRow,
  ctx: Ctx,
  contact: CustomerContact,
  deps: { resolveChannel?: typeof resolveCustomerChannel } = {},
): Promise<'sent' | 'skipped' | 'failed'> {
  const { data: claim, error: claimErr } = await service.rpc('svc_late_payment_claim_customer_notice', { p_record_id: row.id });
  if (claimErr) throw new Error(`customer_claim_failed: ${claimErr.message}`);
  if ((claim as { status?: string } | null)?.status !== 'claimed') return 'skipped';

  const text = customerNoticeText(row.kind, row.reason, row.custody, {
    ref: ctx.orderRef, biz: ctx.shopName, amount: ctx.amountText, date: ctx.dueDate,
  });
  let accepted = false;
  let lastError: unknown = null;

  if (contact.phone && !contact.optedOut) {
    try {
      const resolved = await (deps.resolveChannel ?? resolveCustomerChannel)(service, row.payment_id, row.business_id);
      if (resolved) {
        const { data: biz } = await service.from('businesses').select('subscription_tier, is_whitelabel')
          .eq('id', row.business_id).maybeSingle();
        const footer = getPoweredByInteractiveFooter(biz?.subscription_tier as string | null, biz?.is_whitelabel as boolean | null);
        const sent = await menuAllowed(service, contact.phone, row.business_id)
          ? await resolved.sender.sendButtons({
            to: contact.phone, body: text, footer, messageCategory: 'service', noRetry: true, billingPurpose: 'payment_receipt',
            buttons: buildPaymentNextStepsButtons('ordering', resolved.channel.channel_type === 'shared', 'en', row.business_id),
          })
          : await resolved.sender.sendText({ to: contact.phone, text, messageCategory: 'service', noRetry: true, billingPurpose: 'payment_receipt' });
        if (sent?.messageId || sent?.success) accepted = true;
      }
    } catch (err) {
      lastError = err;
    }
  }

  if (contact.email) {
    try {
      const plain = text.replace(/\*/g, '');
      const sent = await sendEmail({
        to: contact.email,
        subject: `About your payment for order ${ctx.orderRef}`,
        html: wrap(p(esc(plain))),
        noRetry: true,
        idempotencyKey: `late-payment-customer/${row.id}`,
      });
      if (sent.success) accepted = true;
    } catch (err) {
      lastError = err;
    }
  }

  if (!accepted) {
    if (lastError) throw lastError;
    return 'failed';
  }
  const { error: stampErr } = await service.rpc('svc_late_payment_stamp_customer_notice', { p_record_id: row.id });
  if (stampErr) throw new Error(`customer_stamp_failed: ${stampErr.message}`);
  return 'sent';
}

type ResolvedSender = {
  channel: { channel_type?: string | null };
  sender: {
    sendText(msg: { to: string; text: string; noRetry?: boolean; messageCategory?: string; billingPurpose?: 'payment_receipt' }): Promise<{ success?: boolean; messageId?: string }>;
    sendButtons(msg: { to: string; body: string; buttons: Array<{ id: string; title: string }>; footer?: string; noRetry?: boolean; messageCategory?: string; billingPurpose?: 'payment_receipt' }): Promise<{ success?: boolean; messageId?: string }>;
  };
};

/**
 * The channel the customer paid from (Q8b = A, CH-002/003): the payment's inbound
 * channel. A WhatsApp-origin payment never borrows another channel; a web payment with
 * no inbound channel uses the business's channel, like the payment receipt.
 */
export async function resolveCustomerChannel(service: SupabaseClient, paymentId: string, businessId: string): Promise<ResolvedSender | null> {
  const { data: pay, error } = await service.from('payments').select('metadata').eq('id', paymentId).maybeSingle();
  if (error) throw new Error(`payment_unreadable: ${error.message}`);
  const meta = (pay?.metadata || {}) as Record<string, unknown>;
  const inbound = typeof meta._inbound_channel_id === 'string' ? meta._inbound_channel_id : undefined;
  const origin = typeof meta._confirmation_origin === 'string' ? meta._confirmation_origin : undefined;
  const { ChannelResolver } = await import('@/lib/channels/channel-resolver');
  const resolver = new ChannelResolver(service);
  if (inbound) {
    const r = await resolver.resolveByChannelIdForBusiness(inbound, businessId, { allowRetired: origin === 'whatsapp' });
    if (r) return r as unknown as ResolvedSender;
  }
  if (origin === 'whatsapp') return null;
  return (await resolver.resolveByBusinessId(businessId)) as unknown as ResolvedSender | null;
}
