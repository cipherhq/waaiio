/**
 * Post-finalization recurring offer hook (#165).
 *
 * After a successful Giving/Payment confirmation, checks whether the customer
 * is eligible for a recurring contribution and, if so, sends a WhatsApp CTA
 * with "Set Up Recurring" / "No Thanks" buttons.
 *
 * This module NEVER affects payment finalization — all errors are caught and logged.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import type { MessageSender } from '@/lib/channels/message-sender';
import { logger } from '@/lib/logger';
import { formatCurrency, type CountryCode } from '@/lib/constants';
import { createServiceClient } from '@/lib/supabase/service';
import { getConfiguredCapabilities } from '@/lib/capabilities/service';
import { getEffectiveCapabilities } from '@/lib/capabilities/policy';
import { getResolvedTierRequirements } from '@/lib/capabilities/tier-requirements';
import { getLegacyDefaultCapabilities, withLegacyPublicCapabilities } from '@/lib/capabilities/legacy-defaults';
import { resolveFeatureTrialEndsAt } from '@/lib/trial-status';

interface PaymentForRecurring {
  id: string;
  amount: number;
  booking_id: string | null;
}

export interface PreparedRecurringOffer {
  id: string;
  title: string;
  description: string;
  intentId: string;
  amount: number;
  countryCode: CountryCode;
  businessName: string;
}

/** Prepare the existing eligible offer without sending a competing prompt. */
export async function prepareRecurringOffer(
  supabase: SupabaseClient,
  payment: PaymentForRecurring,
  businessId: string | null,
  customerPhone: string | null,
  logPrefix: string,
): Promise<PreparedRecurringOffer | undefined> {
  if (!businessId || !customerPhone || !payment.booking_id) {
    return;
  }

  try {
    // ── 1. Load payment details (gateway, metadata, status) ──
    const { data: paymentFull } = await supabase
      .from('payments')
      .select('id, status, gateway, metadata, finalization_completed_at, confirmation_sent_at, business_id')
      .eq('id', payment.id)
      .single();

    if (!paymentFull) return;
    if (paymentFull.status !== 'success') return;
    if (!paymentFull.finalization_completed_at || !paymentFull.confirmation_sent_at) return;

    // Paystack-only MVP
    if (paymentFull.gateway !== 'paystack') return;

    // Check reusable card authorization
    const meta = (paymentFull.metadata || {}) as Record<string, unknown>;
    const cardAuth = meta._card_authorization as Record<string, unknown> | undefined;
    if (!cardAuth?.reusable) return;

    // ── 2. Check booking flow_type + service billing_type ──
    const { data: booking } = await supabase
      .from('bookings')
      .select('flow_type, service_id, business_id')
      .eq('id', payment.booking_id)
      .single();

    if (!booking || booking.flow_type !== 'payment') return;

    // Safeguard B: cross-business validation
    if (paymentFull.business_id !== businessId) {
      logger.warn(`${logPrefix} Recurring offer skipped — payment business_id mismatch`);
      return;
    }
    if (booking.business_id !== businessId) {
      logger.warn(`${logPrefix} Recurring offer skipped — booking business_id mismatch`);
      return;
    }

    // Gate: service must be explicitly configured as recurring with a valid interval
    if (!booking.service_id) return;
    const { data: service } = await supabase
      .from('services')
      .select('billing_type, recurring_interval, service_type, is_active, business_id')
      .eq('id', booking.service_id)
      .eq('business_id', businessId)
      .single();

    if (!service) return;
    if (service.billing_type !== 'recurring' || !service.recurring_interval) {
      logger.info(`${logPrefix} Recurring offer skipped — service billing_type=${service.billing_type}, not recurring`);
      return;
    }
    // Service must be a Giving category, active, same business, and supported interval
    if (service.service_type !== 'giving') {
      logger.info(`${logPrefix} Recurring offer skipped — service_type=${service.service_type}, not giving`);
      return;
    }
    if (!service.is_active) {
      logger.info(`${logPrefix} Recurring offer skipped — service is inactive`);
      return;
    }
    if (service.recurring_interval !== 'weekly' && service.recurring_interval !== 'monthly') {
      logger.info(`${logPrefix} Recurring offer skipped — unsupported interval=${service.recurring_interval}`);
      return;
    }

    // ── 3. Check business eligibility ──
    const { data: business } = await supabase
      .from('businesses')
      .select('id, name, recurring_enabled, country_code, subscription_tier, trial_ends_at, category')
      .eq('id', businessId)
      .single();

    if (!business?.recurring_enabled) return;

    // Check recurring capability is effective (policy-aware: tier + trial + overrides)
    const serviceClient = createServiceClient();

    const configResult = await getConfiguredCapabilities(serviceClient, businessId);
    if (!configResult.ok) return;

    // Safeguard A: fail closed on override query error
    const { data: overrideRows, error: overrideError } = await serviceClient
      .from('capability_overrides')
      .select('capability')
      .eq('business_id', businessId);
    if (overrideError) {
      logger.withContext({ op: 'recurring-offer.overrides' })
        .error(`${logPrefix} Override query failed: ${overrideError.message}`);
      return; // Fail closed — never affects payment finalization
    }
    const overrides = (overrideRows || []).map(r => r.capability as string);

    // Safeguard C: legacy defaults for zero-row businesses
    const configuredRows = withLegacyPublicCapabilities(configResult.rows, getLegacyDefaultCapabilities(business.category));

    // Feature-trial clock (set at sign-up, M525); independent of the messaging credit
    const featureTrialEndsAt = await resolveFeatureTrialEndsAt(serviceClient, businessId);
    // S10: per-country tier map (inert until an Owner save sets plan_features; else the built-in constant).
    const tierRequirements = await getResolvedTierRequirements(business.country_code, { useServiceClient: true });
    const effectiveCaps = getEffectiveCapabilities({
      configuredCapabilities: configuredRows,
      tier: business.subscription_tier || 'free',
      trialEndsAt: featureTrialEndsAt,
      overrides,
      tierRequirements,
    });

    if (!effectiveCaps.effective.includes('recurring')) {
      logger.info(`${logPrefix} Recurring offer skipped — recurring not in effective capabilities`);
      return;
    }

    // ── 4. Check no existing active subscription for this user+business+service ──
    const phoneP = customerPhone.startsWith('+') ? customerPhone : `+${customerPhone}`;
    const { data: profile } = await supabase
      .from('profiles')
      .select('id')
      .or(`phone.eq.${phoneP},phone.eq.${phoneP.slice(1)}`)
      .limit(1)
      .maybeSingle();

    if (!profile) return; // No profile — can't create intent

    // Check for existing active subscription — covers both service-specific AND generic (NULL service_id)
    const subQuery = supabase
      .from('customer_subscriptions')
      .select('id')
      .eq('business_id', businessId)
      .eq('user_id', profile.id)
      .eq('status', 'active');

    if (booking.service_id) {
      subQuery.eq('service_id', booking.service_id);
    } else {
      subQuery.is('service_id', null);
    }

    const { data: existingSub } = await subQuery.maybeSingle();

    if (existingSub) {
      logger.info(`${logPrefix} Recurring offer skipped — active subscription exists for user+business${booking.service_id ? '+service' : ' (generic)'}`);
      return;
    }

    // ── 5. Create the recurring offer via RPC (idempotent) ──
    // Amount, currency, user_id, service_id are now derived from the source payment by the RPC
    const countryCode = (business.country_code || 'NG') as CountryCode;

    const { data: offerResult, error: offerError } = await supabase.rpc('create_recurring_offer', {
      p_source_payment_id: payment.id,
      p_business_id: businessId,
      p_provider: 'paystack',
    });

    if (offerError) {
      logger.withContext({ op: 'recurring-offer.create-rpc' })
        .error(`${logPrefix} recurring offer RPC error: ${offerError.message}`);
      return;
    }

    if (!offerResult) return;

    const result = offerResult as Record<string, unknown>;

    const intentId = result.intent_id as string | undefined;
    const offerable = result.created || (result.reason === 'already_exists'
      && result.status === 'offered' && !result.expired);
    if (offerable && intentId) {
      return {
        id: `recurring_setup:${intentId}`,
        title: 'Set Up Recurring',
        description: `${formatCurrency(payment.amount, countryCode)} · ${business.name}`.slice(0, 72),
        intentId,
        amount: payment.amount,
        countryCode,
        businessName: business.name,
      };
    }
    // Terminal statuses (active, declined, expired, setup_failed) stay silent.
  } catch (err) {
    // NEVER affects payment finalization
    logger.withContext({ op: 'recurring-offer.check' })
      .error(`${logPrefix} recurring offer error: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Legacy entry point retained for callers outside transaction follow-ups. */
export async function checkAndOfferRecurring(
  supabase: SupabaseClient,
  payment: PaymentForRecurring,
  businessId: string | null,
  sender: MessageSender | null,
  customerPhone: string | null,
  logPrefix: string,
): Promise<void> {
  const offer = await prepareRecurringOffer(supabase, payment, businessId, customerPhone, logPrefix);
  if (!offer || !customerPhone) return;
  await sendRecurringOfferCTA(supabase, sender, customerPhone, offer.intentId,
    offer.amount, offer.countryCode, offer.businessName, logPrefix);
}

/** Send the WhatsApp CTA buttons for recurring setup. */
async function sendRecurringOfferCTA(
  supabase: SupabaseClient,
  sender: MessageSender | null,
  customerPhone: string,
  intentId: string,
  amount: number,
  countryCode: CountryCode,
  businessName: string,
  logPrefix: string,
): Promise<void> {
  if (!sender) {
    // Fail closed: exact source-payment channel is required (#224/#219).
    // No bot_sessions or business-country fallback — prevents channel drift.
    logger.warn(`${logPrefix} Recurring offer CTA skipped — no exact transaction sender available`);
    return;
  }

  const phone = customerPhone.startsWith('+') ? customerPhone.slice(1) : customerPhone;
  const formattedAmount = formatCurrency(amount, countryCode);

  try {
    await sender.sendButtons({
      to: phone,
      body: `\u{1F504} Would you like to make this contribution recurring?\n\nAmount: ${formattedAmount}\nBusiness: ${businessName}`,
      buttons: [
        { id: `recurring_setup:${intentId}`, title: 'Set Up Recurring' },
        { id: `recurring_decline:${intentId}`, title: 'No Thanks' },
      ],
      messageCategory: 'marketing',
    });
    logger.info(`${logPrefix} Recurring offer CTA sent for intent ${intentId}`);
  } catch (sendErr) {
    logger.withContext({ op: 'recurring-offer.send-cta' })
      .error(`${logPrefix} recurring offer CTA send error: ${sendErr instanceof Error ? sendErr.message : String(sendErr)}`);
  }
}
