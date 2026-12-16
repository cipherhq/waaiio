import { PreEmissionRecoveryError } from '@/lib/channels/pre-emission-error';
import type { SupabaseClient } from '@supabase/supabase-js';
import { ChannelResolver, type ResolvedChannel } from '@/lib/channels/channel-resolver';
import { sendEmail } from '@/lib/email/client';
import { raiseMerchantAlertNotice } from './alert-notices';
import { cutChars, loadOrderAlertParams, ORDER_ALERT_TEMPLATE_LANGUAGE } from './order-alert';
import { BOOKING_ALERT_TEMPLATE_LANGUAGE, loadBookingAlertParams } from './booking-alert';
import { isMerchantNotificationsEnabled, MERCHANT_NOTIFICATION_TEMPLATE, ORDER_ALERT_TEMPLATE, BOOKING_ALERT_TEMPLATE, MERCHANT_NOTIFICATION_TEMPLATE_LANGUAGE, type MerchantNotificationDelivery } from './types';

const escape = (value: string) => value.replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]!));
export function merchantNotificationEmail(business: string, payload: MerchantNotificationDelivery['payload']) {
  return {
    subject: `${payload.title} — ${business}`,
    html: `<h1>${escape(payload.title)}</h1><p>${escape(business)}</p><p>Reference: ${escape(payload.reference)}</p><p>${escape(payload.detail)}</p><p><a href="https://www.waaiio.com/dashboard">Open Waaiio</a></p><p>You receive these operational alerts because you opted in. The business owner can update your notification preferences.</p>`,
  };
}
/** Meta body parameters: no newlines or tabs, at most four spaces in a row, never empty (S5e). */
export function templateParam(value: string): string {
  const clean = cutChars(String(value ?? '').replace(/[\r\n\t]+/g, ' ').replace(/ {4,}/g, '   ').trim(), 300);
  return clean || '-';
}
/** v1 body has "Details: {{4}}." — a detail that already ends in a full stop would show "..". */
export function v1TemplateParams(businessName: string, payload: MerchantNotificationDelivery['payload']): string[] {
  return [businessName, payload.title, payload.reference, String(payload.detail ?? '').replace(/\s*\.+\s*$/, '')].map(templateParam);
}
/** The sender's financial refusal (thrown before any provider call) as a stored reason. */
export function billingRefusalReason(error: unknown): string | null {
  const match = error instanceof Error ? /^Financial authorization denied: (\S+)/.exec(error.message) : null;
  if (!match) return null;
  if (match[1] === 'insufficient_allowance_balance') return 'insufficient_balance';
  if (match[1] === 'spend_cap_exceeded') return 'spend_cap_reached';
  if (match[1] === 'config_version_mismatch' || match[1] === 'pricing_mismatch') return 'price_changed';
  return 'billing_refused';
}
/** F32 (W11) and F6 (W16): tell the merchant once when the fence refuses for these reasons. */
async function noticeForSuppression(db: SupabaseClient, d: MerchantNotificationDelivery, reason: unknown) {
  if (d.channel !== 'whatsapp') return;
  if (reason === 'recipient_is_bot_number') {
    await raiseMerchantAlertNotice(db, d.business_id, 'number_now_bot', { number: d.address });
  } else if (reason === 'price_above_agreed') {
    try {
      const [{ data: agreement }, { data: price }] = await Promise.all([
        db.from('merchant_alert_agreements').select('id, price_minor, currency').eq('business_id', d.business_id).eq('address', d.address).is('revoked_at', null).maybeSingle(),
        db.rpc('svc_merchant_alert_price', { p_business_id: d.business_id }),
      ]);
      if (!agreement || !price?.available) return;
      // Once per rise for the business, however many numbers are paused by it (W16).
      await raiseMerchantAlertNotice(db, d.business_id, 'price_rise', {
        episode: `${price.currency}:${price.cost_minor}`,
        oldPrice: { minor: agreement.price_minor, currency: agreement.currency },
        newPrice: { minor: price.cost_minor, currency: price.currency },
      });
    } catch { /* notice is best effort; the alert stays suppressed */ }
  }
}
/** Safe retries stop at the durable dispatch fence. Provider acceptance is not delivery. */
export async function deliverMerchantNotification(db: SupabaseClient, d: MerchantNotificationDelivery) {
  if (!isMerchantNotificationsEnabled()) return 'disabled';
  const finish = async (state: 'pending'|'accepted'|'unknown'|'failed', reason: string, providerId: string|null = null) => {
    const result = await db.rpc('finish_merchant_notification', {p_id:d.id,p_claim_token:d.claim_token,p_state:state,p_provider_id:providerId,p_reason:reason});
    if (result.error || result.data !== true) throw new Error('Merchant notification outcome could not be persisted');
    return state;
  };
  let resolved: ResolvedChannel|null = null;
  let businessName: string;
  // Set only when a rich template (order or booking) is approved and its source was read (before the fence).
  let richTemplate: { templateName: string; languageCode: string; params: string[] } | null = null;
  try {
    const business = await db.from('businesses').select('name,country_code').eq('id',d.business_id).single();
    if (business.error || !business.data) return finish('pending','business_unavailable');
    businessName = business.data.name;
    if (d.channel === 'email') {
      if (!process.env.RESEND_API_KEY) return finish('pending','email_unavailable');
    } else {
      if (!d.whatsapp_channel_id) return finish('failed','consent_channel_missing');
      resolved = await new ChannelResolver(db).resolveByChannelIdForBusiness(d.whatsapp_channel_id,d.business_id);
      if (!resolved?.cloud || !resolved.sender.sendTemplate) return finish('pending','channel_unavailable');
      let approved = false;
      let richApproved = false;
      // New orders get the order template; confirmed bookings and appointments get the booking
      // template (Owner 2026-12-15). Reservations, payments and everything else stay on v1.
      const rich = d.event === 'sale' && d.source_table === 'orders'
        ? { name: ORDER_ALERT_TEMPLATE, language: ORDER_ALERT_TEMPLATE_LANGUAGE }
        : (d.event === 'appointment' || d.event === 'booking') && d.source_table === 'bookings'
          ? { name: BOOKING_ALERT_TEMPLATE, language: BOOKING_ALERT_TEMPLATE_LANGUAGE }
          : null;
      let after: string | undefined;
      const seen = new Set<string>();
      try {
        do {
          const templates = await resolved.cloud.getTemplates(after ? {after} : undefined);
          approved ||= templates.data.some(t => t.name===MERCHANT_NOTIFICATION_TEMPLATE && t.status==='APPROVED' && t.category==='UTILITY' && t.language===MERCHANT_NOTIFICATION_TEMPLATE_LANGUAGE);
          if (rich) richApproved ||= templates.data.some(t => t.name===rich.name && t.status==='APPROVED' && t.category==='UTILITY' && t.language===rich.language);
          // Other alerts stop at v1, as before; order and booking alerts keep looking for their template.
          if ((approved && (!rich || richApproved)) || !templates.paging?.next) break;
          const next = templates.paging.cursors?.after;
          if (!next || seen.has(next)) throw new Error('Invalid template pagination');
          seen.add(next);
          after = next;
        } while (after);
      } catch (error) {
        // Searching further for a rich template never blocks a v1 alert that was already found.
        if (!approved) throw error;
        richApproved = false;
      }
      // New orders (trigger 'sale' rows and inline new_order) and confirmed bookings get the rich
      // template when it is approved and the source reads cleanly; otherwise v1 goes out as before.
      if (rich && richApproved) {
        const params = rich.name === ORDER_ALERT_TEMPLATE
          ? await loadOrderAlertParams(db, d.business_id, d.source_id, businessName, business.data.country_code ?? null)
          : await loadBookingAlertParams(db, d.business_id, d.source_id, businessName);
        if (params) richTemplate = { templateName: rich.name, languageCode: rich.language, params };
      }
      if (!approved && !richTemplate) return finish('pending','template_unavailable');
    }
  } catch {
    return finish('pending','preflight_unavailable');
  }
  // #1193: paid-alert fence (agreement, live price ≤ agreed price, not a bot number,
  // business-wide switch and recipient box). No monthly cap and no allowance use.
  const fence = await db.rpc('svc_fence_merchant_alert',{p_id:d.id,p_claim_token:d.claim_token});
  if (fence.error) throw new Error('Merchant notification dispatch fence unavailable');
  if (!fence.data || fence.data.dispatched !== true) {
    await noticeForSuppression(db, d, fence.data?.reason);
    return 'suppressed';
  }
  const pin = {
    configVersionId: typeof fence.data.config_version_id === 'string' ? fence.data.config_version_id : undefined,
    estimatedCostMinor: Number.isSafeInteger(fence.data.cost_minor) ? fence.data.cost_minor as number : undefined,
    currencyCode: typeof fence.data.currency === 'string' ? fence.data.currency : undefined,
  };
  let providerId: string|null = null;
  try {
    if (d.channel === 'email') {
      const result = await sendEmail({to:d.address,...merchantNotificationEmail(businessName!,d.payload),noRetry:true});
      if (result.success === true && !('dev' in result && result.dev) && 'id' in result && result.id) providerId=result.id;
    } else {
      // The pin is the price the fence checked: if the config, rate, currency or business
      // country changes before authorization, billing refuses the send uncharged (S12).
      // After the fence there is one send: a refusal of a rich template is recorded, never resent as v1.
      const template = richTemplate
        ? {templateName:richTemplate.templateName,languageCode:richTemplate.languageCode,templateParams:richTemplate.params.map(templateParam)}
        : {templateName:MERCHANT_NOTIFICATION_TEMPLATE,languageCode:MERCHANT_NOTIFICATION_TEMPLATE_LANGUAGE,templateParams:v1TemplateParams(businessName!,d.payload)};
      const result = await resolved!.sender.sendTemplate!({to:d.address,...template,messageCategory:'utility',noRetry:true,reportSafePreEmissionFailure:true,...pin});
      if (result.success === true && result.messageId) providerId=result.messageId;
    }
  } catch (error) {
    if (d.channel === 'whatsapp' && error instanceof PreEmissionRecoveryError) {
      const recovered = await db.rpc('svc_recover_merchant_alert_pre_emission', {p_id:d.id,p_claim_token:d.claim_token});
      if (recovered.error || recovered.data !== true) throw new Error('Pre-emission recovery could not be persisted');
      return 'recovered';
    }
    // Billing refused before any provider call: not sent, not charged, never resent (F17, F19).
    const refusal = d.channel === 'whatsapp' ? billingRefusalReason(error) : null;
    if (refusal) {
      const outcome = await finish('failed', refusal);
      // F18 / Q14: one dashboard alert + email per paused episode (W4 balance, W4b spend cap).
      if (refusal === 'insufficient_balance') await raiseMerchantAlertNotice(db, d.business_id, 'paused_balance');
      if (refusal === 'spend_cap_reached') await raiseMerchantAlertNotice(db, d.business_id, 'paused_cap');
      return outcome;
    }
    // Timeout/crash can occur after provider acceptance; never automatically replay.
    return finish('unknown','provider_outcome_unknown');
  }
  return providerId ? finish('accepted','provider_accepted',providerId) : finish('unknown','provider_acceptance_unconfirmed');
}

export async function dispatchMerchantNotifications(db: SupabaseClient, limit=20) {
  if (!isMerchantNotificationsEnabled()) return {enabled:false,processed:0};
  let processed=0;
  const deadline=Date.now()+45_000;
  for (let i=0;i<Math.min(Math.max(limit,0),20);i++) {
    if (Date.now()>=deadline) break;
    const claim=await db.rpc('claim_merchant_notification');
    if (claim.error) throw new Error('Merchant notification queue unavailable');
    if (!claim.data) break;
    await deliverMerchantNotification(db,claim.data as MerchantNotificationDelivery);
    processed++;
  }
  return {enabled:true,processed};
}
