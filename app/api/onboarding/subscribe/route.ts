import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { formatCurrency, type SubscriptionTier, type CountryCode } from '@/lib/constants';
import { resolveCountryPlanPrice, resolveProviderPlanRef, type CountryPlanPriceEntry } from '@/lib/payments/planPrice';
import { isIntervalEnabled, type BillingInterval } from '@/lib/payments/billingInterval';
import { resolveExpectedPlanPrice } from '@/lib/payments/subscription-expected-price';
import { loadPlatformSettings } from '@/lib/platformSettings';

const VALID_PLANS: SubscriptionTier[] = ['growth', 'business'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function POST(request: NextRequest) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json({ message: 'Unauthorized' }, { status: 401 });
    }

    let { business_id, plan, callback, billing_interval = 'month' } = await request.json();
    if (callback !== undefined && (!callback.startsWith('/') || callback.startsWith('//'))) callback = '/dashboard';

    if (!business_id || !plan) {
      return NextResponse.json(
        { message: 'Missing business_id or plan' },
        { status: 400 },
      );
    }

    if (!VALID_PLANS.includes(plan)) {
      return NextResponse.json(
        { message: 'Invalid plan. Must be growth or business.' },
        { status: 400 },
      );
    }

    // Billing-interval gate (F18/S12 slice 5, M705) is applied below, once the business country and the
    // per-country interval config are loaded — 'month' is always allowed; a non-month interval only where
    // the country enables it. Unknown intervals are refused there too.

    const { data: business } = await supabase
      .from('businesses')
      .select('id, owner_id, country_code')
      .eq('id', business_id)
      .single();

    if (!business || business.owner_id !== user.id) {
      return NextResponse.json(
        { message: 'Business not found or not owned by you' },
        { status: 403 },
      );
    }

    if (!business.country_code) {
      return NextResponse.json({ message: 'Business country code is required' }, { status: 400 });
    }
    const countryCode = business.country_code as CountryCode;

    // Canonical gateway resolution — single authority (#493 B3)
    const service = createServiceClient();
    const { resolveBusinessGateway } = await import('@/lib/payments/gateway-resolver');
    const gatewayResult = await resolveBusinessGateway(service, business_id);
    if (!gatewayResult.gateway) {
      return NextResponse.json(
        { message: 'Payment gateway not configured for this region.' },
        { status: 503 },
      );
    }
    const gateway = gatewayResult.gateway;
    const currency = gatewayResult.currency;

    // Regional tier pricing — separate from gateway resolution
    const { data: countryRow, error: countryError } = await service
      .from('countries')
      .select('pricing')
      .eq('code', countryCode)
      .eq('is_active', true)
      .single();

    if (countryError || !countryRow?.pricing || !isRecord(countryRow.pricing)) {
      return NextResponse.json(
        { message: 'Regional pricing is unavailable. Please try again later.' },
        { status: 503 },
      );
    }

    const tierPricing = countryRow.pricing[plan as string];

    if (!isRecord(tierPricing) || typeof tierPricing.price !== 'number' || tierPricing.price <= 0) {
      return NextResponse.json(
        { message: 'Plan pricing is unavailable for this region.' },
        { status: 503 },
      );
    }

    // F1 (M691): a per-country plan-price override wins when set, replacing both the price and —
    // because Paystack takes the charge amount from the plan code — the provider plan refs. Inert by
    // default: null unless a country_plan_price value is set, then today's countries.pricing applies.
    const settings = await loadPlatformSettings({ useServiceClient: true });
    const planOverride = resolveCountryPlanPrice(settings.country_plan_price, countryCode, plan as string);
    const monthlyPrice = planOverride ? planOverride.price : tierPricing.price;

    const { data: profile } = await supabase
      .from('profiles')
      .select('email, phone')
      .eq('id', user.id)
      .single();

    const email = profile?.email || `${(profile?.phone || user.id).replace('+', '')}@whatsapp.waaiio.com`;
    const appUrl = (process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com').trim();
    const callbackUrl = callback
      ? `${appUrl}${callback}`
      : `${appUrl}/get-started?step=success&business_id=${business_id}`;

    // Provider-neutral plan ref resolution. F1 (M691): an override's refs win so the Paystack plan
    // code matches the overridden amount; absent → today's countries.pricing refs.
    const providerRefs = (planOverride?.provider_plan_refs
      ?? (tierPricing as Record<string, unknown>).provider_plan_refs) as Record<string, string> | undefined;

    // Billing-interval gate (F18/S12 slice 5, M705): 'month' always allowed; a non-month interval only
    // where the business's country enables it. An unknown interval is refused here too.
    if (!isIntervalEnabled(settings.country_intervals, countryCode, billing_interval)) {
      return NextResponse.json(
        { message: 'Only monthly billing is currently supported.' },
        { status: 400 },
      );
    }

    // The plan-price entry that carries per-interval provider codes (M707): an override wins, else the
    // country's pricing entry. resolveProviderPlanRef reads provider_plan_refs_by_interval from it.
    const priceEntry: CountryPlanPriceEntry = planOverride ?? {
      price: monthlyPrice,
      provider_plan_refs: providerRefs,
      provider_plan_refs_by_interval:
        (tierPricing as Record<string, unknown>).provider_plan_refs_by_interval as
          CountryPlanPriceEntry['provider_plan_refs_by_interval'],
    };

    // For a non-month term the charge amount is the server-recomputed interval-correct expected price
    // (resolveExpectedPlanPrice — the same authority verify re-checks against). Month keeps its existing
    // monthly amount untouched. This amount is also recorded in provider metadata as a price-lock record;
    // it is never the sole trusted amount — verify and the webhooks recompute and compare (O4).
    let intervalAmountMinor: number | null = null;
    if (billing_interval !== 'month') {
      const expected = await resolveExpectedPlanPrice(service, business_id, plan, billing_interval as BillingInterval);
      if (!expected.ok) {
        return NextResponse.json(
          { message: 'Plan pricing is unavailable for this region.' },
          { status: 503 },
        );
      }
      intervalAmountMinor = expected.amountMinor;
    }

    // Paystack path
    if (gateway === 'paystack') {
      const paystackKey = process.env.PAYSTACK_SECRET_KEY;
      // Month keeps the legacy flat resolution (with the paystack_plan_code fallback) untouched; a
      // non-month term requires a per-interval plan code (M707) — absent → refuse, which keeps
      // quarterly/annual off until per-interval codes are configured.
      const rawPlanCode = billing_interval === 'month'
        ? (providerRefs?.paystack || (tierPricing as Record<string, unknown>).paystack_plan_code as string | undefined)
        : resolveProviderPlanRef(priceEntry, billing_interval as BillingInterval, 'paystack');

      if (!paystackKey) {
        return NextResponse.json({ message: 'Payment gateway not configured' }, { status: 500 });
      }
      if (typeof rawPlanCode !== 'string' || rawPlanCode.trim().length === 0) {
        return NextResponse.json(
          { message: 'Subscription plan is not configured for this region.' },
          { status: 503 },
        );
      }
      const pageSlug = rawPlanCode.trim();

      // kobo/pesewa. Month: the existing monthly amount, byte-for-byte. Non-month: the interval-correct
      // expected amount (Paystack charges from the plan code, so this is also the recorded price-lock).
      const amount = billing_interval === 'month' ? monthlyPrice * 100 : intervalAmountMinor!;

      const payload: Record<string, unknown> = {
        email,
        amount,
        currency,
        plan: pageSlug,
        callback_url: callbackUrl,
        metadata: {
          business_id,
          plan,
          billing_interval,
          expected_amount_minor: amount,
          type: 'whatsapp_subscription',
          user_id: user.id,
        },
      };

      const response = await fetch('https://api.paystack.co/transaction/initialize', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${paystackKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });

      const data = await response.json();

      if (!data.status) {
        return NextResponse.json(
          { message: 'Failed to initialize payment', error: data.message },
          { status: 500 },
        );
      }

      return NextResponse.json({
        authorization_url: data.data.authorization_url,
        reference: data.data.reference,
      });
    }

    // Flutterwave path — durable intent + idempotent provider initialization
    if (gateway === 'flutterwave') {
      const flutterwaveKey = process.env.FLUTTERWAVE_SECRET_KEY;
      // Month keeps the flat ref untouched; a non-month term resolves the per-interval code (M707), which
      // is null until a Flutterwave country is configured → the "plan is not configured" refusal below
      // fires for the right reason. Flutterwave's durable-intent machinery stays month-only this slice
      // (known-gap: Flutterwave cadence is deferred to the slice where a Flutterwave country needs it),
      // so no non-month charge ever reaches the monthly amount/preflight/claim path below.
      const planRef = billing_interval === 'month'
        ? providerRefs?.flutterwave
        : resolveProviderPlanRef(priceEntry, billing_interval as BillingInterval, 'flutterwave');

      if (!flutterwaveKey) {
        return NextResponse.json({ message: 'Payment gateway not configured' }, { status: 500 });
      }
      if (typeof planRef !== 'string' || planRef.trim().length === 0) {
        return NextResponse.json(
          { message: 'Subscription plan is not configured for this region.' },
          { status: 503 },
        );
      }

      // Get current config version for CAS — service-role-accessible helper (M378)
      const { data: configVersionId, error: configErr } = await service.rpc('get_effective_config_version_id');
      if (configErr || !configVersionId) {
        return NextResponse.json({ message: 'Configuration unavailable' }, { status: 503 });
      }

      // Provider preflight: verify plan exists, active, currency/amount/cadence match (Phase 2)
      const { verifyFlutterwavePlan } = await import('@/lib/payments/provider-preflight');
      const preflight = await verifyFlutterwavePlan({
        planId: planRef.trim(),
        expectedCurrency: currency,
        expectedAmountMajor: monthlyPrice,
        flutterwaveKey,
      });
      if (!preflight.ok) {
        return NextResponse.json(
          { message: 'Subscription plan validation failed. Please try again later.', reason: preflight.reason },
          { status: 503 },
        );
      }

      // Atomic DB claim
      const { data: claim, error: claimErr } = await service.rpc('claim_checkout_initialization', {
        p_business_id: business_id,
        p_plan: plan,
        p_gateway: 'flutterwave',
        p_currency: currency,
        p_amount: monthlyPrice,
        p_provider_plan_ref: planRef.trim(),
        p_config_version_id: configVersionId,
        p_subscriber_email: email,
        p_session_duration: 30,
        p_actor_id: user.id,
      });

      if (claimErr) {
        return NextResponse.json({ message: 'Checkout initialization failed' }, { status: 500 });
      }

      const claimRow = (claim as Record<string, unknown>[])?.[0];
      if (!claimRow) {
        return NextResponse.json({ message: 'Checkout initialization failed' }, { status: 500 });
      }

      // Reuse existing checkout if available
      if (!claimRow.is_claimed && claimRow.provider_checkout_url) {
        return NextResponse.json({
          authorization_url: claimRow.provider_checkout_url as string,
          reference: claimRow.idempotency_key as string,
        });
      }

      // Timeout boundary elapsed — verify original provider state via bounded discovery + exact-ID verify
      if (claimRow.needs_provider_verification) {
        // Look up intent created_at for deterministic recovery window
        const { data: intentRow, error: intentErr } = await service
          .from('subscription_checkout_intents')
          .select('created_at')
          .eq('id', claimRow.intent_id as string)
          .single();
        // Fail closed if intent created_at cannot be read — no approximate window
        if (intentErr || !intentRow?.created_at) {
          return NextResponse.json(
            { message: 'Payment status unavailable. Please try again later.' },
            { status: 503 },
          );
        }

        // Production timeout-recovery orchestration (extracted for testability)
        const { executeTimeoutRecovery } = await import('@/lib/payments/flutterwave-timeout-recovery');
        const recoveryResult = await executeTimeoutRecovery(service, {
          intentId: claimRow.intent_id as string,
          idempotencyKey: claimRow.idempotency_key as string,
          intentCreatedAt: intentRow.created_at,
          providerCheckoutUrl: claimRow.provider_checkout_url as string,
          flutterwaveKey,
          replaceParams: {
            businessId: business_id,
            plan,
            currency,
            amount: monthlyPrice,
            providerPlanRef: planRef.trim(),
            configVersionId: configVersionId as string,
            subscriberEmail: email,
            actorId: user.id,
          },
        });

        switch (recoveryResult.outcome) {
          case 'finalized':
            return NextResponse.json({
              message: 'Subscription activated.',
              reference: recoveryResult.reference,
            });
          case 'replaced':
            return NextResponse.json(
              { message: 'Previous checkout expired. Please retry.' },
              { status: 409 },
            );
          case 'replacement_failed':
            return NextResponse.json({ message: 'Checkout replacement failed' }, { status: 500 });
          case 'retained':
            return NextResponse.json({
              authorization_url: recoveryResult.checkoutUrl,
              reference: recoveryResult.reference,
            });
          case 'unavailable':
            return NextResponse.json(
              { message: 'Payment status unavailable. Please try again later.' },
              { status: 503 },
            );
          case 'finalization_failed':
            return NextResponse.json({ message: 'Activation failed. Please retry.' }, { status: 500 });
          case 'subscription_pending':
            return NextResponse.json(
              { message: 'Payment completed but subscription setup pending.' },
              { status: 503 },
            );
        }
      }

      // If not claimed (another caller initializing), return polling response
      if (!claimRow.is_claimed) {
        return NextResponse.json(
          { message: 'Checkout is being prepared. Please retry in a moment.' },
          { status: 202 },
        );
      }

      // This caller is the exclusive initializer — call Flutterwave
      const flwResponse = await fetch('https://api.flutterwave.com/v3/payments', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${flutterwaveKey}`,
          'Content-Type': 'application/json',
          'X-Idempotency-Key': claimRow.idempotency_key as string,
        },
        body: JSON.stringify({
          tx_ref: claimRow.idempotency_key as string,
          amount: monthlyPrice, // major units for Flutterwave
          currency,
          payment_plan: planRef.trim(),
          redirect_url: callbackUrl,
          customer: { email },
          meta: {
            business_id,
            plan,
            intent_id: claimRow.intent_id,
            type: 'whatsapp_subscription',
          },
          configurations: {
            session_duration: 30, // minutes — provider-side expiry
          },
        }),
      });

      let flwData: Record<string, unknown>;
      try {
        const rawResponse = await flwResponse.json();
        flwData = rawResponse as Record<string, unknown>;
      } catch {
        // Malformed response — ambiguous, retain intent with same key (Blocker C)
        return NextResponse.json(
          { message: 'Payment initialization failed. Please retry.' },
          { status: 503 },
        );
      }

      if (!flwResponse.ok || flwData.status !== 'success') {
        // Use production evidence-aware classifier (Blocker B)
        const { decideInitResponse } = await import('@/lib/payments/flutterwave-decisions');
        const initDecision = decideInitResponse(flwResponse.status, flwData.status === 'success');

        if (initDecision.action === 'mark_failed') {
          // Definitive rejection — mark failed, free slot; check persistence error
          const { error: markErr } = await service.from('subscription_checkout_intents')
            .update({ status: 'failed' })
            .eq('id', claimRow.intent_id as string);
          if (markErr) {
            // Failed to mark terminal — retain intent so next retry can re-evaluate
            return NextResponse.json(
              { message: 'Payment initialization failed. Please retry.' },
              { status: 500 },
            );
          }
          return NextResponse.json(
            { message: 'Failed to initialize payment', error: flwData.message },
            { status: 400 },
          );
        }
        // retain_key: 429, 409, 5xx, network, unknown — retain intent + same idempotency key
        return NextResponse.json(
          { message: 'Payment service temporarily unavailable. Please retry.' },
          { status: 503 },
        );
      }

      const flwDataInner = flwData.data as Record<string, string>;

      // Persist provider response with DB-authoritative timeout (Blocker D)
      const { error: persistErr } = await service.rpc('persist_checkout_provider_response', {
        p_intent_id: claimRow.intent_id,
        p_provider_checkout_url: flwDataInner.link,
        p_idempotency_key: claimRow.idempotency_key,
      });

      if (persistErr) {
        // Persistence failed — do NOT expose checkout URL (Blocker D)
        // Intent retains same key; next retry will re-call provider with same idempotency key
        return NextResponse.json(
          { message: 'Checkout initialization failed. Please retry.' },
          { status: 500 },
        );
      }

      return NextResponse.json({
        authorization_url: flwDataInner.link,
        reference: claimRow.idempotency_key as string,
      });
    }

    // Explicit gateway dispatch — fail closed for unsupported gateways
    if (gateway !== 'stripe') {
      return NextResponse.json(
        { message: `Payment gateway "${gateway}" is not supported for subscription checkout.` },
        { status: 400 },
      );
    }

    // Stripe path
    const stripeKey = process.env.STRIPE_SECRET_KEY;
    if (!stripeKey) {
      return NextResponse.json({ message: 'Payment gateway not configured' }, { status: 500 });
    }

    // Stripe runtime readiness preflight: verify API key valid + reachable (Phase 2)
    const { verifyStripeReadiness, verifyStripePrice } = await import('@/lib/payments/provider-preflight');
    const stripePreflight = await verifyStripeReadiness({ stripeKey });
    if (!stripePreflight.ok) {
      return NextResponse.json(
        { message: 'Payment service temporarily unavailable. Please try again later.', reason: stripePreflight.reason },
        { status: 503 },
      );
    }


    // Only genuine absence retains inline compatibility; configured invalid refs fail closed.
    const rawRefs = tierPricing.provider_plan_refs;
    if (Object.prototype.hasOwnProperty.call(tierPricing, 'provider_plan_refs') && !isRecord(rawRefs)) {
      return NextResponse.json({ message: 'Stripe catalog configuration is invalid.' }, { status: 503 });
    }
    const hasStripeRef = isRecord(rawRefs) && Object.prototype.hasOwnProperty.call(rawRefs, 'stripe');
    const stripePriceRef = hasStripeRef ? rawRefs.stripe : undefined;

    // Non-month Stripe (F18/S12 slice 5): requires a per-interval Stripe Price (M707); its cadence and
    // amount live on the Price object. Absent → refuse, keeping quarterly/annual off until configured.
    const intervalStripeRef = billing_interval === 'month'
      ? null
      : resolveProviderPlanRef(priceEntry, billing_interval as BillingInterval, 'stripe');
    if (billing_interval !== 'month' && !intervalStripeRef) {
      return NextResponse.json(
        { message: 'Subscription plan is not configured for this region.' },
        { status: 503 },
      );
    }

    if (billing_interval === 'month' && hasStripeRef) {
      if (typeof stripePriceRef !== 'string') {
        return NextResponse.json({ message: 'Stripe catalog Price reference is invalid.' }, { status: 503 });
      }
      const verifiedPrice = await verifyStripePrice({
        priceId: stripePriceRef, expectedCurrency: currency, expectedAmountMajor: monthlyPrice, stripeKey,
      });
      if (!verifiedPrice.ok) {
        return NextResponse.json({ message: 'Stripe catalog Price validation failed.', reason: verifiedPrice.reason }, { status: 503 });
      }
    }

    // Month: the existing monthly amount, byte-for-byte. Non-month: the interval-correct expected amount.
    const amountInCents = billing_interval === 'month' ? Math.round(monthlyPrice * 100) : intervalAmountMinor!;
    const tierName = plan === 'growth' ? 'Pro' : 'Premium';

    const stripeBody: Record<string, string> = {
      'payment_method_types[0]': 'card',
      'line_items[0][quantity]': '1',
      mode: 'subscription',
      success_url: callbackUrl,
      cancel_url: `${(process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com').trim()}/get-started`,
      customer_email: email,
      'metadata[business_id]': business_id,
      'metadata[plan]': plan,
      'metadata[billing_interval]': billing_interval,
      'metadata[expected_amount_minor]': String(amountInCents),
      'metadata[type]': 'whatsapp_subscription',
      'metadata[user_id]': user.id,
    };

    if (billing_interval !== 'month') {
      // Non-month: the configured per-interval Price only (cadence + amount live on the Price object).
      const verifiedPrice = await verifyStripePrice({
        priceId: intervalStripeRef!, expectedCurrency: currency, expectedAmountMajor: amountInCents / 100, stripeKey,
      });
      if (!verifiedPrice.ok) {
        return NextResponse.json({ message: 'Stripe catalog Price validation failed.', reason: verifiedPrice.reason }, { status: 503 });
      }
      stripeBody['line_items[0][price]'] = intervalStripeRef!;
      stripeBody.currency = currency.toLowerCase();
    } else if (hasStripeRef && typeof stripePriceRef === 'string') {
      stripeBody['line_items[0][price]'] = stripePriceRef;
      stripeBody.currency = currency.toLowerCase();
    } else {
      stripeBody['line_items[0][price_data][currency]'] = currency.toLowerCase();
      stripeBody['line_items[0][price_data][product_data][name]'] = `Waaiio ${tierName} Plan (Monthly)`;
      stripeBody['line_items[0][price_data][unit_amount]'] = String(amountInCents);
      stripeBody['line_items[0][price_data][recurring][interval]'] = 'month';
    }

    // #1068: Stripe API 2026-09-30.endive rejects the legacy card-only parameter.
    const { createCardOnlyCheckoutSession } = await import('@/lib/payments/stripe-checkout-failure');
    const data = await createCardOnlyCheckoutSession(stripeKey, stripeBody) as { id?: string; url?: string; error?: { message?: string } };

    if (!data.url) {
      return NextResponse.json(
        { message: 'Failed to initialize payment', error: data.error?.message },
        { status: 500 },
      );
    }

    return NextResponse.json({
      authorization_url: data.url,
      reference: data.id,
    });
  } catch (error) {
    return NextResponse.json(
      { message: 'Something went wrong' },
      { status: 500 },
    );
  }
}
