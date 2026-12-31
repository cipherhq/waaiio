import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { requireCapability } from '@/lib/capabilities/api-guard';
import { initializePayment } from '@/lib/bot/flows/shared/payment';
import { ChannelResolver } from '@/lib/channels/channel-resolver';
import { resolveProactiveLocalization } from '@/lib/payments/proactive-localization';
import { fillFlowCopy } from '@/lib/bot/flows/flow-localization';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { formatCurrency, type CountryCode } from '@/lib/constants';
import { logger } from '@/lib/logger';
import { getEntityBalance } from '@/lib/payments/entity-balance';
import { withCustomerFeeLines } from '@/lib/payments/customerFeeDisplay';
import { encodePaymentId } from '@/lib/payments/pay-link-code';
import { canonicalPublicOrigin } from '@/lib/url';

export async function POST(request: NextRequest) {
  try {
    const rateLimit = await rateLimitResponseAsync(getRateLimitKey(request, 'request-balance'), 10, 60_000);
    if (rateLimit) return rateLimit;

    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const { bookingId, businessId, table } = await request.json();
    if (!bookingId || !businessId) {
      return NextResponse.json({ error: 'bookingId and businessId required' }, { status: 400 });
    }

    // Verify ownership
    const { data: biz } = await supabase
      .from('businesses')
      .select('id, name, country_code, payment_gateway')
      .eq('id', businessId)
      .eq('owner_id', user.id)
      .single();

    if (!biz) return NextResponse.json({ error: 'Forbidden' }, { status: 403 });

    // ── Capability enforcement: payment/manage_existing ──
    const serviceClient = createServiceClient();
    const guard = await requireCapability(supabase, serviceClient, {
      businessId, userId: user.id, capability: 'payment', action: 'manage_existing',
    });
    if (!guard.allowed) return NextResponse.json(guard.denial, { status: guard.status });

    const dbTable = table === 'reservations' ? 'reservations' : 'bookings';

    // Get booking
    const { data: booking } = await serviceClient
      .from(dbTable)
      .select('id, reference_code, total_amount, deposit_amount, deposit_status, guest_name, guest_phone, guest_email, user_id')
      .eq('id', bookingId)
      .eq('business_id', businessId)
      .single();

    if (!booking) return NextResponse.json({ error: 'Booking not found' }, { status: 404 });

    const totalAmount = Number(booking.total_amount || 0);
    const balanceState = await getEntityBalance(serviceClient, {
      ...(dbTable === 'reservations'
        ? { reservationId: booking.id }
        : { bookingId: booking.id }),
      totalAmount,
    });

    if (!balanceState) {
      return NextResponse.json({ error: 'Unable to determine balance safely' }, { status: 500 });
    }

    const balance = balanceState.balanceDue;
    if (balance <= 0) {
      return NextResponse.json({ error: 'No balance remaining' }, { status: 400 });
    }

    const cc = (biz.country_code || 'NG') as CountryCode;
    const phone = booking.guest_phone || '';
    if (!phone) return NextResponse.json({ error: 'No phone number on this booking' }, { status: 400 });

    // Initialize payment for the balance
    const result = await initializePayment(serviceClient, {
      // A stay's payment links through reservation_id, never booking_id.
      ...(dbTable === 'reservations' ? { reservationId: booking.id } : { bookingId: booking.id }),
      userId: booking.user_id || '00000000-0000-0000-0000-000000000000',
      amount: balance,
      referenceCode: `${booking.reference_code}-BAL`,
      businessName: biz.name,
      phone,
      userEmail: booking.guest_email || undefined,
      countryCode: cc,
      gatewayOverride: biz.payment_gateway,
      businessId: biz.id,
      // #381: Balance requests create a new linked payment row but must not
      // replace the successful deposit payment that confirmed the booking.
      preserveEntityPaymentLink: true,
      // M587: a stay accepts a later payment only from a Waaiio balance link.
      balanceRequest: true,
    });

    if (!result) {
      return NextResponse.json({ error: 'Failed to create payment link' }, { status: 500 });
    }

    // Send the short Waaiio pay link, like every other pay link (Owner 2026-12-30). /api/pay finds
    // this payment by its id while it is pending and opens the checkout_url initializePayment stored
    // on it, for every gateway and both custody routes; a paid or closed link says so instead.
    // (The old direct-gateway rebuild used checkout.paystack.com/<gateway_reference>, which is the
    // transaction reference, not the checkout's access code.) If the row cannot be read, keep the
    // URL initializePayment returned.
    const { data: payment } = await serviceClient
      .from('payments')
      .select('id')
      .eq('gateway_reference', result.reference)
      .eq('status', 'pending')
      .maybeSingle();

    const paymentUrl = payment?.id
      ? `${canonicalPublicOrigin()}/api/pay?ref=${encodePaymentId(payment.id)}`
      : result.url;

    // Send via WhatsApp
    const resolver = new ChannelResolver(serviceClient);
    const resolved = await resolver.resolveByBusinessId(businessId);

    if (resolved) {
      const toPhone = phone.startsWith('+') ? phone.slice(1) : phone;
      const l10n = await resolveProactiveLocalization(serviceClient, phone, businessId);
      await resolved.sender.sendText({
        to: toPhone,
        messageCategory: 'service',
        billingPurpose: 'bill_sent',
        // F15: the payment fee and the total to pay go under the balance when this payment carries a
        // line (none today); otherwise the message is unchanged.
        text: withCustomerFeeLines(
          fillFlowCopy(l10n.language, 'notification.balance_due', { businessName: biz.name, referenceCode: booking.reference_code, balance: formatCurrency(balance, cc), paymentUrl }),
          l10n.language, result.customerFee, (n) => formatCurrency(n, cc),
        ),
      });
    }

    return NextResponse.json({ success: true, balance, paymentUrl });
  } catch (error) {
    logger.error('[BALANCE] Request balance error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
