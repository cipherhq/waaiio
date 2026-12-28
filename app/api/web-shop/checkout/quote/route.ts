import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { quoteOrderTax } from '@/lib/tax/server-quote';
import { taxMinorToMajor } from '@/lib/tax/money';
import { bankEligible } from '@/lib/shop/web-bank-service';
import { loadWebCheckoutBusiness } from '@/lib/shop/web-checkout-gate';
import { buildOrderLines, parseCartLines } from '@/lib/shop/web-checkout-lines';
import { availabilityTimezone, localDayIn } from '@/lib/products/availability-today';
import { validatePromoForCheckout } from '@/lib/promotions/checkout-eligibility';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { resolveCustomerFeeForPayment } from '@/lib/payments/customerFeeWriter';

type Json = Record<string, unknown>;
const fail = (status: number, code: string, error: string, extra: Json = {}) =>
  NextResponse.json({ error, code, ...extra }, { status });

/**
 * POST /api/web-shop/checkout/quote — the price the customer will pay, from the same database
 * authority as the order (create_order_atomic preview: no stock, order or promo is touched).
 * The checkout page shows it and sends it back as `expectedTotal`, so a customer is never
 * charged a total they were not shown (WS-C1–C6). When paying by card carries the payment fee,
 * `paymentFee` and `totalToPay` come with it and go back as `expectedPayTotal` (F15, F17).
 * Read-only; no phone code needed.
 */
export async function POST(request: NextRequest) {
  const ipLimit = await rateLimitResponseAsync(getRateLimitKey(request, 'web-quote'), 30, 60_000);
  if (ipLimit) return ipLimit;

  try {
    const body = (await request.json().catch(() => ({}))) as Json;
    const businessId = typeof body.businessId === 'string' && /^[0-9a-f-]{36}$/i.test(body.businessId) ? body.businessId : null;
    const cart = parseCartLines(body.items);
    const zoneId = typeof body.zoneId === 'string' && body.zoneId ? body.zoneId : null;
    const promoCode = typeof body.promoCode === 'string' ? body.promoCode.trim().toUpperCase() : '';
    if (!businessId || !cart) return fail(400, 'INVALID_CART', 'Your cart could not be read. Please review it and try again.');

    const supabase = createServiceClient();
    const biz = await loadWebCheckoutBusiness(supabase, businessId);
    if (!biz) return fail(400, 'NOT_AVAILABLE', 'Online ordering is not available for this shop');

    let zone: { id: string; price: number } | null = null;
    if (zoneId) {
      const { data: z } = await supabase.from('delivery_zones').select('id, price, is_negotiable')
        .eq('id', zoneId).eq('business_id', businessId).eq('is_active', true).maybeSingle();
      if (!z || z.is_negotiable) return fail(400, 'ZONE_UNAVAILABLE', 'This delivery option is no longer available. Choose another.');
      zone = { id: z.id, price: Number(z.price) || 0 };
    }

    const productIds = [...new Set(cart.map(c => c.product_id))];
    const [prodRes, varRes, addonRes] = await Promise.all([
      supabase.from('products')
        .select('id, name, price, is_active, has_variants, min_order_qty, available_days, available_from, available_until')
        .eq('business_id', businessId).in('id', productIds).is('deleted_at', null),
      supabase.from('product_variants').select('id, product_id, label, price, is_active').in('product_id', productIds),
      supabase.from('product_addons')
        .select('id, product_id, name, price, price_type, min_quantity, max_quantity, is_required, is_negotiable')
        .eq('business_id', businessId).in('product_id', productIds).eq('is_active', true),
    ]);
    if (prodRes.error || varRes.error || addonRes.error) return fail(500, 'ERROR', 'Something went wrong, please try again');
    const built = buildOrderLines(cart, {
      products: (prodRes.data || []) as never, variants: (varRes.data || []) as never, addons: (addonRes.data || []) as never,
    }, localDayIn(availabilityTimezone(biz.timezone, biz.country_code)));
    if (!built.ok) {
      const { ok: _ok, code, error, ...extra } = built;
      return fail(code === 'PRICE_CHANGED' ? 409 : 400, code, error, extra);
    }

    let promoCodeId: string | null = null;
    let promoError: string | null = null;
    if (promoCode) {
      const { data: promo } = await supabase.from('promo_codes').select('*')
        .eq('business_id', businessId).eq('code', promoCode).maybeSingle();
      const check = validatePromoForCheckout(promo, {
        businessId, flow: 'ordering', itemIds: built.lines.map(l => l.product_id), subtotal: built.subtotal + built.addonsTotal,
      });
      if (check.ok && promo) promoCodeId = promo.id as string;
      else promoError = check.ok ? 'This promo code is not valid for this business.' : check.reason;
    }

    const quote = await quoteOrderTax(supabase, {
      businessId, userId: null, sessionId: null, items: built.lines,
      shippingCost: zone?.price ?? 0, deliveryZoneId: zone?.id ?? null, promoCodeId,
    });
    const tax = quote.tax_snapshot ? taxMinorToMajor(quote.tax_snapshot.taxAmount, quote.tax_snapshot.currency) : 0;
    // F15: paying by card carries the payment fee when this shop's payments do. Worked out by the
    // same resolver the payment start uses, at the same total, and sent as two amounts only (S9:
    // never a rate or a country's setting). Absent for every shop today, so the page is unchanged.
    // An order that will carry a tax record carries no line (S29), so none is shown for it.
    const cardFee = quote.server_total > 0 && quote.tax_snapshot == null
      ? await resolveCustomerFeeForPayment(supabase, {
        businessId, goodsMajor: quote.server_total, transactionCategory: 'ordering',
      })
      : null;
    return NextResponse.json({
      subtotal: built.subtotal,
      addonsTotal: built.addonsTotal,
      shipping: zone?.price ?? 0,
      discount: quote.server_discount,
      volumeDiscount: quote.server_volume_discount ?? 0,
      tax,
      total: quote.server_total,
      promoApplied: !!promoCodeId,
      promoError,
      ...(await bankEligible(supabase, biz, quote.server_total) ? { bankAvailable: true } : {}),
      ...(cardFee?.fee != null && {
        paymentFee: cardFee.fee,
        totalToPay: Math.round((quote.server_total + cardFee.fee) * 100) / 100,
      }),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : '';
    if (/stock/.test(message.split(':')[0])) return fail(409, 'OUT_OF_STOCK', 'Some items just sold out. Please review your cart.');
    logger.withContext({ op: 'web-checkout.quote', ...safeLogErrorContext(err) }).error('[WEB-SHOP] Quote failed');
    return fail(503, 'PRICE_CHECK_FAILED', 'We could not check prices right now. Please try again.');
  }
}
