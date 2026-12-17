import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { initializePayment } from '@/lib/bot/flows/shared/payment';
import { resolveBusinessGateway } from '@/lib/payments/gateway-resolver';
import { quoteOrderTax } from '@/lib/tax/server-quote';
import { isWebOrderingEligible } from '@/lib/shop/web-ordering-eligibility';
import { getEnabledCapabilities } from '@/lib/capabilities/service';
import { webCheckoutBlocked } from '@/lib/customer-block';
import { logger } from '@/lib/logger';
import { availabilityTimezone, localDayIn } from '@/lib/products/availability-today';
import { hasAvailabilityLimit, isAvailableOn } from '@/lib/products/availability';
import type { CountryCode } from '@/lib/constants';

const WEB_CHECKOUT_GATEWAYS = new Set(['paystack', 'stripe']);

interface CheckoutItem {
  product_id: string;
  quantity: number;
  unit_price: number;
  variant_id?: string;
  variant_label?: string;
  addons?: Array<{ id: string; name: string; price: number; quantity: number }> | null;
}

/**
 * POST /api/web-shop/checkout
 *
 * Create a web order from a verified checkout token and initialize payment.
 * Rate limited: 5/min per IP.
 */
export async function POST(request: NextRequest) {
  const ipLimit = await rateLimitResponseAsync(getRateLimitKey(request, 'web-checkout'), 5, 60_000);
  if (ipLimit) return ipLimit;

  try {
    const body = await request.json();
    const { tokenId, items, zoneId, promoCode, address, notes } = body as {
      tokenId: string;
      items: CheckoutItem[];
      zoneId?: string;
      promoCode?: string;
      address?: string;
      notes?: string;
    };

    if (!tokenId || !items?.length) {
      return NextResponse.json({ error: 'Token and items are required' }, { status: 400 });
    }

    if (items.length > 50) {
      return NextResponse.json({ error: 'Too many items' }, { status: 400 });
    }

    const supabase = createServiceClient();

    // Consume the verified checkout token (single-use).
    // svc_web_checkout_consume is SECURITY DEFINER in the private schema;
    // service_role has EXECUTE — use .schema() to reach it.
    const { data: tokenData, error: tokenError } = await (supabase as any)
      .schema('private')
      .rpc('svc_web_checkout_consume', { p_token_id: tokenId });

    if (tokenError || !tokenData) {
      logger.warn('[WEB-SHOP] Token consume failed:', tokenError?.message);
      return NextResponse.json({ error: 'Invalid or expired verification' }, { status: 400 });
    }

    const { phone, first_name, last_name, email, business_id } = tokenData;

    // Verify business is active and has web-eligible gateway
    const { data: biz } = await supabase
      .from('businesses')
      .select('id, name, country_code, bot_code, category, metadata, timezone')
      .eq('id', business_id)
      .eq('status', 'active')
      .single();

    if (!biz) {
      return NextResponse.json({ error: 'Business not found' }, { status: 404 });
    }

    const gwResult = await resolveBusinessGateway(supabase, business_id);
    if (!gwResult.gateway || !WEB_CHECKOUT_GATEWAYS.has(gwResult.gateway)) {
      return NextResponse.json({ error: 'Web checkout not available for this business' }, { status: 400 });
    }

    // Fix 10: recheck web eligibility server-side (customOrderMode/logisticsMode may have changed)
    const bizMeta = (biz.metadata ?? {}) as Record<string, unknown>;
    if (!isWebOrderingEligible({
      gateway: gwResult.gateway,
      countryCode: biz.country_code,
      customOrderMode: !!bizMeta.custom_order_mode,
      logisticsMode: !!bizMeta.logistics_mode,
    })) {
      return NextResponse.json({ error: 'Web checkout not available for this business' }, { status: 400 });
    }

    // Verify the business still has the ordering capability enabled
    const caps = await getEnabledCapabilities(supabase, business_id, biz.category ?? undefined);
    if (!caps.includes('ordering')) {
      return NextResponse.json({ error: 'Ordering is not available for this business' }, { status: 400 });
    }

    // Fix 6: customer-block gate
    if (await webCheckoutBlocked(supabase, {
      route: '/api/web-shop/checkout',
      businessId: business_id,
      phone,
      email,
    })) {
      return NextResponse.json({ error: 'Checkout is not available' }, { status: 403 });
    }

    // Fix 7: require delivery zone when the business has active zones
    if (!zoneId) {
      const { count: zoneCount } = await supabase
        .from('delivery_zones')
        .select('id', { count: 'exact', head: true })
        .eq('business_id', business_id)
        .eq('is_active', true);
      if (zoneCount && zoneCount > 0) {
        return NextResponse.json({ error: 'Delivery zone is required', code: 'ZONE_REQUIRED' }, { status: 400 });
      }
    }

    // Fix 8: only count unpaid web orders within the 30-min hold window
    const thirtyMinAgo = new Date(Date.now() - 30 * 60_000).toISOString();
    const { count: unpaidCount } = await supabase
      .from('orders')
      .select('id', { count: 'exact', head: true })
      .eq('business_id', business_id)
      .eq('status', 'pending')
      .eq('channel', 'web')
      .ilike('delivery_phone', phone)
      .gte('created_at', thirtyMinAgo);

    if (unpaidCount && unpaidCount >= 1) {
      return NextResponse.json({
        error: 'You already have an unpaid order with this business',
        code: 'UNPAID_ORDER_EXISTS',
      }, { status: 409 });
    }

    // Resolve or create auth user (matching public booking pattern WS-I9)
    // Fix 9: only link by email when it was verified on the checkout token
    let userId: string | undefined;
    const emailLower = email ? String(email).trim().toLowerCase() : null;
    const emailVerified = !!tokenData.email_verified;

    if (emailLower && emailVerified) {
      const { data: byEmail } = await supabase
        .from('profiles')
        .select('id')
        .eq('email', emailLower)
        .limit(1)
        .maybeSingle();

      if (byEmail) {
        userId = byEmail.id;
      }
    }

    if (!userId && emailLower && emailVerified) {
      const { data: byPhoneEmail } = await supabase
        .from('profiles')
        .select('id, email')
        .eq('phone', phone)
        .limit(1)
        .maybeSingle();

      if (byPhoneEmail && typeof byPhoneEmail.email === 'string' &&
          byPhoneEmail.email.toLowerCase().trim() === emailLower) {
        userId = byPhoneEmail.id;
      }
    }

    if (!userId) {
      const guestEmail = emailLower || `web+${phone.replace('+', '')}@guest.waaiio.com`;
      const { data: authData, error: authError } = await supabase.auth.admin.createUser({
        email: guestEmail,
        email_confirm: true,
        user_metadata: {
          first_name: first_name || '',
          last_name: last_name || '',
        },
      });

      if (authError || !authData?.user) {
        const { data: retry } = await supabase
          .from('profiles')
          .select('id')
          .eq('email', guestEmail)
          .maybeSingle();
        if (retry) {
          userId = retry.id;
        } else {
          return NextResponse.json({ error: 'Failed to create account' }, { status: 500 });
        }
      } else {
        userId = authData.user.id;
        await supabase.from('profiles').update({
          first_name: first_name || '',
          last_name: last_name || '',
          email: guestEmail,
          phone,
        }).eq('id', authData.user.id);
      }
    }

    // Look up delivery zone if specified
    let zoneName: string | null = null;
    let shippingCost = 0;
    let isPickup = false;

    if (zoneId) {
      const { data: zone } = await supabase
        .from('delivery_zones')
        .select('id, name, price, is_pickup, is_negotiable')
        .eq('id', zoneId)
        .eq('business_id', business_id)
        .single();

      if (!zone) {
        return NextResponse.json({ error: 'Delivery zone not found' }, { status: 400 });
      }
      if (zone.is_negotiable) {
        return NextResponse.json({ error: 'Negotiable zones are not available for web orders' }, { status: 400 });
      }
      zoneName = zone.name;
      shippingCost = zone.price || 0;
      isPickup = zone.is_pickup;
    }

    // Calculate totals
    let subtotal = 0;
    let addonsTotal = 0;
    const itemsJson = items.map(item => {
      subtotal += item.unit_price * item.quantity;
      if (item.addons) {
        for (const a of item.addons) {
          addonsTotal += a.price * a.quantity;
        }
      }
      return {
        product_id: item.product_id,
        quantity: item.quantity,
        unit_price: item.unit_price,
        variant_id: item.variant_id || '',
        variant_label: item.variant_label || '',
        addons: item.addons?.length ? item.addons : null,
      };
    });

    // Verify item prices and minimum quantities
    const productIds = items.map(i => i.product_id);
    const { data: currentProducts } = await supabase
      .from('products')
      .select('id, price, min_order_qty, available_days, available_from, available_until')
      .eq('business_id', business_id)
      .in('id', productIds);

    // Enforce min_order_qty before price checks
    if (currentProducts) {
      const minQtyMap = new Map(currentProducts.map(p => [p.id, (p.min_order_qty as number) || 1]));
      const belowMin: Array<{ product_id: string; quantity: number; min: number }> = [];
      for (const item of items) {
        const minQty = minQtyMap.get(item.product_id) ?? 1;
        if (item.quantity < minQty) {
          belowMin.push({ product_id: item.product_id, quantity: item.quantity, min: minQty });
        }
      }
      if (belowMin.length > 0) {
        return NextResponse.json({
          error: 'Some items do not meet the minimum order quantity.',
          code: 'BELOW_MIN_QTY',
          belowMin,
        }, { status: 400 });
      }

      // Validate selling-date availability (M555 parity)
      const dated = currentProducts.filter(p => hasAvailabilityLimit(p));
      if (dated.length > 0) {
        const tz = availabilityTimezone((biz as any).timezone, biz.country_code);
        const today = localDayIn(tz);
        const unavailable = dated.filter(p => !isAvailableOn(p, today));
        if (unavailable.length > 0) {
          const ids = new Set(unavailable.map(p => p.id));
          return NextResponse.json({
            error: 'Some items are not available today.',
            code: 'NOT_AVAILABLE_TODAY',
            unavailableIds: [...ids],
          }, { status: 400 });
        }
      }

      // Reject products that have required add-ons (must order on WhatsApp)
      const { data: reqAddons } = await supabase
        .from('product_addons')
        .select('product_id')
        .in('product_id', productIds)
        .eq('is_active', true)
        .eq('is_required', true);
      if (reqAddons && reqAddons.length > 0) {
        const reqIds = [...new Set(reqAddons.map(a => a.product_id))];
        return NextResponse.json({
          error: 'Some items require add-ons and must be ordered on WhatsApp.',
          code: 'REQUIRED_ADDONS',
          productIds: reqIds,
        }, { status: 400 });
      }
    }

    const variantIds = items.filter(i => i.variant_id).map(i => i.variant_id!);
    let currentVariants: Array<{ id: string; product_id: string; price: number }> | null = null;
    if (variantIds.length) {
      const { data: vRows } = await supabase
        .from('product_variants')
        .select('id, product_id, price')
        .in('id', variantIds);
      currentVariants = vRows;
    }

    if (currentProducts) {
      const productPriceMap = new Map(currentProducts.map(p => [p.id, p.price]));
      const variantPriceMap = currentVariants
        ? new Map(currentVariants.map(v => [v.id, v.price]))
        : new Map<string, number>();

      const staleItems: Array<{ product_id: string; variant_id?: string; oldPrice: number; newPrice: number }> = [];
      for (const item of items) {
        const dbPrice = item.variant_id
          ? variantPriceMap.get(item.variant_id) ?? productPriceMap.get(item.product_id)
          : productPriceMap.get(item.product_id);
        if (dbPrice !== undefined && Math.abs(dbPrice - item.unit_price) > 0.01) {
          staleItems.push({
            product_id: item.product_id,
            variant_id: item.variant_id,
            oldPrice: item.unit_price,
            newPrice: dbPrice,
          });
        }
      }

      if (staleItems.length > 0) {
        return NextResponse.json({
          error: 'Some prices have changed since you loaded the page. Please review your cart.',
          code: 'PRICE_CHANGED',
          staleItems,
        }, { status: 409 });
      }
    }

    // Validate promo if provided
    let promoCodeId: string | null = null;
    let discount = 0;
    if (promoCode) {
      const { validatePromoForCheckout } = await import('@/lib/promotions/checkout-eligibility');
      const { data: promo } = await supabase
        .from('promo_codes')
        .select('*')
        .eq('business_id', business_id)
        .eq('code', promoCode.toUpperCase().trim())
        .single();

      if (promo) {
        const result = validatePromoForCheckout(
          {
            business_id: promo.business_id,
            discount_type: promo.discount_type,
            discount_value: promo.discount_value,
            is_active: promo.is_active,
            valid_from: promo.start_date,
            valid_until: promo.end_date,
            max_uses: promo.max_uses,
            current_uses: promo.current_uses,
            min_order_amount: promo.min_order_amount,
            applicable_services: promo.applicable_services,
          },
          {
            businessId: business_id,
            subtotal: subtotal + addonsTotal,
            flow: 'ordering',
            itemIds: items.map(i => i.product_id),
          }
        );
        if (result.ok) {
          promoCodeId = promo.id;
          discount = result.discount;
        }
      }
    }

    // Fix 4: get authoritative totals and tax snapshot via preview RPC
    let taxSnapshot: unknown = null;
    let total = subtotal + addonsTotal + shippingCost - discount;
    let volumeDiscount = 0;
    try {
      const quote = await quoteOrderTax(supabase, {
        businessId: business_id,
        userId: userId ?? null,
        sessionId: null,
        items: itemsJson,
        shippingCost,
        deliveryZoneId: zoneId || null,
        promoCodeId: promoCodeId || null,
      });
      taxSnapshot = quote.tax_snapshot ?? null;
      total = quote.server_total;
      discount = quote.server_discount;
      volumeDiscount = quote.server_volume_discount ?? 0;
    } catch {
      // Non-tax businesses: preview may not be required; keep client-calculated total
    }

    if (total <= 0) {
      return NextResponse.json({ error: 'Order total must be greater than zero' }, { status: 400 });
    }

    // Create order via atomic RPC
    const { data: rpcResult, error: rpcError } = await supabase.rpc('create_order_atomic', {
      p_bot_session_id: null,
      p_business_id: business_id,
      p_user_id: userId,
      p_status: 'pending',
      p_delivery_address: address || null,
      p_delivery_phone: phone,
      p_total_amount: total,
      p_discount_amount: discount,
      p_shipping_cost: shippingCost,
      p_promo_code_id: promoCodeId,
      p_channel: 'web',
      p_notes: notes || (isPickup ? 'Pickup order' : null),
      p_delivery_zone_id: zoneId || null,
      p_delivery_zone_name: zoneName,
      p_addons_total: addonsTotal,
      p_volume_discount_amount: volumeDiscount,
      p_pickup_address: null,
      p_dropoff_address: null,
      p_package_description: null,
      p_package_photo_url: null,
      p_items: itemsJson,
      p_referral_id: null,
      p_validate_products: true,
      p_expected_total: total,
      p_expected_tax_snapshot: taxSnapshot,
    });

    if (rpcError || !rpcResult) {
      logger.error('[WEB-SHOP] create_order_atomic failed:', rpcError?.message);
      return NextResponse.json({ error: 'Failed to create order' }, { status: 500 });
    }

    if (rpcResult.error) {
      if (rpcResult.error === 'promo_exhausted') {
        return NextResponse.json({ error: 'Promo code is no longer available', code: 'PROMO_EXHAUSTED' }, { status: 409 });
      }
      return NextResponse.json({ error: 'Order creation failed' }, { status: 500 });
    }

    const orderId = rpcResult.order_id;
    const referenceCode = rpcResult.reference_code;

    // Log web order event
    await supabase.from('web_order_events').insert({
      order_id: orderId,
      type: 'checkout_created',
      metadata: { channel: 'web', token_id: tokenId },
    });

    // Initialize payment
    const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com';
    const payResult = await initializePayment(supabase, {
      orderId,
      userId: userId!,
      amount: total,
      referenceCode,
      businessName: biz.name,
      phone,
      userEmail: emailLower || undefined,
      countryCode: biz.country_code as CountryCode,
      businessId: business_id,
      confirmationOrigin: 'web',
      transactionCategory: 'ordering',
      skipSaveCard: true,
    });

    if (!payResult) {
      return NextResponse.json({
        error: 'Failed to initialize payment',
        orderId,
        orderPageUrl: `${appUrl}/order/${orderId}`,
      }, { status: 500 });
    }

    return NextResponse.json({
      orderId,
      referenceCode,
      paymentUrl: payResult.url,
      paymentReference: payResult.reference,
      orderPageUrl: `${appUrl}/order/${orderId}`,
    });
  } catch (err) {
    logger.error('[WEB-SHOP] checkout error:', (err as Error).message);
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}
