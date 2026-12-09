import { NextResponse, type NextRequest } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { createClient } from '@/lib/supabase/server';
import { requireCapability } from '@/lib/capabilities/api-guard';
import { getPaymentGateway } from '@/lib/payments/factory';
import { createRecurringCheckout } from '@/lib/payments/stripe-recurring';
import type { CountryCode } from '@/lib/constants';
import { getCountry } from '@/lib/countries';
import { authenticateRequest } from '@/lib/api-auth';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';
import { webCheckoutBlocked, customerBlockedResponse } from '@/lib/customer-block';
import { storedPaymentChannels } from '@/lib/payments/payment-channels';

export async function POST(request: NextRequest) {
  try {
    const rateLimit = await rateLimitResponseAsync(getRateLimitKey(request, 'recurring-setup'), 10, 60_000);
    if (rateLimit) return rateLimit;

    const body = await request.json();
    const auth = await authenticateRequest(request, { requireBusinessOwnership: true, body });
    if (auth instanceof NextResponse) return auth;

    const { businessId, serviceId, amount, frequency, customerName, customerEmail, customerPhone, channel } = body;

    if (!businessId || !serviceId || !amount || !frequency || !customerName || !customerEmail || !customerPhone) {
      return NextResponse.json({ error: 'Missing required fields' }, { status: 400 });
    }

    // ── Capability enforcement: recurring/create_new ──
    const authSupabase = await createClient();
    const supabaseService = createServiceClient();
    const guard = await requireCapability(authSupabase, supabaseService, {
      businessId, userId: auth.user.id, capability: 'recurring', action: 'create_new',
    });
    if (!guard.allowed) return NextResponse.json(guard.denial, { status: guard.status });

    const supabase = createServiceClient();

    // Fetch business
    const { data: business } = await supabase
      .from('businesses')
      .select('id, name, slug, country_code, recurring_enabled, payment_gateway, payment_channels')
      .eq('id', businessId)
      .single();

    if (!business) {
      return NextResponse.json({ error: 'Business not found' }, { status: 400 });
    }

    // #1166: a blocked phone or email is refused before any subscription or checkout.
    if (await webCheckoutBlocked(supabase, {
      route: 'recurring/setup', businessId: business.id, phone: customerPhone, email: customerEmail, countryCode: business.country_code,
    })) {
      return customerBlockedResponse();
    }

    // Check if the service is configured as recurring, or fall back to business-level toggle
    if (serviceId) {
      const { data: service } = await supabase
        .from('services')
        .select('billing_type')
        .eq('id', serviceId)
        .eq('business_id', businessId)
        .single();

      const isServiceRecurring = service?.billing_type === 'recurring';
      if (!isServiceRecurring && !business.recurring_enabled) {
        return NextResponse.json({ error: 'Recurring payments not enabled for this service' }, { status: 400 });
      }
    } else if (!business.recurring_enabled) {
      return NextResponse.json({ error: 'Recurring payments not enabled for this business' }, { status: 400 });
    }

    const cc = (business.country_code || 'NG') as CountryCode;
    const currencyCode = getCountry(cc)?.currency_code ?? 'NGN';
    const isPaystack = ['NG', 'GH'].includes(cc);

    // For web setup, we create a subscription checkout
    // Paystack: Initialize a one-time payment first (auth will be captured via webhook)
    // Stripe: Create subscription checkout session directly

    if (isPaystack) {
      // For Paystack, initialize a one-time payment first
      // After payment succeeds, the webhook will capture authorization
      // Then the customer can be prompted to set up recurring via WhatsApp
      const gateway = getPaymentGateway(cc);
      const result = await gateway.initializePayment({
        supabase,
        userId: '', // Will be created/matched
        amount: parseFloat(amount),
        currency: currencyCode,
        referenceCode: `REC-${Date.now()}`,
        businessName: business.name,
        phone: customerPhone,
        userEmail: customerEmail,
        // The shop's accepted payment methods (Paystack keeps transfer on).
        channels: storedPaymentChannels(business.payment_channels),
      });

      if (!result) {
        return NextResponse.json({ error: 'Failed to initialize payment' }, { status: 500 });
      }

      // Create pending subscription record
      const nextCharge = new Date();
      if (frequency === 'weekly') nextCharge.setDate(nextCharge.getDate() + 7);
      else nextCharge.setMonth(nextCharge.getMonth() + 1);

      const { error: insertError } = await supabase.from('customer_subscriptions').insert({
        business_id: businessId,
        user_id: '00000000-0000-0000-0000-000000000000', // Placeholder, will be updated
        service_id: serviceId,
        amount: parseFloat(amount),
        currency: currencyCode,
        frequency,
        status: 'pending', // NOT active — activated only after authoritative charge.success with reusable auth
        gateway: 'paystack',
        next_charge_at: nextCharge.toISOString(),
        customer_name: customerName,
        customer_phone: customerPhone,
        customer_email: customerEmail,
        setup_channel: channel || 'web',
        metadata: { payment_reference: result.reference, pending_auth_capture: true },
      });

      if (insertError) {
        logger.error('[RECURRING] Paystack subscription insert failed:', { op: 'recurring-setup' });
        return NextResponse.json({ error: 'Failed to create subscription record' }, { status: 500 });
      }

      return NextResponse.json({ url: result.url, reference: result.reference });
    } else {
      // Stripe: create subscription checkout
      const checkout = await createRecurringCheckout({
        businessName: business.name,
        serviceName: `Recurring ${frequency} payment`,
        amount: parseFloat(amount),
        currency: currencyCode.toLowerCase(),
        interval: frequency === 'weekly' ? 'week' : 'month',
        customerEmail,
        metadata: {
          business_id: businessId,
          service_id: serviceId,
          type: 'customer_recurring',
          customer_phone: customerPhone,
          customer_name: customerName,
        },
      });

      if (!checkout) {
        return NextResponse.json({ error: 'Failed to create checkout' }, { status: 500 });
      }

      // Create pending subscription
      const nextCharge = new Date();
      if (frequency === 'weekly') nextCharge.setDate(nextCharge.getDate() + 7);
      else nextCharge.setMonth(nextCharge.getMonth() + 1);

      const { error: insertError } = await supabase.from('customer_subscriptions').insert({
        business_id: businessId,
        user_id: '00000000-0000-0000-0000-000000000000',
        service_id: serviceId,
        amount: parseFloat(amount),
        currency: currencyCode,
        frequency,
        status: 'pending', // NOT active — activated only after Stripe checkout.session.completed
        gateway: 'stripe',
        gateway_subscription_code: checkout.sessionId, // Temporary cs_... — replaced with sub_... on activation
        next_charge_at: nextCharge.toISOString(),
        customer_name: customerName,
        customer_phone: customerPhone,
        customer_email: customerEmail,
        setup_channel: channel || 'web',
      });

      if (insertError) {
        logger.error('[RECURRING] Stripe subscription insert failed:', { op: 'recurring-setup' });
        return NextResponse.json({ error: 'Failed to create subscription record' }, { status: 500 });
      }

      return NextResponse.json({ url: checkout.url, sessionId: checkout.sessionId });
    }
  } catch (error) {
    logger.error('Recurring setup error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
