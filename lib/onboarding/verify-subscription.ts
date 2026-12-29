import { isSelfServiceCapabilityId } from '@/lib/capabilities/types';
import { channelOperationsEnabled, firstSharedAssignmentEnabled, CHANNEL_OPERATIONS_UNAVAILABLE, WHATSAPP_NUMBER_UNAVAILABLE } from '@/lib/channels/operation-admission';
import { NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { finalizeOnboarding } from '@/lib/onboarding/finalize';
import { allocateSharedChannelWithFallback, assignFirstSharedChannel } from '@/lib/onboarding/whatsapp-readiness';
import { PRICING_TIERS, type SubscriptionTier } from '@/lib/constants';
import type { CapabilityId } from '@/lib/capabilities/types';
import { initCapabilities } from '@/lib/capabilities/service';
import { logAdminAudit } from '@/lib/admin-audit';
import { billingPeriodEndFrom, ALL_BILLING_INTERVALS, type BillingInterval } from '@/lib/payments/billingInterval';
import type { SupabaseClient } from '@supabase/supabase-js';

/** Non-active states whose saved Paystack subscription code a new checkout replaces. */
const STALE_CODE_STATUSES = ['cancelled', 'expired', 'past_due'];

/**
 * Who a verification runs for. The browser route passes the signed-in user and their
 * cookie-scoped client. The Paystack webhook passes the owner named in the server-set charge
 * metadata and the service client; the owner check below still requires that user to own the
 * business, so the same authority decides both paths.
 */
export interface OnboardingVerifyActor {
  userId: string;
  ownerClient: SupabaseClient;
}

/**
 * The single server-side subscription verification and activation authority, shared by
 * `POST /api/onboarding/verify` (browser callback) and the Paystack `charge.success` webhook
 * (first paid charge). Moved unchanged from the verify route; only the caller identity is a
 * parameter. Re-verifies the reference with the provider, recomputes the plan price, records
 * one `subscription_payments` evidence row and activates through `activate_paid_subscription`.
 */
export async function runOnboardingVerify(
  actor: OnboardingVerifyActor,
  body: { reference?: string; business_id?: string; plan?: string; billing_interval?: string },
): Promise<NextResponse> {
  try {
    const supabase = actor.ownerClient;
    const user = { id: actor.userId };

    const { reference, business_id: bodyBusinessId, plan: bodyPlan, billing_interval: bodyBillingInterval } = body;

    let businessId: string | undefined;
    let plan: string | undefined;
    let billingInterval: BillingInterval = 'month';
    let amountSmallest = 0; // amount in smallest currency unit (kobo/cents)
    let gateway: string = 'none';
    let currency: string = 'NGN';
    let stripeSubscriptionId: string | undefined;
    let stripeCustomerId: string | undefined;
    // Paystack customer the verified charge belongs to: the renewal linking key (subscription.create
    // matches a platform subscription by it). Read only from Paystack's own verify response.
    let paystackCustomerCode: string | undefined;
    let stripePeriodStart: string | undefined;
    let stripePeriodEnd: string | undefined;
    let providerPeriodStart: string | undefined;
    let providerPeriodEnd: string | undefined;
    let providerPaymentTimestamp: string | undefined;

    // ── Stripe verification (checkout session IDs start with cs_) ──
    if (reference && reference.startsWith('cs_')) {
      const stripeKey = process.env.STRIPE_SECRET_KEY;
      if (!stripeKey) {
        return NextResponse.json(
          { message: 'Payment gateway not configured' },
          { status: 500 },
        );
      }

      const response = await fetch(
        `https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(reference)}`,
        {
          headers: { Authorization: `Bearer ${stripeKey}` },
          signal: AbortSignal.timeout(15000),
        },
      );

      const session = await response.json();

      if (session.error) {
        return NextResponse.json(
          { message: 'Invalid payment reference' },
          { status: 400 },
        );
      }

      if (session.payment_status !== 'paid') {
        return NextResponse.json(
          { message: 'Payment not yet confirmed', stripe_status: session.payment_status },
          { status: 402 },
        );
      }

      const metadata = session.metadata as Record<string, string> | undefined;
      // Require canonical subscription purpose type from server-created metadata
      if (metadata?.type !== 'whatsapp_subscription') {
        return NextResponse.json(
          { message: `Invalid or missing subscription type "${metadata?.type}" in payment metadata` },
          { status: 400 },
        );
      }
      businessId = metadata?.business_id;
      plan = metadata?.plan;
      if (!businessId || !plan) {
        return NextResponse.json(
          { message: 'Payment metadata missing business_id or plan. Contact support.' },
          { status: 400 },
        );
      }
      if (plan !== 'growth' && plan !== 'business') {
        return NextResponse.json(
          { message: `Invalid paid plan "${plan}" in payment metadata` },
          { status: 400 },
        );
      }
      // Billing interval comes from server-set, provider-held metadata (F18/S12 slice 5). Accept any
      // known interval; the amount recompute below is the authority for the interval the evidence carries.
      // An unknown/missing interval is refused. (The country gate is a subscribe-time control and is not
      // re-applied here, so a term bought while enabled still verifies if the config later changes.)
      const stripeInterval = metadata?.billing_interval;
      if (!(ALL_BILLING_INTERVALS as readonly string[]).includes(stripeInterval ?? '')) {
        return NextResponse.json(
          { message: `Invalid or missing billing interval "${stripeInterval}"` },
          { status: 400 },
        );
      }
      billingInterval = stripeInterval as BillingInterval;
      amountSmallest = session.amount_total;
      if (!amountSmallest || amountSmallest <= 0) {
        return NextResponse.json(
          { message: 'Invalid payment amount' },
          { status: 400 },
        );
      }
      gateway = 'stripe';
      if (!session.currency) {
        return NextResponse.json(
          { message: 'Payment currency not provided by payment gateway' },
          { status: 500 },
        );
      }
      currency = (session.currency as string).toUpperCase();

      // Capture provider payment timestamp (Stripe session.created is Unix seconds)
      if (session.created) {
        providerPaymentTimestamp = new Date(session.created * 1000).toISOString();
      }

      // Extract Stripe subscription and customer IDs (subscription mode)
      stripeSubscriptionId = session.subscription as string | undefined;
      stripeCustomerId = session.customer as string | undefined;

      // Fetch subscription period from Stripe
      if (stripeSubscriptionId) {
        try {
          const subResponse = await fetch(
            `https://api.stripe.com/v1/subscriptions/${encodeURIComponent(stripeSubscriptionId)}`,
            {
              headers: { Authorization: `Bearer ${stripeKey}` },
              signal: AbortSignal.timeout(15000),
            },
          );
          const subData = await subResponse.json();
          if (subData.current_period_start) {
            stripePeriodStart = new Date(subData.current_period_start * 1000).toISOString();
          }
          if (subData.current_period_end) {
            stripePeriodEnd = new Date(subData.current_period_end * 1000).toISOString();
          }
        } catch {
          // Non-fatal: derive from provider payment timestamp below
        }
      }

      // If Stripe subscription period not available, derive from checkout session.created
      if (!stripePeriodStart && session.created) {
        stripePeriodStart = new Date(session.created * 1000).toISOString();
        // Interval-correct term end (F18/S12 slice 5): month = +30 days as before, quarter/year = +3/+12
        // calendar months. Only reached when Stripe's own current_period_end is unavailable.
        stripePeriodEnd = billingPeriodEndFrom(new Date(session.created * 1000), billingInterval).toISOString();
      }
    }
    // ── Paystack verification ──
    else if (reference) {
      const paystackKey = process.env.PAYSTACK_SECRET_KEY;
      if (!paystackKey) {
        return NextResponse.json(
          { message: 'Payment gateway not configured' },
          { status: 500 },
        );
      }

      const response = await fetch(
        `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
        { headers: { Authorization: `Bearer ${paystackKey}` } },
      );

      const data = await response.json();

      if (data?.data?.status !== 'success') {
        return NextResponse.json(
          { message: 'Payment not yet confirmed', paystack_status: data?.data?.status },
          { status: 402 },
        );
      }

      const metadata = data.data.metadata as Record<string, string> | undefined;
      // Require canonical subscription purpose type from server-created metadata
      if (metadata?.type !== 'whatsapp_subscription') {
        return NextResponse.json(
          { message: `Invalid or missing subscription type "${metadata?.type}" in payment metadata` },
          { status: 400 },
        );
      }
      businessId = metadata?.business_id;
      plan = metadata?.plan;
      if (!businessId || !plan) {
        return NextResponse.json(
          { message: 'Payment metadata missing business_id or plan. Contact support.' },
          { status: 400 },
        );
      }
      if (plan !== 'growth' && plan !== 'business') {
        return NextResponse.json(
          { message: `Invalid paid plan "${plan}" in payment metadata` },
          { status: 400 },
        );
      }
      // Billing interval comes from server-set, provider-held metadata (F18/S12 slice 5). Accept any
      // known interval; the amount recompute below is the authority for the interval the evidence carries.
      // An unknown/missing interval is refused. (The country gate is a subscribe-time control and is not
      // re-applied here, so a term bought while enabled still verifies if the config later changes.)
      const paystackInterval = metadata?.billing_interval;
      if (!(ALL_BILLING_INTERVALS as readonly string[]).includes(paystackInterval ?? '')) {
        return NextResponse.json(
          { message: `Invalid or missing billing interval "${paystackInterval}"` },
          { status: 400 },
        );
      }
      billingInterval = paystackInterval as BillingInterval;
      amountSmallest = data.data.amount;
      if (!amountSmallest || amountSmallest <= 0) {
        return NextResponse.json(
          { message: 'Invalid payment amount' },
          { status: 400 },
        );
      }
      gateway = 'paystack';
      if (!data.data.currency) {
        return NextResponse.json(
          { message: 'Payment currency not provided by payment gateway' },
          { status: 500 },
        );
      }
      currency = (data.data.currency as string).toUpperCase();
      const verifiedCustomerCode = (data.data.customer as Record<string, unknown> | undefined)?.customer_code;
      paystackCustomerCode = typeof verifiedCustomerCode === 'string' && verifiedCustomerCode ? verifiedCustomerCode : undefined;

      // Capture provider payment timestamp and derive period — fail closed if missing
      const paidAt = data.data.paid_at as string | undefined;
      const createdAt = data.data.created_at as string | undefined;
      const paystackTs = paidAt || createdAt;
      if (!paystackTs) {
        return NextResponse.json(
          { message: 'Payment timestamp not available from provider' },
          { status: 500 },
        );
      }
      providerPaymentTimestamp = new Date(paystackTs).toISOString();
      providerPeriodStart = new Date(paystackTs).toISOString();
      // Interval-correct term end (F18/S12 slice 5): month = +30 days as before, quarter/year = +3/+12
      // calendar months. Paystack has no provider period for this charge, so the term is derived here.
      providerPeriodEnd = billingPeriodEndFrom(new Date(paystackTs), billingInterval).toISOString();
    }
    // ── Free tier (no payment required) ──
    else if (bodyBusinessId && bodyPlan) {
      if (bodyPlan !== 'free') {
        return NextResponse.json(
          { message: 'Payment reference required for paid plans' },
          { status: 402 },
        );
      }
      businessId = bodyBusinessId;
      plan = bodyPlan;
    }

    if (!businessId || !plan) {
      return NextResponse.json(
        { message: 'Missing business_id, plan, or payment reference' },
        { status: 400 },
      );
    }

    const { data: ownerCheck } = await supabase
      .from('businesses')
      .select('owner_id, subscription_tier, wa_method, assigned_channel_id')
      .eq('id', businessId)
      .single();

    if (!ownerCheck || ownerCheck.owner_id !== user.id) {
      return NextResponse.json(
        { message: 'Business not found or not owned by you' },
        { status: 403 },
      );
    }

    const service = createServiceClient();

    // Check the Paystack amount and currency against the server-side plan price
    // (same source as the subscribe route) before anything is written. The
    // subscription row is created from the payment only after this passes.
    // Server recompute is the amount authority for the interval the evidence carries (O4): recompute the
    // expected price and refuse if the ACTUAL charge doesn't match. Never trusts the metadata price-lock.
    // Paystack runs it for every interval (unchanged for month). Stripe month is left as-is — its session
    // is server-created, so the amount is already server-set (A11, byte-for-byte); Stripe non-month opts
    // in so the newly-accepted longer terms are governed by the recompute too.
    if (gateway === 'paystack' || billingInterval !== 'month') {
      const { resolveExpectedPlanPrice } = await import('@/lib/payments/subscription-expected-price');
      const expected = await resolveExpectedPlanPrice(service, businessId, plan, billingInterval);
      if (!expected.ok) {
        console.warn('[ONBOARDING-VERIFY] Plan price unavailable:', businessId, expected.reason);
        return NextResponse.json(
          { message: 'Plan pricing is unavailable. Please try again later.', recoverable: true },
          { status: 503 },
        );
      }
      if (currency !== expected.currency) {
        return NextResponse.json(
          { message: 'Payment currency does not match the plan currency. Contact support.', reason: 'currency_mismatch', recoverable: false },
          { status: 400 },
        );
      }
      if (amountSmallest !== expected.amountMinor) {
        return NextResponse.json(
          { message: 'Payment amount does not match the plan price. Contact support.', reason: 'amount_mismatch', recoverable: false },
          { status: 400 },
        );
      }
    }

    if (!channelOperationsEnabled() && (!ownerCheck.wa_method || ownerCheck.wa_method === 'shared') && !ownerCheck.assigned_channel_id) {
      if (!firstSharedAssignmentEnabled()) {
        return NextResponse.json(CHANNEL_OPERATIONS_UNAVAILABLE, { status: 503 });
      }
      // M507: a shared business with no number gets its country's first shared
      // number. The database function never replaces an existing assignment.
      const { data: firstAssignment, error: firstAssignmentError } = await assignFirstSharedChannel(createServiceClient(), businessId);
      if (firstAssignmentError || !firstAssignment?.allocated) {
        console.warn('[ONBOARDING-VERIFY] First shared number assignment failed:', businessId,
          firstAssignmentError?.message || firstAssignment?.reason || 'unknown');
        return NextResponse.json(WHATSAPP_NUMBER_UNAVAILABLE, { status: 503 });
      }
    }

    // ── Setup-complete gate: BEFORE any subscription/activation mutation ──
    // 1. Load configured capability rows from DB (trusted, not request-supplied)
    const { data: capRows, error: capCheckError } = await service
      .from('business_capabilities')
      .select('capability, is_enabled')
      .eq('business_id', businessId);

    if (capCheckError) {
      return NextResponse.json(
        { status: 'error', message: 'Setup verification failed. Please try again.', recoverable: true },
        { status: 500 },
      );
    }

    if (!capRows?.some(row => row.is_enabled && isSelfServiceCapabilityId(row.capability))) {
      return NextResponse.json(
        { status: 'error', message: 'Business setup incomplete. Please complete capability configuration first.', recoverable: true, businessId },
        { status: 400 },
      );
    }

    // 2. Derive trusted capability IDs from DB rows (never from request)
    const trustedCapabilities = capRows
      .filter(r => r.is_enabled && isSelfServiceCapabilityId(r.capability))
      .map(r => r.capability as CapabilityId);

    // 3. Run required finalization (idempotent — safe to retry)
    try {
      await finalizeOnboarding(service, {
        businessId,
        userId: user.id,
        capabilities: trustedCapabilities,
      });
    } catch (err) {
      return NextResponse.json(
        { status: 'error', message: 'Setup finalization failed. Please try again.', recoverable: true, businessId },
        { status: 500 },
      );
    }

    // ── Setup verified. Proceed with subscription/activation. ──

    // For paid plans, plan was already validated as 'growth' | 'business' above
    // For free plans, plan is 'free' — validated by the free-tier branch
    const tier = PRICING_TIERS[plan as SubscriptionTier];
    if (!tier) {
      return NextResponse.json(
        { message: `Unknown plan "${plan}"` },
        { status: 400 },
      );
    }
    // Annual billing rejected above; monthly is the only valid interval for #263
    const periodEnd = new Date();
    periodEnd.setDate(periodEnd.getDate() + 30);

    // Determine action: upgrade vs renewal
    const previousTier = ownerCheck.subscription_tier || 'free';
    const action = previousTier === plan ? 'renewal' : 'upgrade';

    // ── Subscription: one per business ──
    // For paid plans: check if subscription already exists.
    //   If active: ZERO pre-authority mutation. Require incoming plan matches
    //   existing plan (replay only, no upgrade/downgrade in #263). Reuse the
    //   existing subscription ID. Provider identity updates happen only after
    //   successful activation.
    //   If not active / no subscription: upsert as 'pending'.
    // For free plans: upsert as 'active'.

    let subscription: { id: string } | null = null;
    let existingSubIsActive = false;

    if (plan !== 'free') {
      // Fail closed: subscription lookup errors must not be ignored
      const { data: existingSub, error: existingSubError } = await service
        .from('subscriptions')
        .select('id, status, plan')
        .eq('business_id', businessId)
        .single();

      if (existingSubError && existingSubError.code !== 'PGRST116') {
        // PGRST116 = "no rows" (expected for first onboarding). Any other error is a real failure.
        console.warn('[ONBOARDING-VERIFY] Subscription lookup error:', existingSubError);
        return NextResponse.json(
          { message: 'Subscription verification failed. Please try again.', recoverable: true },
          { status: 500 },
        );
      }

      if (existingSub && existingSub.status === 'active') {
        // Active subscription exists — ZERO pre-authority mutation.
        // Require plan match (replay/renewal only, no upgrade/downgrade in #263).
        if (existingSub.plan !== plan) {
          return NextResponse.json(
            { message: `Plan change from ${existingSub.plan} to ${plan} is not supported during re-verification. Contact support.`, recoverable: false },
            { status: 400 },
          );
        }
        // Reuse existing subscription ID. No row mutation before evidence/RPC.
        subscription = { id: existingSub.id };
        existingSubIsActive = true;
      } else {
        // No subscription or not active — upsert as pending
        const upsertData: Record<string, unknown> = {
          business_id: businessId,
          plan,
          status: 'pending',
          amount: amountSmallest ? Math.round(amountSmallest / 100) : (tier.price ?? 0),
          gateway: gateway !== 'none' ? gateway : null,
          currency,
          current_period_start: stripePeriodStart || providerPeriodStart || providerPaymentTimestamp || undefined,
          current_period_end: stripePeriodEnd || providerPeriodEnd || undefined,
        };
        if (gateway === 'stripe') {
          upsertData.paystack_subscription_code = null;
          upsertData.paystack_customer_code = null;
          upsertData.stripe_subscription_id = stripeSubscriptionId || null;
          upsertData.stripe_customer_id = stripeCustomerId || null;
          upsertData.billing_interval = billingInterval;
        } else if (gateway === 'paystack') {
          upsertData.stripe_subscription_id = null;
          upsertData.stripe_customer_id = null;
          upsertData.billing_interval = billingInterval;
          if (paystackCustomerCode) upsertData.paystack_customer_code = paystackCustomerCode;
          // A new checkout starts a new Paystack subscription, so a cancelled, expired or past_due row's
          // old subscription code is stale and would stop subscription.create linking the new one
          // (past_due reaches here too: the subscribe route does not block it). Clear it only while the
          // row is still in one of those states (a conditional write; subscription.create links only
          // active rows, so a link a concurrent activation has just made is never wiped).
          if (existingSub && STALE_CODE_STATUSES.includes(existingSub.status)) {
            const { error: staleCodeErr } = await service.from('subscriptions')
              .update({ paystack_subscription_code: null })
              .eq('id', existingSub.id)
              .in('status', STALE_CODE_STATUSES);
            if (staleCodeErr) {
              console.warn('[ONBOARDING-VERIFY] Stale Paystack subscription code clear failed:', staleCodeErr);
              return NextResponse.json(
                { message: 'Subscription creation failed. Please try again.', recoverable: true },
                { status: 500 },
              );
            }
          }
        }
        // Insert the pending row, or refresh an existing row that is still not active. A concurrent
        // run (browser verify and webhook) may have activated the row since it was read above; that
        // row is never written back to pending. It is then treated as the active-replay case.
        const { data: insertResult, error: insertError } = await service.from('subscriptions').upsert(
          upsertData,
          { onConflict: 'business_id', ignoreDuplicates: true },
        ).select('id').maybeSingle();
        let upsertResult: { id: string } | null = insertResult;
        let subscriptionUpsertError = insertError;
        if (!insertError && !insertResult) {
          const refresh: Record<string, unknown> = { ...upsertData };
          delete refresh.business_id;
          const updated = await service.from('subscriptions')
            .update(refresh)
            .eq('business_id', businessId)
            .neq('status', 'active')
            .select('id')
            .maybeSingle();
          upsertResult = updated.data;
          subscriptionUpsertError = updated.error;
          if (!updated.error && !updated.data) {
            const active = await service.from('subscriptions')
              .select('id, plan')
              .eq('business_id', businessId)
              .eq('status', 'active')
              .single();
            subscriptionUpsertError = active.error;
            if (active.data && active.data.plan !== plan) {
              return NextResponse.json(
                { message: `Plan change from ${active.data.plan} to ${plan} is not supported during re-verification. Contact support.`, recoverable: false },
                { status: 400 },
              );
            }
            upsertResult = active.data ? { id: active.data.id } : null;
            existingSubIsActive = !!active.data;
          }
        }

        if (subscriptionUpsertError || !upsertResult) {
          console.warn('[ONBOARDING-VERIFY] Subscription upsert error:', subscriptionUpsertError);
          return NextResponse.json(
            { message: 'Subscription creation failed. Please try again.', recoverable: true },
            { status: 500 },
          );
        }
        subscription = upsertResult;
      }
    } else {
      // Free tier: upsert as active, clear gateway codes
      const upsertData: Record<string, unknown> = {
        business_id: businessId,
        plan,
        status: 'active',
        amount: tier.price ?? 0,
        gateway: null,
        currency,
        current_period_start: new Date().toISOString(),
        current_period_end: periodEnd.toISOString(),
        paystack_subscription_code: null,
        paystack_customer_code: null,
        stripe_subscription_id: null,
        stripe_customer_id: null,
        // A free plan has no billing cadence. This upsert keys on business_id, so without this a
        // business that previously held a paid quarter/year subscription would keep that stale
        // billing_interval on its now-free row; reset it to the 'month' default.
        billing_interval: 'month',
      };

      const { data: upsertResult, error: subscriptionUpsertError } = await service.from('subscriptions').upsert(
        upsertData,
        { onConflict: 'business_id' },
      ).select('id').single();

      if (subscriptionUpsertError) {
        console.warn('[ONBOARDING-VERIFY] Subscription upsert error:', subscriptionUpsertError);
        return NextResponse.json(
          { message: 'Subscription creation failed. Please try again.', recoverable: true },
          { status: 500 },
        );
      }
      subscription = upsertResult;
    }

    // Record subscription payment (only for paid plans)
    let paymentEvidenceId: string | null = null;
    if (plan !== 'free' && gateway !== 'none') {
      // Fail closed: provider payment timestamp is mandatory
      if (!providerPaymentTimestamp) {
        console.warn('[ONBOARDING-VERIFY] No provider payment timestamp available');
        return NextResponse.json(
          { message: 'Payment timestamp verification failed. Please contact support.', recoverable: true },
          { status: 500 },
        );
      }

      // Resolve effective config version at provider payment time (not wall-clock)
      const { data: configVersion } = await service
        .from('platform_config_versions')
        .select('id')
        .lte('effective_from', providerPaymentTimestamp)
        .order('effective_from', { ascending: false })
        .limit(1)
        .single();

      if (!configVersion) {
        console.warn('[ONBOARDING-VERIFY] No config version found at provider payment time:', providerPaymentTimestamp);
        return NextResponse.json(
          { message: 'Platform configuration not available. Please contact support.', recoverable: true },
          { status: 500 },
        );
      }

      // Derive period from provider evidence — never from wall-clock
      const computedPeriodStart = stripePeriodStart || providerPeriodStart;
      const computedPeriodEnd = stripePeriodEnd || providerPeriodEnd;
      if (!computedPeriodStart || !computedPeriodEnd) {
        console.warn('[ONBOARDING-VERIFY] Cannot derive period from provider evidence');
        return NextResponse.json(
          { message: 'Payment period verification failed. Please contact support.', recoverable: true },
          { status: 500 },
        );
      }

      const { data: paymentEvidence, error: paymentInsertError } = await service.from('subscription_payments').insert({
        business_id: businessId,
        subscription_id: subscription?.id || null,
        amount: amountSmallest,
        currency,
        gateway,
        gateway_reference: reference,
        plan,
        action,
        status: 'success',
        config_version_id: configVersion.id,
        provider_reference: reference,
        period_start: computedPeriodStart,
        period_end: computedPeriodEnd,
        billing_interval: billingInterval,
      }).select('id').single();

      if (paymentInsertError) {
        // Same-payment replay: if insert fails due to unique constraint
        // (uq_subscription_payment_period_success), look up the existing evidence
        // and use it for idempotent activation via the RPC's idempotency path.
        const isDuplicate = paymentInsertError.code === '23505'
          || paymentInsertError.message?.includes('duplicate')
          || paymentInsertError.message?.includes('unique');

        if (isDuplicate && subscription?.id) {
          const { data: existingEvidence } = await service
            .from('subscription_payments')
            .select('id')
            .eq('subscription_id', subscription.id)
            .eq('provider_reference', reference)
            .eq('gateway', gateway)
            .eq('status', 'success')
            .single();

          if (existingEvidence) {
            paymentEvidenceId = existingEvidence.id;
          } else {
            console.warn('[ONBOARDING-VERIFY] Duplicate evidence but lookup failed:', paymentInsertError);
            return NextResponse.json(
              { message: 'Payment recording failed. Please contact support.', recoverable: true },
              { status: 500 },
            );
          }
        } else {
          console.warn('[ONBOARDING-VERIFY] Payment evidence insert error:', paymentInsertError);
          return NextResponse.json(
            { message: 'Payment recording failed. Please contact support.', recoverable: true },
            { status: 500 },
          );
        }
      } else {
        paymentEvidenceId = paymentEvidence?.id || null;
      }
    }

    // #682: Track messaging allowance state across paid activation for the response.
    let allowanceStatus: 'granted' | 'reconciled' | 'recovery_failed' | 'not_applicable' = 'not_applicable';

    if (plan !== 'free' && subscription?.id && paymentEvidenceId) {
      // Paid path: atomic activation via RPC — sets subscription active + business tier + allowance
      const { data: activationResult, error: activationError } = await service.rpc(
        'activate_paid_subscription',
        { p_payment_id: paymentEvidenceId },
      );

      if (activationError) {
        console.warn('[ONBOARDING-VERIFY] Paid activation RPC error:', activationError);
        return NextResponse.json(
          { message: 'Subscription activation failed. Please contact support.', recoverable: true },
          { status: 500 },
        );
      }

      if (!activationResult || activationResult.activated !== true) {
        console.warn('[ONBOARDING-VERIFY] Paid activation not confirmed:', activationResult);
        return NextResponse.json(
          { message: `Subscription activation rejected: ${activationResult?.reason || 'null_result'}`, recoverable: true },
          { status: 400 },
        );
      }

      // #682: Structured warning when activation succeeds but allowance grant was skipped.
      // The RPC checks channel readiness against the business status snapshot at RPC time.
      // For shared-channel businesses, status may still be 'pending' at that point,
      // causing allowance_granted: false with reason 'channel_not_ready'.
      if (activationResult.activated === true && activationResult.allowance_granted === false) {
        console.warn('[ONBOARDING-VERIFY] Activation succeeded but allowance not granted:', {
          businessId,
          reason: activationResult.reason,
          plan,
        });
      }

      // Paid onboarding completion: transition business to active after proven
      // activation authority. Matches free path behavior (line ~600).
      // Payment/subscription evidence is already committed and will not be
      // rolled back. The existing idempotent verify/RPC replay converges on retry.
      //
      // #682: Use .select() to verify the update affected a row. A zero-row
      // result with no error means the CAS guard (status='pending') didn't match —
      // either an idempotent replay (already active) or an unexpected state.
      const { data: statusUpdateRows, error: paidStatusErr } = await service
        .from('businesses')
        .update({ status: 'active' })
        .eq('id', businessId)
        .eq('status', 'pending')
        .select('id, status');
      if (paidStatusErr) {
        console.warn('[ONBOARDING-VERIFY] Paid business status update failed (retryable):', paidStatusErr);
        return NextResponse.json(
          { message: 'Business activation failed after payment. Please retry verification.', recoverable: true },
          { status: 500 },
        );
      }

      // #682: Determine whether the status transition actually happened.
      // statusUpdateRows is empty when the CAS guard didn't match (business
      // was not 'pending' — most likely already 'active' from a prior attempt).
      const statusTransitioned = Array.isArray(statusUpdateRows) && statusUpdateRows.length > 0;
      if (!statusTransitioned) {
        // Verify the business is actually active before proceeding.
        const { data: currentBiz } = await service
          .from('businesses')
          .select('status')
          .eq('id', businessId)
          .maybeSingle();
        if (currentBiz?.status !== 'active') {
          console.warn('[ONBOARDING-VERIFY] Business status not active after paid activation:', {
            businessId,
            currentStatus: currentBiz?.status,
          });
          return NextResponse.json(
            { message: 'Business is not in expected state after activation. Please retry.', recoverable: true },
            { status: 500 },
          );
        }
        // Idempotent replay: business was already active.
      }

      // #682: Post-activation allowance recovery.
      // If the initial activation skipped the allowance grant (e.g., channel_not_ready
      // because business was still 'pending'), attempt reconciliation now that the
      // business is confirmed active. reconcile_paid_allowance re-checks channel
      // readiness against the current business state and is fully idempotent via source_ref.
      if (activationResult.allowance_granted === true) {
        allowanceStatus = 'granted';
      } else if (activationResult.allowance_granted === false) {
        try {
          const { data: reconcileResult, error: reconcileErr } = await service.rpc(
            'reconcile_paid_allowance',
            { p_business_id: businessId },
          );
          if (reconcileErr) {
            allowanceStatus = 'recovery_failed';
            console.warn('[ONBOARDING-VERIFY] Post-activation allowance reconciliation failed:', {
              businessId,
              error: reconcileErr.message,
            });
          } else if (!reconcileResult || reconcileResult.reconciled !== true) {
            allowanceStatus = 'recovery_failed';
            console.warn('[ONBOARDING-VERIFY] Post-activation allowance not reconciled:', {
              businessId,
              reason: reconcileResult?.reason,
            });
          } else {
            allowanceStatus = 'reconciled';
            console.log('[ONBOARDING-VERIFY] Post-activation allowance reconciled:', {
              businessId,
              idempotent: reconcileResult.idempotent || false,
            });
          }
        } catch (reconcileErr) {
          allowanceStatus = 'recovery_failed';
          console.warn('[ONBOARDING-VERIFY] Post-activation allowance reconciliation exception:', reconcileErr);
        }
      }

      // Post-authority provider identity update (only after successful activation)
      // For active-subscription replay, this is the only point where provider IDs change.
      if (existingSubIsActive && subscription?.id) {
        const postAuthUpdate: Record<string, unknown> = {};
        if (gateway === 'stripe') {
          if (stripeSubscriptionId) postAuthUpdate.stripe_subscription_id = stripeSubscriptionId;
          if (stripeCustomerId) postAuthUpdate.stripe_customer_id = stripeCustomerId;
        }
        if (gateway === 'paystack' && paystackCustomerCode) {
          postAuthUpdate.paystack_customer_code = paystackCustomerCode;
        }
        if (Object.keys(postAuthUpdate).length > 0) {
          const { error: postAuthErr } = await service.from('subscriptions').update(postAuthUpdate).eq('id', subscription.id);
          if (postAuthErr) {
            // Fail retryable: exact-evidence/RPC replay is idempotent, so retry converges.
            // If this write fails silently, Stripe or Paystack renewal correlation can break.
            console.warn('[ONBOARDING-VERIFY] Post-activation provider update failed:', postAuthErr);
            return NextResponse.json(
              { message: 'Provider identity update failed. Please retry verification.', recoverable: true },
              { status: 500 },
            );
          }
        }
      }
    } else if (plan === 'free') {
      // Update business status and tier first — trial RPC requires status = 'active'
      const { error: bizUpdateError } = await service
        .from('businesses')
        .update({
          status: 'active',
          subscription_tier: plan,
        })
        .eq('id', businessId);

      // If activation was blocked by shared-channel requirement, attempt self-healing once
      let selfHealed = false;
      if (bizUpdateError) {
        try {
          const { data: pendingBiz } = await service
            .from('businesses')
            .select('country_code, wa_method, assigned_channel_id')
            .eq('id', businessId)
            .maybeSingle();

          if (pendingBiz && (!pendingBiz.wa_method || pendingBiz.wa_method === 'shared') && !pendingBiz.assigned_channel_id) {
            const { data: healed } = await allocateSharedChannelWithFallback(
              service,
              businessId,
              pendingBiz.country_code,
              { repairStaleSharedChannel: true },
            );
            if (healed?.allocated) {
              // Verify the assigned channel is connection-ready before activating.
              // M430 checks is_active but not connection_status.
              const { data: healedBiz } = await service
                .from('businesses')
                .select('assigned_channel_id')
                .eq('id', businessId)
                .maybeSingle();
              let channelReady = false;
              if (healedBiz?.assigned_channel_id) {
                const { data: healedCh } = await service
                  .from('whatsapp_channels')
                  .select('connection_status')
                  .eq('id', healedBiz.assigned_channel_id)
                  .eq('is_active', true)
                  .eq('connection_status', 'active')
                  .maybeSingle();
                channelReady = !!healedCh;
              }
              if (!channelReady) {
                console.warn('[ONBOARDING-VERIFY] Self-healed channel not connection-ready:', businessId);
                // Do not activate — channel was allocated but isn't ready
              } else {
                const retry = await service
                  .from('businesses')
                  .update({
                    status: 'active',
                    subscription_tier: plan,
                  })
                  .eq('id', businessId);
                if (retry.error) {
                  console.warn('[ONBOARDING-VERIFY] Free business status update retry failed (retryable):', retry.error);
                  return NextResponse.json(
                    {
                      status: 'error',
                      message: 'Business activation failed because WhatsApp channel routing is not yet ready. Please retry or contact support.',
                      recoverable: true,
                    },
                    { status: 500 },
                  );
                }
                selfHealed = true;
              }
            }
          }
        } catch (healErr) {
          console.warn('[ONBOARDING-VERIFY] Shared channel self‑heal attempt failed:', healErr);
        }
      }

      if (bizUpdateError && !selfHealed) {
        console.warn('[ONBOARDING-VERIFY] Free business status update failed (retryable):', bizUpdateError);
        return NextResponse.json(
          {
            status: 'error',
            message: 'Business activation failed because WhatsApp channel routing is not yet ready. Please retry or contact support.',
            recoverable: true,
          },
          { status: 500 },
        );
      }

      // Trial activation after business is active — RPC requires status = 'active'.
      // A failed trial grant must not block free-tier activation (the business is
      // still usable), but the result must be inspected so missing config or
      // financial-integrity failures are surfaced rather than silently swallowed.
      try {
        const { data: trialResult, error: trialRpcError } = await service.rpc('activate_trial_if_eligible', { p_business_id: businessId });
        if (trialRpcError) {
          console.warn('[ONBOARDING-VERIFY] Trial activation RPC error (non-fatal):', trialRpcError);
        } else if (trialResult && trialResult.activated !== true) {
          console.warn('[ONBOARDING-VERIFY] Trial not activated (non-fatal):', trialResult.reason || 'unknown');
        }
      } catch (trialErr) {
        console.warn('[ONBOARDING-VERIFY] Trial activation transport error (non-fatal):', trialErr);
      }
    }

    const { data: business } = await service
      .from('businesses')
      .select('bot_code, slug')
      .eq('id', businessId)
      .single();

    // Admin-assisted onboarding converges here, after the canonical payment/free
    // entitlement authority has activated the exact owned business. Dedicated or
    // coexistence requests remain customer-action-required until Meta authorization.
    try {
      const { data: assisted } = await service.from('admin_onboarding_invites')
        .select('id, created_by_admin_id, whatsapp_method, status, intended_plan, metadata')
        .eq('business_id', businessId).eq('target_user_id', user.id)
        .eq('status', 'customer_action_required').maybeSingle();
      const requestedCapabilities = ((assisted?.metadata as { input?: { capabilities?: CapabilityId[] } } | null)?.input?.capabilities || []).filter(isSelfServiceCapabilityId);
      if (assisted?.intended_plan === plan && requestedCapabilities.length > 0) {
        const { data: activatedBusiness } = await service.from('businesses').select('category, status, subscription_tier').eq('id', businessId).single();
        if (activatedBusiness?.status === 'active' && activatedBusiness.subscription_tier === plan) {
          await initCapabilities(service, businessId, activatedBusiness.category, requestedCapabilities);
        }
      }
      if (assisted?.whatsapp_method === 'shared') {
        const activatedAt = new Date().toISOString();
        const { data: completed } = await service.from('admin_onboarding_invites')
          .update({ status: 'active', activated_at: activatedAt, last_error: null })
          .eq('id', assisted.id).eq('status', 'customer_action_required').select('id').maybeSingle();
        if (completed) {
          const { error: assistedAuditError } = await logAdminAudit({
            actorId: assisted.created_by_admin_id,
            action: 'admin_onboarding_activated',
            entityType: 'admin_onboarding',
            entityId: assisted.id,
            details: { target_user_id: user.id, business_id: businessId, plan, completed_by_customer: true },
          });
          if (assistedAuditError) {
            await service.from('admin_onboarding_invites').update({ status: 'customer_action_required', activated_at: null, last_error: 'Completion audit failed' }).eq('id', assisted.id).eq('status', 'active');
            return NextResponse.json({ message: 'Activation completed, but onboarding audit failed. Contact support.', recoverable: true }, { status: 500 });
          }
        }
      }
    } catch (assistedError) {
      // Completion tracking is ancillary to the canonical activation authority.
      // A missing migration during a rolling deploy must not break public signup.
      console.warn('[ONBOARDING-VERIFY] Assisted onboarding status sync deferred:', assistedError);
    }

    return NextResponse.json({
      status: 'success',
      business_id: businessId,
      plan,
      bot_code: business?.bot_code,
      slug: business?.slug,
      // #682: Expose messaging allowance state so callers can distinguish
      // full readiness from activation-without-messaging-credit.
      messaging_allowance_status: allowanceStatus,
    });
  } catch (error) {
    return NextResponse.json(
      { message: 'Something went wrong' },
      { status: 500 },
    );
  }
}
