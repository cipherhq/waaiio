import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';
import { webCheckoutBlocked, customerBlockedResponse } from '@/lib/customer-block';
import { storedPaymentChannels } from '@/lib/payments/payment-channels';

/** Gateways that require a valid E.164 phone to initialize payment. */
const PHONE_REQUIRED_GATEWAYS = new Set(['paystack', 'flutterwave']);

const E164_REGEX = /^\+[1-9]\d{7,14}$/;

/** Normalize a raw phone string to +E.164 or return null if invalid. */
function normalizePhone(raw: string | undefined | null): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const trimmed = raw.trim().replace(/[\s\-()]/g, '');
  const withPlus = trimmed.startsWith('+') ? trimmed : `+${trimmed}`;
  return E164_REGEX.test(withPlus) ? withPlus : null;
}

/**
 * POST /api/pay-link/pay — Public endpoint (CSRF-exempt).
 * Initializes payment for a scan-to-pay link.
 *
 * #736 fix: validate payer phone before creating any payment record so
 * Paystack-routed businesses never leave orphaned pending rows.
 */
export async function POST(request: NextRequest) {
  // Rate limit: 20 requests per minute per IP
  const rl = await rateLimitResponseAsync(getRateLimitKey(request, 'pay-link'), 20, 60_000);
  if (rl) return rl;

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
  }

  const { token, amount, customer_name, customer_email, customer_phone, expected_total } = body as {
    token?: string;
    amount?: number;
    /** F17: the total to pay the page showed, payment fee included; absent when it showed no fee. */
    expected_total?: number;
    customer_name?: string;
    customer_email?: string;
    customer_phone?: string;
  };

  if (!token || typeof token !== 'string') {
    return NextResponse.json({ error: 'Token is required' }, { status: 400 });
  }

  if (!amount || typeof amount !== 'number' || amount <= 0 || amount > 10_000_000) {
    return NextResponse.json({ error: 'Invalid amount' }, { status: 400 });
  }

  const supabase = createServiceClient();

  // Fetch payment link with business info
  const { data: link } = await supabase
    .from('payment_links')
    .select(
      'id, title, amount, currency, uses_count, expires_at, max_uses, business_id, is_active, businesses!inner(name, country_code, payment_gateway, status, payment_channels)',
    )
    .eq('token', token)
    .eq('is_active', true)
    .single();

  if (!link) {
    return NextResponse.json(
      { error: 'Payment link not found or inactive' },
      { status: 404 },
    );
  }

  // #1166: a blocked phone or email is refused before any payment row or checkout.
  if (await webCheckoutBlocked(supabase, {
    route: 'pay-link/pay', businessId: link.business_id, phone: customer_phone, email: customer_email,
    countryCode: (link.businesses as unknown as { country_code?: string | null } | null)?.country_code ?? null,
  })) {
    return customerBlockedResponse();
  }

  // Standalone links have no itemized purchase authority. Do not silently take
  // an untaxed new payment for an enabled merchant or invent a tax allocation.
  const { data: taxSettings, error: taxSettingsError } = await supabase.from('merchant_tax_settings')
    .select('enabled').eq('business_id', link.business_id).maybeSingle();
  if (taxSettingsError) return NextResponse.json({ error: 'Unable to verify merchant tax settings. Please try again.' }, { status: 503 });
  if (taxSettings?.enabled) return NextResponse.json({ code: 'unsupported_tax_purchase',
    error: 'This business uses itemized tax. Ask the business for an invoice or order checkout instead of a standalone payment link.' }, { status: 409 });

  // Check expiry
  if (link.expires_at && new Date(link.expires_at) < new Date()) {
    return NextResponse.json({ error: 'This payment link has expired' }, { status: 410 });
  }

  // Check max uses
  if (link.max_uses && (link.uses_count ?? 0) >= link.max_uses) {
    return NextResponse.json({ error: 'This payment link has reached its usage limit' }, { status: 410 });
  }

  // If fixed amount, verify it matches (allow 1 unit tolerance for rounding)
  if (link.amount && Math.abs(link.amount - amount) > 1) {
    return NextResponse.json({ error: 'Amount mismatch' }, { status: 400 });
  }

  const biz = link.businesses as unknown as {
    name: string;
    country_code: string;
    payment_gateway: string;
    status: string;
    payment_channels?: unknown;
  };

  // Business must be active to accept payments (#493 B3)
  if (biz.status !== 'active') {
    return NextResponse.json(
      { error: 'This business is not yet set up to accept payments. Please contact the business owner.' },
      { status: 503 },
    );
  }

  // Resolve canonical gateway — no silent fallback to any provider (#493)
  const { resolveBusinessGateway } = await import('@/lib/payments/gateway-resolver');
  const gatewayResult = await resolveBusinessGateway(supabase, link.business_id);
  if (!gatewayResult.gateway) {
    logger.error('[PAY-LINK] No canonical gateway for business:', {
      business_id: link.business_id,
      country_code: biz.country_code,
      reason: gatewayResult.reason,
    });
    return NextResponse.json(
      { error: 'Payment is not available for this business. Please contact the business owner.' },
      { status: 503 },
    );
  }

  const currency = link.currency || gatewayResult.currency;
  const gatewayName = gatewayResult.gateway;

  // #736: Validate payer phone BEFORE creating any payment record.
  // Paystack/Flutterwave require a valid E.164 phone for initialization;
  // passing an empty string causes canonicalSavedCardPhone to return null,
  // which makes the gateway return null and leaves an orphaned pending row.
  const normalizedPhone = normalizePhone(customer_phone);
  if (PHONE_REQUIRED_GATEWAYS.has(gatewayName) && !normalizedPhone) {
    return NextResponse.json(
      {
        error: 'A valid phone number is required to pay. Please enter your phone number in international format (e.g. +234XXXXXXXXXX).',
        code: 'PHONE_REQUIRED',
      },
      { status: 422 },
    );
  }

  // #1760 S1: the same routing authority every other checkout uses (shared path
  // `lib/bot/flows/shared/payment.ts`). It answers for the link's business only, never for
  // request input. No answer means Waaiio cannot tell where the money must go: fail closed,
  // with no payment row and no provider call. The fee sent to the provider is worked out on the
  // sale amount, never on a customer pass-on line.
  const { resolvePaymentRoutingAuthority } = await import('@/lib/payments/resolve-stripe-routing');
  const routing = await resolvePaymentRoutingAuthority(supabase, link.business_id, gatewayName, amount);
  if (!routing) {
    logger.error('[PAY-LINK] Payment routing unavailable for business — fail closed', {
      business_id: link.business_id,
    });
    return NextResponse.json(
      { error: 'Payment is not available for this business. Please contact the business owner.' },
      { status: 503 },
    );
  }
  const subaccountCode = routing.subaccountCode || undefined;
  const stripeAccountId = routing.stripeAccountId || undefined;
  const squareMerchantId = routing.squareMerchantId || undefined;
  const squareAccessToken = routing.squareAccessToken || undefined;
  const platformFeeAmount = routing.platformFeeAmount || undefined;
  const isByo = routing.isByo;
  const byoSecretKey = routing.byoSecretKey || undefined;
  const byoPlatformSubaccount = routing.byoPlatformSubaccount || undefined;
  const byoBusinessId = routing.byoBusinessId || undefined;
  const connectAccountId = routing.connectAccountId || undefined;
  const providerConnectionId = routing.providerConnectionId || undefined;
  const payoutAccountId = routing.payoutAccountId || undefined;
  // #1760 S2: custody is stored on the row before the provider call, the way the shared
  // checkout stores it; the adapters never write routing onto an existing row.
  // #1775: the same origin rule as the shared checkout's identity write (lib/bot/flows/shared/payment.ts),
  // so a direct-split Stripe/Square payment is recorded as the merchant's ('connect'), not Waaiio's.
  const paymentOrigin: 'platform' | 'byo' | 'connect' = isByo ? 'byo'
    : (connectAccountId || squareAccessToken || stripeAccountId) ? 'connect' : 'platform';
  // #1775: the provider account, with the shared checkout's precedence (the later one wins).
  const providerAccountId = stripeAccountId || subaccountCode || connectAccountId;
  const { paystackSplitMarker } = await import('@/lib/payments/provider-split');
  const splitMarker = paystackSplitMarker({ gateway: gatewayName, subaccountCode, isByo, connectAccountId });
  // #1760 S16c: the email the customer typed ("For your payment receipt"), trimmed. The
  // placeholder address given to the provider when none is typed is never stored.
  const typedEmail = typeof customer_email === 'string' && customer_email.trim() ? customer_email.trim() : null;

  const refCode = `PL-${Date.now().toString(36).toUpperCase()}`;
  const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com';

  // 6b (F28): a payment link gets the same rule as a checkout — where the shop has switched the
  // fee on, the customer pays the sale price plus the line, and the row records both. The whole
  // decision (country open, shop switch, plan, tax, gateway, kind) belongs to the writer the bot
  // checkout already uses; this route only asks and then charges what it is told.
  //
  // Inert until a country carries an allowed reading, which none does: the writer answers "no line"
  // and `chargedAmount` stays the sale price, exactly as before this change.
  const { resolveCustomerFeeForPayment, customerFeePolicyStillCurrent } =
    await import('@/lib/payments/customerFeeWriter');
  const feeLine = await resolveCustomerFeeForPayment(supabase, {
    businessId: link.business_id,
    goodsMajor: amount,
    // A standalone link is a plain payment: no basket, no delivery, no repeat. An itemised-tax
    // shop was already refused above (F30), so nothing here needs to exclude it again.
    transactionCategory: 'payment',
  });
  let customerFeeAmount: number | null = null;
  let feeConfigVersionId: string | null = null;
  if (feeLine.fee != null) {
    customerFeeAmount = feeLine.fee;
    feeConfigVersionId = feeLine.configVersionId;
  } else if (feeLine.code) {
    const { reportFailure } = await import('@/lib/observability/report-failure');
    reportFailure(new Error(`customer_fee_not_applied:${feeLine.code}`), {
      area: 'customer_fee', op: 'not_applied', level: 'warning',
      businessId: link.business_id, gateway: gatewayName, errorCode: feeLine.code,
    });
  }
  if (customerFeeAmount != null) {
    // The settings could have moved, or the whole feature been switched off, between working the
    // line out and writing the row. Re-read and drop the line if anything moved: a customer must
    // never be charged a line whose settings no longer stand.
    const stillCurrent = await customerFeePolicyStillCurrent(supabase, feeConfigVersionId);
    if (!stillCurrent) {
      const { reportFailure } = await import('@/lib/observability/report-failure');
      reportFailure(new Error('customer_fee_not_applied:config_version_moved'), {
        area: 'customer_fee', op: 'not_applied', level: 'warning',
        businessId: link.business_id, gateway: gatewayName, errorCode: 'read_failed',
      });
      customerFeeAmount = null;
    }
  }
  // F8: on a payment that carries a line, a fixed link's amount must match to the cent; the old
  // one-unit tolerance stays only for payments with no line.
  if (customerFeeAmount != null && link.amount && Math.round(link.amount * 100) !== Math.round(amount * 100)) {
    return NextResponse.json({ error: 'Amount mismatch' }, { status: 400 });
  }
  /**
   * What the customer is charged, and what the row must store: the provider's amount is checked
   * against `payments.amount` at completion (`lib/payments/webhook-handler.ts`), so a path that
   * charges the total and stores the sale price would have its own payment refused.
   */
  const chargedAmount = customerFeeAmount != null
    ? Math.round((amount + customerFeeAmount) * 100) / 100
    : amount;

  // F15/F17: the customer is never sent to a payment page at a total the pay page did not show.
  // A page that showed a fee sends its total back; one that showed none sends nothing. If what this
  // payment would charge differs, nothing is created and the page shows the new total and asks.
  // With no line and no shown total (every link today) this never triggers.
  const shownTotal = typeof expected_total === 'number' ? expected_total : amount;
  if (Math.round(shownTotal * 100) !== Math.round(chargedAmount * 100)) {
    return NextResponse.json({
      code: 'TOTAL_CHANGED',
      error: 'Your total has changed.',
      amount,
      ...(customerFeeAmount != null && { payment_fee: customerFeeAmount }),
      total_to_pay: chargedAmount,
    }, { status: 409 });
  }

  // One canonical row owns the anonymous checkout and scan-to-pay metadata.
  let payment: { id: string } | null = null;
  try {
    const { data, error: paymentError } = await supabase
      .from('payments')
      .insert({
        business_id: link.business_id,
        user_id: null,
        amount: chargedAmount,
        currency,
        // 6b: the line the customer pays on top, and the same figure in the fee basis, so
        // completion takes it back off before working Waaiio's own fee out (F5, S10). A v0 row may
        // carry both (CTO decision, 2026-12-26): M709's guard allows the basis key, and the
        // completion path already reads the column for a row with no pinned policy.
        ...(customerFeeAmount != null && {
          customer_fee_amount: customerFeeAmount,
          fee_basis: { customer_fee_amount: customerFeeAmount },
        }),
        gateway: gatewayName,
        gateway_reference: refCode,
        status: 'pending',
        metadata: {
          payment_link_id: link.id,
          customer_name: customer_name || null,
          customer_phone: normalizedPhone,
          ...(typedEmail && { customer_email: typedEmail }),
          source: 'scan_to_pay',
          payment_origin: paymentOrigin,
          ...(providerAccountId && { provider_account_id: providerAccountId }),
          ...(providerConnectionId && { provider_connection_id: providerConnectionId }),
          ...(payoutAccountId && !providerConnectionId && { provider_connection_id: payoutAccountId }),
          ...(isByo && { byo: true, byo_business_id: byoBusinessId }),
          // As the shared checkout: only the Paystack adapter writes these. A Stripe session is created on the
          // platform account, so provider verification must not be pointed at a connected account (#1775).
          ...(connectAccountId && gatewayName === 'paystack' && { connect: true, connect_account_id: connectAccountId }),
          ...splitMarker,
        },
      })
      .select('id')
      .single();

    if (paymentError || !data?.id) throw new Error('Canonical payment unavailable');
    payment = data;
  } catch {
    logger.error('[PAY-LINK] Canonical payment creation failed');
    return NextResponse.json({ error: 'Failed to create payment' }, { status: 500 });
  }
  if (!payment?.id) {
    logger.error('[PAY-LINK] Canonical payment creation failed');
    return NextResponse.json({ error: 'Failed to create payment' }, { status: 500 });
  }

  const paymentId = payment.id;
  const paymentBusinessId = link.business_id;

  // This records local failure only; it does not cancel a provider session.
  async function failInitialization(message: string) {
    let cleanupConfirmed = false;
    try {
      const { data: changed, error } = await supabase
        .from('payments')
        .update({ status: 'failed' })
        .eq('id', paymentId)
        .eq('business_id', paymentBusinessId)
        .eq('status', 'pending')
        .select('id')
        .maybeSingle();
      if (!error) {
        if (changed?.id) {
          cleanupConfirmed = true;
        } else {
          // A webhook may have completed the row. Never demote terminal state.
          const { data: current, error: readError } = await supabase
            .from('payments')
            .select('status')
            .eq('id', paymentId)
            .eq('business_id', paymentBusinessId)
            .maybeSingle();
          cleanupConfirmed = !readError && !!current && current.status !== 'pending';
        }
      }
    } catch {
      // Keep checkout failure visible even when local cleanup cannot be confirmed.
    }
    if (!cleanupConfirmed) {
      logger.error('[PAY-LINK] Payment failure status could not be confirmed', { payment_id: paymentId });
    }
    return NextResponse.json({
      error: message,
      ...(!cleanupConfirmed && { code: 'PAYMENT_STATUS_UNCONFIRMED' }),
    }, { status: 500 });
  }

  try {
    const { getPaymentGatewayByName } = await import('@/lib/payments/factory');
    const gateway = getPaymentGatewayByName(gatewayName);
    const email = customer_email || `${refCode.toLowerCase()}@pay.waaiio.com`;

    const result = await gateway.initializePayment({
      supabase,
      amount: chargedAmount,
      currency,
      referenceCode: refCode,
      businessName: biz.name,
      phone: normalizedPhone || '',
      userEmail: email,
      userId: null,
      existingPaymentId: paymentId,
      callbackUrl: `${appUrl}/payment-success?ref=${refCode}`,
      businessId: link.business_id,
      // #1760 S1: the same split fields the shared checkout passes.
      subaccountCode,
      stripeAccountId,
      squareMerchantId,
      squareAccessToken,
      platformFeeAmount,
      byoSecretKey,
      byoPlatformSubaccount,
      isByo,
      byoBusinessId,
      connectAccountId,
      // The shop's accepted payment methods, as on bot checkouts (Paystack keeps transfer on).
      channels: storedPaymentChannels(biz.payment_channels),
    });

    if (typeof result?.url !== 'string' || !result.url.trim()
      || typeof result.reference !== 'string' || !result.reference.trim()) {
      return failInitialization('Failed to initialize payment. Please check your details and try again.');
    }

    const { data: persisted, error: referenceError } = await supabase
      .from('payments')
      .update({ gateway_reference: result.reference })
      .eq('id', paymentId)
      .eq('business_id', link.business_id)
      .select('id, gateway_reference')
      .single();
    if (referenceError || persisted?.id !== paymentId || persisted.gateway_reference !== result.reference) {
      return failInitialization('Failed to confirm payment checkout. Please try again.');
    }

    // Only a checkout with a confirmed canonical reference consumes a use.
    await supabase.rpc('increment_payment_link_uses', {
      link_id: link.id,
    }).then(({ error: rpcErr }) => {
      // Preserve the existing compatibility fallback for this counter.
      if (rpcErr) {
        supabase
          .from('payment_links')
          .update({ uses_count: (link.uses_count ?? 0) + 1 })
          .eq('id', link.id)
          .then(() => {});
      }
    });
    return NextResponse.json({ url: result.url });
  } catch {
    logger.error('[PAY-LINK] Payment initialization failed');
    return failInitialization('Payment service unavailable');
  }
}
