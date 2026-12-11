/**
 * Tells the customer that their refund request was not approved (Owner Q3 = B,
 * 2026-12-08). WhatsApp when their 24-hour window is open; the same words by
 * email when it has closed and the shop has their email (Q7 = C); otherwise
 * "not told". Never the admin's reason (Q6 = A). No paid template, no SMS.
 *
 * Named exceptions for this one message:
 *   - Languages (Q9 = B, Q10 = A): all 8 languages within the shop's plan, and
 *     the language the customer picked for this shop.
 *   - Email blocks (Q7 = C): the email honours customer email blocks, unlike
 *     money emails. That is why this module sits outside lib/payments.
 *
 * Every send is once (noRetry). The result goes into the admin audit row; the
 * reject route catches anything this throws and records it as not_told/error.
 */
import * as Sentry from '@sentry/nextjs';
import type { SupabaseClient } from '@supabase/supabase-js';
import { ChannelResolver } from '@/lib/channels/channel-resolver';
import { MetaApiError } from '@/lib/channels/meta-api-error';
import { serviceWindowState } from '@/lib/forms/form-send';
import { proactiveSuspensionStatus } from '@/lib/customer-suspension';
import { customerEmailSendBlocked } from '@/lib/customer-block';
import { lookupStoreCustomerEmail } from '@/lib/bot/flows/shared/customer-email';
import { resolveProactiveLocalization } from '@/lib/payments/proactive-localization';
import { fillFlowCopy, getFlowCopy } from '@/lib/bot/flows/flow-localization';
import { viewOptionsPostback } from '@/lib/bot/flows/shared/navigation';
import { getPoweredByInteractiveFooter, isWhiteLabel } from '@/lib/whitelabel';
import { sendEmail } from '@/lib/email/client';
import { wrap, p, esc } from '@/lib/email/templates';

/** Meta: the customer is outside their 24-hour window on the number that sent. */
const META_WINDOW_CLOSED = 131047;
const COPY = { allowUncertified: true } as const;

export type CustomerNotice =
  | { customer_notified: 'whatsapp' }
  | { customer_notified: 'email'; why: 'window_closed' | 'window_closed_on_send' }
  | { customer_notified: 'not_told'; why: NotToldReason };

export type NotToldReason =
  | 'window_unknown' | 'no_channel' | 'no_email' | 'customer_deleted' | 'email_conflict'
  | 'email_lookup_failed' | 'email_blocked' | 'email_failed' | 'send_failed' | 'suspended'
  | 'suspension_unknown' | 'shop_suspended' | 'shop_unreadable' | 'payment_unreadable'
  | 'bad_phone' | 'error';

export type RejectNoticeRequest = {
  id: string; business_id: string; customer_phone: string;
};

type Shop = { name: string | null; subscription_tier: string | null; is_whitelabel: boolean | null; messaging_suspended: boolean | null };

const notTold = (why: NotToldReason): CustomerNotice => ({ customer_notified: 'not_told', why });

function report(op: string, err: unknown, requestId: string) {
  Sentry.captureException(err instanceof Error ? err : new Error(String(err)), {
    tags: { op: 'refund_request.reject_customer', step: op }, extra: { refund_request_id: requestId },
  });
}

export async function notifyCustomerOfRejectedRequest(
  service: SupabaseClient, request: RejectNoticeRequest, amountText: string,
): Promise<CustomerNotice> {
  // (a) The shop row.
  const { data: shopRow, error: shopError } = await service.from('businesses')
    .select('name, subscription_tier, is_whitelabel, messaging_suspended').eq('id', request.business_id).maybeSingle();
  if (shopError || !shopRow) {
    report('shop_read', shopError ?? new Error('shop not found'), request.id);
    return notTold('shop_unreadable');
  }
  const shop = shopRow as Shop;
  // (b) The shop's emergency messaging stop: no WhatsApp and no email.
  if (shop.messaging_suspended !== false) return notTold('shop_suspended');
  // (c) The phone, digits only, used for every check and send.
  const digits = String(request.customer_phone ?? '').replace(/\D/g, '');
  if (!digits) {
    report('bad_phone', new Error('refund request phone has no digits'), request.id);
    return notTold('bad_phone');
  }
  // (d) A suspended customer gets nothing; an unreadable status counts as suspended.
  const suspension = await proactiveSuspensionStatus(service, digits);
  if (suspension === 'suspended') return notTold('suspended');
  if (suspension === 'unknown') return notTold('suspension_unknown');

  const resolved = await new ChannelResolver(service).resolveByBusinessId(request.business_id);
  if (!resolved) return notTold('no_channel');

  const l10n = await resolveProactiveLocalization(service, digits, request.business_id, { allowUncertified: true, readShopLanguage: true });
  const lang = l10n.language;
  const shopName = shop.name ?? '';
  const sentence = fillFlowCopy(lang, 'refund.rejected', { amount: amountText, shop: shopName }, COPY);

  const byEmail = async (why: 'window_closed' | 'window_closed_on_send'): Promise<CustomerNotice> => {
    const found = await lookupStoreCustomerEmail(service, request.business_id, digits);
    if (found.status !== 'found') {
      if (found.status === 'deleted') return notTold('customer_deleted');
      if (found.status === 'conflict') return notTold('email_conflict');
      if (found.status === 'none') return notTold('no_email');
      report('email_lookup', new Error('customer email lookup failed'), request.id);
      return notTold('email_lookup_failed');
    }
    // Named exception (S11, Owner Q7 = C): this one email honours customer email blocks.
    if (await customerEmailSendBlocked(service, { send: 'refund_request_rejected', businessId: request.business_id, email: found.email, phone: digits })) {
      return notTold('email_blocked');
    }
    const result = await sendEmail({
      to: found.email,
      subject: sentence.replace(/[\r\n]+/g, ' ').slice(0, 200),
      html: wrap(`<div lang="${esc(lang)}">${p(esc(sentence))}</div>`, {
        businessName: shopName || undefined,
        shopEmail: true, // a nameless shop still gets the shop look and no Waaiio Reply-To
        whitelabel: shop.is_whitelabel ?? isWhiteLabel(shop.subscription_tier),
      }),
      noRetry: true,
      idempotencyKey: `refund-request-rejected-customer/${request.id}`,
    });
    if (!result.success) {
      report('email_send', new Error('customer email not sent'), request.id);
      return notTold('email_failed');
    }
    return { customer_notified: 'email', why };
  };

  const windowState = await serviceWindowState(service, resolved.channel.id, digits);
  if (windowState === 'unknown') {
    report('window', new Error('service window could not be read'), request.id);
    return notTold('window_unknown');
  }
  if (windowState === 'closed') return byEmail('window_closed');

  try {
    await resolved.sender.sendButtons({
      to: digits,
      body: `${sentence}\n\n${getFlowCopy(lang, 'menu.what_next', COPY)}`,
      buttons: [{ id: viewOptionsPostback('menu', request.business_id), title: getFlowCopy(lang, 'nav.view_options', COPY) }],
      footer: getPoweredByInteractiveFooter(shop.subscription_tier, shop.is_whitelabel),
      messageCategory: 'service',
      noRetry: true,
      billingPurpose: 'refund',
    });
    // Accepted by Meta, not necessarily delivered.
    return { customer_notified: 'whatsapp' };
  } catch (err) {
    if (err instanceof MetaApiError && err.metaErrorCode === META_WINDOW_CLOSED) return byEmail('window_closed_on_send');
    report('whatsapp_send', err, request.id);
    return notTold('send_failed');
  }
}
