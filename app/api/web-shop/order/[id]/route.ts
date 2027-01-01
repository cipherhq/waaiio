import { NextRequest, NextResponse } from 'next/server';
import { isBusinessWhiteLabel } from '@/lib/whitelabel';
import { managedAccess, bankRpc, managedScope, type ManagedReceipt } from '@/lib/shop/web-bank-service';
import { createServiceClient } from '@/lib/supabase/service';
import { logger } from '@/lib/logger';
import { getRateLimitKey, rateLimitResponseAsync } from '@/lib/rate-limit';
import { returnPageContent, lateDueDate, resolvedReturnPage, isResolvedLateState, type LateReason } from '@/lib/payments/late-payment-words';
import { buildShortMerchantLink } from '@/lib/url';
import { isOrderId, isPaidOrderStatus, maskAddress, phoneLast4 } from './order-view';

/** A stored provider checkout link is offered as "Pay now" only when it points at the provider. */
const PAY_URL_RE = /^https:\/\/(checkout\.paystack\.com|checkout\.stripe\.com)\//i;

type LateView = { state: 'late' | 'payment_review' | 'settled'; heading: string; body: string };

/**
 * GET /api/web-shop/order/[id]
 *
 * The web order page's data (WS-OP1..OP6, WS-R3). Public: the order UUID is the only credential,
 * so only web orders are served, and the phone (last 4) and address (first line) are masked.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    if (!isOrderId(id)) {
      return NextResponse.json({ error: 'Order not found' }, { status: 404 });
    }
    const limited = await rateLimitResponseAsync(getRateLimitKey(request, 'web-order-view'), 60, 60_000);
    if (limited) return limited;

    const supabase = createServiceClient();
    const access = await managedAccess(supabase, request, id);
    if (access.kind === 'denied') return NextResponse.json({ error: 'Order not found' }, { status: 404, headers: { 'Cache-Control': 'private, no-store' } });


    const { data: order, error } = await supabase
      .from('orders')
      .select(`
        id, reference_code, status, total_amount, discount_amount, shipping_cost,
        delivery_phone, delivery_address, channel, created_at, business_id, delivery_zone_id,
        businesses!inner(id, name, slug, bot_code, country_code, subscription_tier, is_whitelabel),
        order_items(quantity, unit_price, variant_label, addons, products(name, image_url))
      `)
      .eq('id', id)
      .eq('channel', 'web')
      .maybeSingle();

    if (error || !order) {
      return NextResponse.json({ error: 'Order not found' }, { status: 404 });
    }

    const biz = order.businesses as unknown as {
      id: string; name: string; slug: string | null; bot_code: string | null; country_code: string | null;
      subscription_tier?: string | null; is_whitelabel?: boolean | null;
    };
    const items = (order.order_items as unknown as Array<{
      quantity: number; unit_price: number; variant_label: string | null;
      addons: Array<{ name?: string; price?: number; quantity?: number }> | null;
      products: { name: string; image_url: string | null } | null;
    }>) || [];

    const [countryRes, zoneRes, paymentsRes, lateRes] = await Promise.all([
      supabase.from('countries').select('currency_code').eq('code', biz.country_code || 'NG').maybeSingle(),
      order.delivery_zone_id
        ? supabase.from('delivery_zones').select('name, is_pickup')
          .eq('id', order.delivery_zone_id).eq('business_id', order.business_id).maybeSingle()
        : Promise.resolve({ data: null }),
      supabase.from('payments')
        .select('id, status, paid_at, created_at, metadata')
        .eq('order_id', id)
        .eq('business_id', order.business_id)
        .order('created_at', { ascending: false })
        .limit(10),
      supabase.from('late_payments')
        .select('kind, reason, state, created_at')
        .eq('order_id', id)
        .eq('business_id', order.business_id)
        .in('kind', ['late', 'payment_review'])
        .order('created_at', { ascending: false })
        .limit(1),
    ]);

    const currency = (countryRes.data as { currency_code?: string } | null)?.currency_code || 'NGN';
    const zone = zoneRes.data as { name: string; is_pickup: boolean } | null;
    const paymentRows = (paymentsRes.data || []) as Array<{
      id: string; status: string; paid_at: string | null; metadata: Record<string, unknown> | null;
    }>;
    const payments = access.kind === 'managed' ? paymentRows.filter(p => p.id === access.tender.winner_payment_id) : paymentRows;
    const successPayment = payments.find(p => p.status === 'success' || p.status === 'refunded');

    // WS-OP6: "Refunded" comes from the payment, never an order status. A completed part refund
    // shows "Partly refunded" (Owner 2026-12-17); a full refund wins over a part one.
    let refunded = payments.some(p => p.status === 'refunded');
    let partlyRefunded = false;
    if (!refunded && successPayment) {
      const { data: refunds } = await supabase
        .from('refunds')
        .select('refund_type')
        .eq('payment_id', successPayment.id)
        .eq('status', 'success');
      const types = ((refunds || []) as Array<{ refund_type: string }>).map(r => r.refund_type);
      refunded = types.includes('full');
      partlyRefunded = !refunded && types.includes('partial');
    }

    // WS-R3: a payment that landed on a closed order, or one under review, shows the approved
    // return-page words (LW3 / LW18, and LW3d once settled).
    let late: LateView | undefined;
    const lateRow = ((lateRes.data || []) as Array<{
      kind: 'late' | 'payment_review'; reason: string; state: string; created_at: string;
    }>)[0];
    if (lateRow) {
      if (isResolvedLateState(lateRow.state)) {
        const w = resolvedReturnPage(biz.name);
        late = { state: 'settled', heading: w.heading, body: w.body };
      } else {
        const w = returnPageContent(lateRow.kind, lateRow.reason as LateReason, {
          ref: order.reference_code || '', biz: biz.name, date: lateDueDate(lateRow.created_at),
        });
        late = { state: lateRow.kind, heading: w.heading, body: w.body };
      }
    }

    const waiting = order.status === 'pending' && !successPayment && !late;
    let payUrl: string | undefined;
    if (waiting) {
      const url = access.kind === 'managed' ? access.status.checkout_url : payments.find(p => p.status === 'pending')?.metadata?.checkout_url;
      if (typeof url === 'string' && PAY_URL_RE.test(url)) payUrl = url;
    }

    const subtotal = items.reduce((sum, item) => {
      let line = Number(item.unit_price) * item.quantity;
      for (const a of Array.isArray(item.addons) ? item.addons : []) {
        line += Number(a.price || 0) * Number(a.quantity || 1);
      }
      return sum + line;
    }, 0);

    const paid = !!successPayment && isPaidOrderStatus(order.status);

    const managedPayment = access.kind === 'managed' ? access.status : undefined;
    let bankInstructions: ManagedReceipt | undefined;
    if (access.kind === 'managed' && access.status.method === 'bank_transfer' && access.status.state === 'open'
      && access.status.offer_state === 'open' && access.status.offer_id && !access.status.accepted_proof_id
      && access.status.bank_deadline && Date.parse(access.status.bank_deadline) > Date.now()) {
      const details = await bankRpc<ManagedReceipt | null>(supabase, 'receipt', {
        ...managedScope(access.tender, access.digest), p_offer: access.status.offer_id,
      });
      if (details?.state === 'open' && !details.accepted_proof_id && Date.parse(details.expires_at) > Date.now()) bankInstructions = details;
    }
    return NextResponse.json({
      id: order.id,
      referenceCode: order.reference_code,
      status: order.status,
      items: items.map(item => ({
        name: item.products?.name || 'Item',
        quantity: item.quantity,
        unitPrice: Number(item.unit_price),
        variantLabel: item.variant_label || undefined,
        addons: Array.isArray(item.addons) && item.addons.length > 0
          ? item.addons.map(a => ({ name: String(a.name || ''), price: Number(a.price || 0), quantity: Number(a.quantity || 1) }))
          : undefined,
      })),
      subtotal,
      discount: Number(order.discount_amount || 0),
      shippingCost: Number(order.shipping_cost || 0),
      total: Number(order.total_amount),
      deliveryZone: zone?.name,
      deliveryAddress: maskAddress(order.delivery_address) || undefined,
      phoneLast4: phoneLast4(order.delivery_phone),
      createdAt: order.created_at,
      paidAt: paid ? successPayment?.paid_at || undefined : undefined,
      businessName: biz.name,
      // /s/<slug> is the shop page; the WhatsApp link uses the bot code. Two different keys.
      businessSlug: biz.slug || '',
      whitelabel: isBusinessWhiteLabel(biz.subscription_tier, biz.is_whitelabel),
      // Owner rule: the shop's waaiio.com/m/ link, never wa.me.
      chatUrl: buildShortMerchantLink(biz.bot_code, biz.id),
      currency,
      countryCode: biz.country_code || 'NG',
      isPickup: zone?.is_pickup === true,
      refunded,
      partlyRefunded,
      receiptAvailable: paid && !refunded,
      canCancel: waiting && (!managedPayment || (managedPayment.state === 'open' && !managedPayment.accepted_proof_id)),
      managedPayment, bankInstructions,
      payUrl,
      late,
    }, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (err) {
    logger.error('[WEB-SHOP] order/[id] error:', (err as Error).message);
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}
