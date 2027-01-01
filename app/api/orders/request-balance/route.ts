import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { requireCapability } from '@/lib/capabilities/api-guard';
import { ChannelResolver } from '@/lib/channels/channel-resolver';
import { initializePayment } from '@/lib/bot/flows/shared/payment';
import { authenticateRequest } from '@/lib/api-auth';
import { logger } from '@/lib/logger';
import { formatCurrency, type CountryCode } from '@/lib/constants';
import { isUnpaidPayOnDelivery, POD_STATUS_REFUSED_MESSAGE } from '@/lib/orders/pay-on-delivery';
import { reopenRefusal } from '@/lib/payments/late-payment-words';
import { customerFeeLinesInstead } from '@/lib/payments/customerFeeDisplay';

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { order_id, business_id } = body;

    if (!order_id || !business_id) {
      return NextResponse.json({ error: 'order_id and business_id required' }, { status: 400 });
    }

    const auth = await authenticateRequest(request, { requireBusinessOwnership: true, body });
    if (auth instanceof NextResponse) return auth;

    const supabase = auth.service;

    // ── Capability enforcement: payment/manage_existing ──
    const authSupabase = await createClient();
    const guard = await requireCapability(authSupabase, supabase, {
      businessId: business_id, userId: auth.user.id, capability: 'payment', action: 'manage_existing',
    });
    if (!guard.allowed) return NextResponse.json(guard.denial, { status: guard.status });

    // Fetch order
    const { data: order, error: orderError } = await supabase
      .from('orders')
      .select('id, reference_code, business_id, user_id, total_amount, balance_amount, balance_paid_at, delivery_phone, status, payment_due')
      .eq('id', order_id)
      .eq('business_id', business_id)
      .single();

    if (orderError || !order) {
      return NextResponse.json({ error: 'Order not found' }, { status: 404 });
    }

    // Pay on delivery (M606): the door payment has its own link; Request balance would mark the order ready.
    if (isUnpaidPayOnDelivery(order)) {
      return NextResponse.json({ error: POD_STATUS_REFUSED_MESSAGE, code: 'pay_on_delivery' }, { status: 409 });
    }

    if (!order.balance_amount || order.balance_amount <= 0) {
      return NextResponse.json({ error: 'No balance due on this order' }, { status: 400 });
    }

    if (order.balance_paid_at) {
      return NextResponse.json({ error: 'Balance already paid' }, { status: 400 });
    }

    const { data: biz } = await supabase
      .from('businesses')
      .select('id, name, country_code')
      .eq('id', business_id)
      .single();

    const cc = (biz?.country_code || 'NG') as CountryCode;
    const customerPhone = order.delivery_phone;

    if (!customerPhone) {
      return NextResponse.json({ error: 'No customer phone on order' }, { status: 400 });
    }

    // Update order status to ready. L4 (S25/F23): a cancelled order with an unresolved
    // late payment is not reopened (M622 trigger), and then no payment link is made or sent.
    const { error: readyError } = await supabase
      .from('orders')
      .update({ status: 'ready' })
      .eq('id', order_id);
    if (readyError) {
      const refused = reopenRefusal(readyError);
      if (refused) return NextResponse.json({ error: refused, code: 'late_payment' }, { status: 409 });
      logger.error('[REQUEST-BALANCE] Status update failed', { order_id, code: readyError.code });
      return NextResponse.json({ error: 'Could not update the order. Please try again.' }, { status: 500 });
    }

    // Initialize payment for balance amount
    const paymentResult = await initializePayment(supabase, {
      orderId: order.id,
      userId: order.user_id || undefined,
      amount: order.balance_amount,
      referenceCode: order.reference_code,
      businessName: biz?.name || 'Shop',
      phone: customerPhone,
      countryCode: cc,
      businessId: business_id,
    });

    if (!paymentResult) {
      return NextResponse.json({ error: 'Failed to initialize payment' }, { status: 500 });
    }

    // Send WhatsApp to customer
    try {
      const resolver = new ChannelResolver(supabase);
      const resolved = await resolver.resolveByBusinessId(business_id);
      if (!resolved?.sender) {
        logger.warn('[REQUEST-BALANCE] No messaging channel configured for business', business_id);
      } else {
        const sender = resolved.sender;
        const phone = customerPhone.startsWith('+') ? customerPhone.slice(1) : customerPhone;

        await sender.sendText({
          messageCategory: 'service', billingPurpose: 'bill_sent',
          to: phone,
          text: [
            `\u2705 *Your Order is Ready!*`,
            '',
            `\uD83D\uDED2 ${biz?.name || 'Shop'}`,
            `\uD83D\uDD11 Ref: *${order.reference_code}*`,
            // F15: with the fees, the price, fees and total to pay replace the balance line (none today).
            ...customerFeeLinesInstead(`\uD83D\uDCB0 Balance Due: *${formatCurrency(order.balance_amount, cc)}*`, 'en', paymentResult.customerFee, (n) => formatCurrency(n, cc)),
            '',
            `\uD83D\uDCB3 Pay the balance to collect your order \uD83D\uDC47`,
            paymentResult.url,
          ].join('\n'),
        });
      }
    } catch (err) {
      logger.error('[REQUEST-BALANCE] WhatsApp send error:', err);
    }

    return NextResponse.json({
      success: true,
      paymentUrl: paymentResult.url,
      balanceAmount: order.balance_amount,
    });
  } catch (error) {
    logger.error('[REQUEST-BALANCE] Error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
