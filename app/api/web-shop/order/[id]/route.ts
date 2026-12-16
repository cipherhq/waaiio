import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { logger } from '@/lib/logger';

/**
 * GET /api/web-shop/order/[id]
 *
 * Read order details for the web order page (WS-O1).
 * Public — no auth required (the order ID is a UUID, hard to guess).
 * Masks phone (last 4) and address (first line only) per WS-O3.
 */
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;

    if (!id || typeof id !== 'string') {
      return NextResponse.json({ error: 'Order ID required' }, { status: 400 });
    }

    const supabase = createServiceClient();

    const { data: order, error } = await supabase
      .from('orders')
      .select(`
        id, reference_code, status, total_amount, discount_amount, shipping_cost,
        delivery_phone, delivery_address, channel, notes, created_at, updated_at,
        business_id, delivery_zone_id,
        businesses!inner(id, name, bot_code, country_code, phone),
        order_items(id, product_id, quantity, unit_price, variant_id, variant_label, addons,
          products(name, image_url))
      `)
      .eq('id', id)
      .eq('channel', 'web')
      .single();

    if (error || !order) {
      return NextResponse.json({ error: 'Order not found' }, { status: 404 });
    }

    const biz = order.businesses as any;
    const items = (order.order_items as any[]) || [];

    // Fix 5: currency lives on countries table, not businesses
    const { data: countryRow } = await supabase
      .from('countries')
      .select('currency_code')
      .eq('code', biz.country_code)
      .maybeSingle();
    const currency = countryRow?.currency_code || 'NGN';

    // Mask phone: show last 4 digits only
    const phone = order.delivery_phone || '';
    const phoneLast4 = phone.length >= 4 ? phone.slice(-4) : phone;

    // Mask address: first line only
    const fullAddress = order.delivery_address || '';
    const addressFirstLine = fullAddress.split('\n')[0] || '';

    // Look up delivery zone name if present
    let deliveryZone: string | undefined;
    let isPickup = false;
    if (order.delivery_zone_id) {
      const { data: zone } = await supabase
        .from('delivery_zones')
        .select('name, is_pickup')
        .eq('id', order.delivery_zone_id)
        .single();
      if (zone) {
        deliveryZone = zone.name;
        isPickup = zone.is_pickup;
      }
    }

    // Check payment status
    const { data: payment } = await supabase
      .from('payments')
      .select('id, status, paid_at')
      .eq('order_id', id)
      .eq('status', 'success')
      .limit(1)
      .maybeSingle();

    const subtotal = items.reduce((sum: number, item: any) => {
      let itemTotal = item.unit_price * item.quantity;
      if (item.addons && Array.isArray(item.addons)) {
        for (const addon of item.addons) {
          itemTotal += (addon.price || 0) * (addon.quantity || 1);
        }
      }
      return sum + itemTotal;
    }, 0);

    return NextResponse.json({
      id: order.id,
      referenceCode: order.reference_code,
      status: order.status,
      items: items.map((item: any) => ({
        name: item.products?.name || 'Unknown',
        quantity: item.quantity,
        unitPrice: item.unit_price,
        variantLabel: item.variant_label || undefined,
        imageUrl: item.products?.image_url || undefined,
        addons: item.addons && Array.isArray(item.addons) && item.addons.length > 0
          ? item.addons.map((a: any) => ({ name: a.name, price: a.price, quantity: a.quantity || 1 }))
          : undefined,
      })),
      subtotal,
      discount: order.discount_amount || 0,
      shippingCost: order.shipping_cost || 0,
      total: order.total_amount,
      deliveryZone,
      deliveryAddress: addressFirstLine || undefined,
      phoneLast4,
      createdAt: order.created_at,
      paidAt: payment?.paid_at || undefined,
      businessName: biz.name,
      businessSlug: biz.bot_code,
      businessPhone: biz.phone || undefined,
      currency,
      countryCode: biz.country_code || 'NG',
      isPickup,
    });
  } catch (err) {
    logger.error('[WEB-SHOP] order/[id] error:', (err as Error).message);
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}
