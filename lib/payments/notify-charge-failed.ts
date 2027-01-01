import type { SupabaseClient } from '@supabase/supabase-js';
import { ChannelResolver } from '@/lib/channels/channel-resolver';
import { sendOrEmail, findCustomerEmail } from '@/lib/channels/send-or-email';
import { logger } from '@/lib/logger';
import { escText } from '@/lib/email/escape';
import { wrap } from '@/lib/email/layout';
import { queueMerchantAlert } from '@/lib/merchant-notifications/alerts';
import { isBusinessWhiteLabel } from '@/lib/whitelabel';

interface NotifyChargeFailedOpts {
  subscriptionId: string;
  businessId: string;
  customerPhone: string;
  amount: number;
  currency: string;
  serviceId?: string | null;
  gateway: string;
}

/**
 * Notify a customer via WhatsApp (with email/SMS fallback) when their recurring
 * charge fails. Includes dedup to prevent multiple notifications on the same day.
 */
export async function notifyCustomerChargeFailed(
  supabase: SupabaseClient,
  opts: NotifyChargeFailedOpts,
): Promise<void> {
  const { subscriptionId, businessId, customerPhone, amount, currency, serviceId, gateway } = opts;

  // #1193 F12 item 9 (Q15 = A, S11): tell the merchant once per failed renewal. The key is the
  // subscription plus its count of successful charges, which retries of the same billing period
  // share (it only moves on a successful charge), so attempts 2 and 3 never alert again.
  await notifyMerchantRenewalFailed(supabase, subscriptionId, businessId)
    .catch(err => logger.error('[NOTIFY_CHARGE_FAILED] merchant alert failed:', (err as Error).message));

  // Dedup: check if we already sent a failure notification today for this subscription
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);

  const { data: existingNotification } = await supabase
    .from('subscription_charges')
    .select('id')
    .eq('subscription_id', subscriptionId)
    .eq('status', 'failed')
    .gte('created_at', todayStart.toISOString())
    .limit(2);

  // If there are already 2+ failed charge records today, we already notified on the first one
  if (existingNotification && existingNotification.length > 1) {
    logger.info(`[NOTIFY_CHARGE_FAILED] Skipping duplicate notification for subscription ${subscriptionId} (already notified today)`);
    return;
  }

  // Look up business name
  const { data: business } = await supabase
    .from('businesses')
    .select('name, subscription_tier, is_whitelabel')
    .eq('id', businessId)
    .single();

  const businessName = business?.name || 'the business';

  // Look up service name if available
  let serviceName = 'your subscription';
  if (serviceId) {
    const { data: service } = await supabase
      .from('services')
      .select('name')
      .eq('id', serviceId)
      .single();
    if (service?.name) {
      serviceName = service.name;
    }
  }

  // Format amount
  const formattedAmount = `${currency} ${amount.toLocaleString()}`;

  // Resolve WhatsApp channel for this business
  const resolver = new ChannelResolver(supabase);
  const resolved = await resolver.resolveByBusinessId(businessId);

  if (!resolved) {
    logger.warn(`[NOTIFY_CHARGE_FAILED] No WhatsApp channel found for business ${businessId}`);
    return;
  }

  const phone = customerPhone.startsWith('+') ? customerPhone.slice(1) : customerPhone;

  const messageText =
    `⚠️ Your recurring payment was not successful.\n\n` +
    `🏪 Business: *${businessName}*\n` +
    `📦 For: ${serviceName}\n` +
    `💰 Amount: ${formattedAmount}\n\n` +
    `💳 Please update your payment method or contact the business.\n` +
    `👉 Type *subscriptions* to manage your active subscriptions.`;

  // Find customer email for fallback
  const customerEmail = await findCustomerEmail(supabase, phone, businessId);

  await sendOrEmail({
    messageCategory: 'service',
    supabase,
    sender: resolved.sender,
    to: phone,
    text: messageText,
    email: customerEmail
      ? {
          address: customerEmail,
          subject: `Payment failed for ${serviceName} at ${businessName}`,
          // E3: escaped values in the shop's layout; same words.
          html: wrap(`<p>Hi,</p><p>Your recurring payment of <strong>${escText(formattedAmount)}</strong> for <strong>${escText(serviceName)}</strong> at <strong>${escText(businessName)}</strong> was not successful.</p><p>Please update your payment method or contact the business to avoid service interruption.</p>${isBusinessWhiteLabel(business?.subscription_tier, business?.is_whitelabel) ? '' : '<p>— Waaiio</p>'}`, { businessName: business?.name || undefined, whitelabel: isBusinessWhiteLabel(business?.subscription_tier, business?.is_whitelabel), shopEmail: true }),
        }
      : null,
    businessName,
    smsFallback: { businessId, idempotencyKey: `charge-failed:${subscriptionId}:${new Date().toISOString().slice(0, 10)}`, purpose: 'notice' },
  });

  logger.info(`[NOTIFY_CHARGE_FAILED] Sent failure notification for subscription ${subscriptionId} (${gateway})`);
}

async function notifyMerchantRenewalFailed(supabase: SupabaseClient, subscriptionId: string, businessId: string): Promise<void> {
  const { data: sub, error } = await supabase.from('customer_subscriptions')
    .select('id, business_id, charge_count, customer_name')
    .eq('id', subscriptionId).eq('business_id', businessId).maybeSingle();
  if (error || !sub) return;
  await queueMerchantAlert(supabase, {
    businessId,
    kind: 'renewal_failed',
    eventKey: `renewal_failed:${sub.id}:${Number(sub.charge_count) || 0}`,
    title: 'Subscription payment failed',
    reference: (sub.customer_name as string | null)?.trim() || 'A customer',
    detail: 'A customer renewal payment did not go through. View your dashboard for details.',
  }, { deliverNow: false });
}
