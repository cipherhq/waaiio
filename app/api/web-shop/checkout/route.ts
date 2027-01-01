import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { initializePayment } from '@/lib/bot/flows/shared/payment';
import { quoteOrderTax } from '@/lib/tax/server-quote';
import { webCheckoutBlocked } from '@/lib/customer-block';
import { bankEligible, managedRequestAllowed, managedAccess, newReceiptSecret, receiptDigest, setReceiptCookie } from '@/lib/shop/web-bank-service';
import { loadWebCheckoutBusiness } from '@/lib/shop/web-checkout-gate';
import { buildOrderLines, parseCartLines } from '@/lib/shop/web-checkout-lines';
import { resolveWebGuestUser } from '@/lib/shop/web-guest-user';
import { availabilityTimezone, localDayIn } from '@/lib/products/availability-today';
import { validatePromoForCheckout } from '@/lib/promotions/checkout-eligibility';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import type { CountryCode } from '@/lib/constants';

const MAX_NOTES = 500;
const MAX_ADDRESS = 500;
const SOMETHING_WRONG = 'Something went wrong, please try again';

type Json = Record<string, unknown>;
const fail = (status: number, code: string, error: string, extra: Json = {}) =>
  NextResponse.json({ error, code, ...extra }, { status });

/**
 * POST /api/web-shop/checkout (#1201 step 2) — create a web order from a verified phone and
 * start card payment. Everything is checked BEFORE the code token is used; the order, the
 * unpaid-order caps and the token's single use happen in one database transaction
 * (public.svc_web_checkout_place_order), so any failure leaves the code usable for a retry.
 */
export async function POST(request: NextRequest) {
  const ipLimit = await rateLimitResponseAsync(getRateLimitKey(request, 'web-checkout'), 10, 60_000);
  if (ipLimit) return ipLimit;

  const supabase = createServiceClient();
  try {
    const body = (await request.json().catch(() => ({}))) as Json;
    const tokenId = typeof body.tokenId === 'string' && /^[0-9a-f-]{36}$/i.test(body.tokenId) ? body.tokenId : null;
    const businessId = typeof body.businessId === 'string' && /^[0-9a-f-]{36}$/i.test(body.businessId) ? body.businessId : null;
    const cart = parseCartLines(body.items);
    const zoneId = typeof body.zoneId === 'string' && body.zoneId ? body.zoneId : null;
    const address = typeof body.address === 'string' ? body.address.trim() : '';
    // Shops without delivery zones: Delivery or Pickup, as the WhatsApp flow asks (WS-D2).
    const fulfilment = body.fulfilment === 'delivery' || body.fulfilment === 'pickup' ? body.fulfilment : null;
    const notes = typeof body.notes === 'string' ? body.notes.trim() : '';
    const promoCode = typeof body.promoCode === 'string' ? body.promoCode.trim().toUpperCase() : '';
    const expectedTotal = typeof body.expectedTotal === 'number' ? body.expectedTotal : null;
    // F17: the card total the page showed, payment fee included; null when it showed no fee line.
    const expectedPayTotal = typeof body.expectedPayTotal === 'number' ? body.expectedPayTotal : null;

    if (!tokenId || !businessId) return fail(400, 'NOT_VERIFIED', 'Please verify your phone first');
    if (!cart) return fail(400, 'INVALID_CART', 'Your cart could not be read. Please review it and try again.');
    if (notes.length > MAX_NOTES) return fail(400, 'NOTES_TOO_LONG', `Notes can be up to ${MAX_NOTES} characters`);
    if (address.length > MAX_ADDRESS) return fail(400, 'ADDRESS_TOO_LONG', `Address can be up to ${MAX_ADDRESS} characters`);

    // The verified phone token (read only here; it is used up in the order transaction).
    const { data: token } = await supabase.from('web_checkout_tokens')
      .select('id, business_id, phone_e164, phone_verified, name_first, name_last, email, email_verified, expires_at, used_at, order_id')
      .eq('id', tokenId).maybeSingle();
    if (!token || token.business_id !== businessId) return fail(401, 'NOT_VERIFIED', 'Please verify your phone first');
    if (token.used_at && token.order_id) {
      const access = await managedAccess(supabase, request, token.order_id as string);
      if (access.kind !== 'legacy') {
        if (!managedRequestAllowed(request)) return fail(403, 'INVALID_REQUEST', 'Please try again');
        if (access.kind === 'denied' || access.tender.business_id !== businessId) {
          return fail(401, 'RECEIPT_REQUIRED', 'Verify your phone again to open this order', { orderPageUrl: orderPageUrl(token.order_id as string) });
        }
        // Existing managed receipts remain accessible even after merchant/rollout closure.
        return NextResponse.json({ orderId: access.status.order_id, referenceCode: access.status.reference_code,
          orderPageUrl: orderPageUrl(access.status.order_id), paymentUrl: access.status.checkout_url },
        { headers: { 'Cache-Control': 'private, no-store' } });
      }
      const legacyBiz = await loadWebCheckoutBusiness(supabase, businessId);
      if (!legacyBiz) return fail(400, 'NOT_AVAILABLE', 'Online ordering is not available for this shop');
      return startPayment(supabase, legacyBiz, token.order_id as string, token.phone_e164 as string, token.email_verified ? (token.email as string) : null);
    }
    const biz = await loadWebCheckoutBusiness(supabase, businessId);
    if (!biz) return fail(400, 'NOT_AVAILABLE', 'Online ordering is not available for this shop');
    if (token.used_at) return fail(401, 'NOT_VERIFIED', 'Please verify your phone again');
    if (!token.phone_verified) return fail(401, 'NOT_VERIFIED', 'Please verify your phone first');
    if (new Date(token.expires_at as string).getTime() < Date.now()) return fail(401, 'VERIFY_EXPIRED', 'Your verification expired. Please verify your phone again.');

    const phone = token.phone_e164 as string;
    const email = (token.email as string | null) || null;
    const emailVerified = token.email_verified === true;

    if (await webCheckoutBlocked(supabase, {
      route: '/api/web-shop/checkout', businessId, phone, email: email || undefined, countryCode: biz.country_code,
    })) {
      return fail(403, 'NOT_AVAILABLE', 'Online ordering is not available for this shop');
    }

    // Delivery or pickup (WS-D1–D3): the shop's own active, fixed-price zones only.
    const { data: zones, error: zoneErr } = await supabase.from('delivery_zones')
      .select('id, name, price, is_pickup, is_negotiable').eq('business_id', businessId).eq('is_active', true);
    if (zoneErr) return fail(500, 'ERROR', SOMETHING_WRONG);
    let zone: { id: string; name: string; price: number; is_pickup: boolean } | null = null;
    if ((zones || []).length > 0) {
      const z = (zones || []).find(x => x.id === zoneId);
      if (!z) return fail(400, 'ZONE_REQUIRED', 'Choose delivery or pickup');
      if (z.is_negotiable) return fail(400, 'WHATSAPP_ONLY', 'Ask on WhatsApp for delivery to this area');
      zone = { id: z.id, name: z.name, price: Number(z.price) || 0, is_pickup: !!z.is_pickup };
    }
    const noZones = (zones || []).length === 0;
    if (noZones && !fulfilment) return fail(400, 'ZONE_REQUIRED', 'Choose delivery or pickup');
    const isPickup = zone ? zone.is_pickup : fulfilment === 'pickup';
    if (!isPickup && !address) return fail(400, 'ADDRESS_REQUIRED', 'Enter your delivery address');

    // Lines from the database only (names, sizes, add-ons, prices).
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
    if (prodRes.error || varRes.error || addonRes.error) return fail(500, 'ERROR', SOMETHING_WRONG);
    const today = localDayIn(availabilityTimezone(biz.timezone, biz.country_code));
    const built = buildOrderLines(cart, {
      products: (prodRes.data || []) as never, variants: (varRes.data || []) as never, addons: (addonRes.data || []) as never,
    }, today);
    if (!built.ok) {
      const { ok: _ok, code, error, ...extra } = built;
      return fail(code === 'PRICE_CHANGED' ? 409 : 400, code, error, extra);
    }

    // Promo (WS-SEC6): told plainly when it cannot be used; never silently dropped.
    let promoCodeId: string | null = null;
    if (promoCode) {
      const { data: promo } = await supabase.from('promo_codes').select('*')
        .eq('business_id', businessId).eq('code', promoCode).maybeSingle();
      const check = validatePromoForCheckout(promo, {
        businessId, flow: 'ordering', itemIds: built.lines.map(l => l.product_id), subtotal: built.subtotal + built.addonsTotal,
      });
      if (!check.ok || !promo) return fail(400, 'PROMO_INVALID', check.ok ? 'This promo code is not valid for this business.' : check.reason);
      const { count } = await supabase.from('orders').select('id', { count: 'exact', head: true })
        .eq('business_id', businessId).eq('delivery_phone', phone).eq('promo_code_id', promo.id).neq('status', 'cancelled');
      if ((count || 0) > 0) return fail(400, 'PROMO_USED', 'You have already used this promo code.');
      promoCodeId = promo.id as string;
    }

    // The authoritative price (no fallback, ever).
    let quote;
    try {
      quote = await quoteOrderTax(supabase, {
        businessId, userId: null, sessionId: null, items: built.lines,
        shippingCost: zone?.price ?? 0, deliveryZoneId: zone?.id ?? null, promoCodeId,
      });
    } catch (err) {
      return mapOrderError(err, 'quote');
    }
    if (!(quote.server_total > 0)) return fail(400, 'INVALID_TOTAL', 'Order total must be greater than zero');
    if (expectedTotal !== null && Math.abs(expectedTotal - quote.server_total) > 0.001) {
      return fail(409, 'TOTAL_CHANGED', 'Your total has changed. Please check it before paying.', { total: quote.server_total });
    }

    const userId = await resolveWebGuestUser(supabase, {
      phone, email, emailVerified, firstName: token.name_first as string, lastName: token.name_last as string,
    });
    if (!userId) return fail(500, 'ERROR', SOMETHING_WRONG);

    const orderPayload = {
        total_amount: quote.server_total,
        discount_amount: quote.server_discount,
        volume_discount_amount: quote.server_volume_discount ?? 0,
        shipping_cost: zone?.price ?? 0,
        addons_total: built.addonsTotal,
        promo_code_id: promoCodeId,
        delivery_zone_id: zone?.id ?? null,
        delivery_zone_name: zone?.name ?? null,
        delivery_address: isPickup ? null : (address || null),
        // Same marker the WhatsApp flow writes for a pickup without zones.
        notes: noZones && isPickup ? (notes ? `Pickup order — ${notes}` : 'Pickup order') : (notes || null),
        items: built.lines,
        tax_snapshot: quote.tax_snapshot ?? null,
      };
    const method = body.paymentMethod == null ? 'card' : body.paymentMethod;
    if (method !== 'card' && method !== 'bank_transfer') return fail(400, 'INVALID_PAYMENT_METHOD', 'Choose a payment method');
    const managed = await bankEligible(supabase, biz, quote.server_total);
    if (method === 'bank_transfer' && !managed) return fail(409, 'BANK_UNAVAILABLE', 'Bank transfer is not available for this order');
    if (managed) {
      if (!managedRequestAllowed(request)) return fail(403, 'INVALID_REQUEST', 'Please try again');
      // This transaction consumes the verified token and stores only the receipt digest.
      // Any ambiguous RPC outcome requires recovery on retry; it cannot fall back to legacy placement.
      const secret = newReceiptSecret();
      const { data, error } = await supabase.rpc('svc_web_bank_place_647', {
        p_token: tokenId, p_business: businessId, p_customer: userId,
        p_order: orderPayload, p_method: method, p_digest: receiptDigest(secret),
      });
      if (error) return mapOrderError(error, 'place');
      const result = (data || {}) as Json;
      if (result.error === 'managed_admission_disabled' || result.error === 'bank_not_available') {
        return fail(409, 'BANK_UNAVAILABLE', 'This payment method is temporarily unavailable. Please try again.');
      }
      if (result.error) return mapPlaceResult(result, biz);
      if (typeof result.order_id !== 'string') return fail(500, 'ERROR', SOMETHING_WRONG);
      return setReceiptCookie(NextResponse.json({ orderId: result.order_id, referenceCode: result.reference_code,
        orderPageUrl: orderPageUrl(result.order_id), paymentUrl: null }), result.order_id, secret);
    }
    const { data: placed, error: placeErr } = await supabase.rpc('svc_web_checkout_place_order', {
      p_token_id: tokenId, p_business_id: businessId, p_user_id: userId, p_order: orderPayload,
    });
    if (placeErr) return mapOrderError(placeErr, 'place');
    const result = (placed || {}) as Json;
    if (result.error) return mapPlaceResult(result, biz);
    if (!result.order_id) return fail(500, 'ERROR', SOMETHING_WRONG);

    return startPayment(supabase, biz, result.order_id as string, phone, emailVerified ? email : null, expectedPayTotal);
  } catch (err) {
    logger.withContext({ op: 'web-checkout', ...safeLogErrorContext(err) }).error('[WEB-SHOP] checkout error');
    return fail(500, 'ERROR', SOMETHING_WRONG);
  }
}

/**
 * #1742: a same-host path, so the customer stays on the domain they checked out on (waaiio.shop or
 * the app domain). The order's receipt cookie is host-only, set by this response on this host.
 */
function orderPageUrl(orderId: string): string {
  return `/order/${orderId}`;
}

/** Card payment for a pending web order (new, or a repeat submit of the same verified checkout). */
async function startPayment(
  supabase: ReturnType<typeof createServiceClient>,
  biz: { id: string; name: string; country_code: string },
  orderId: string,
  phone: string,
  email: string | null,
  /** The card total the page showed (fee included), when this is a fresh order from the page. */
  expectedPayTotal?: number | null,
) {
  const { data: order } = await supabase.from('orders')
    .select('id, status, total_amount, reference_code, user_id, channel, created_at').eq('id', orderId).eq('business_id', biz.id).maybeSingle();
  if (!order || order.channel !== 'web') return fail(500, 'ERROR', SOMETHING_WRONG);
  const base = { orderId, referenceCode: order.reference_code, orderPageUrl: orderPageUrl(orderId) };
  if (order.status !== 'pending') return NextResponse.json({ ...base, paymentUrl: null });

  const pay = await initializePayment(supabase, {
    orderId,
    userId: order.user_id as string,
    amount: Number(order.total_amount),
    referenceCode: order.reference_code as string,
    businessName: biz.name,
    phone,
    userEmail: email || undefined,
    countryCode: biz.country_code as CountryCode,
    businessId: biz.id,
    confirmationOrigin: 'web',
    transactionCategory: 'ordering',
    skipSaveCard: true,
    paymentSource: 'web_shop',
    // The page closes 33 minutes after the order was made (fixed per order, so retries match).
    checkoutExpiresAt: Math.floor(Date.parse(order.created_at as string) / 1000) + 33 * 60,
  });
  if (!pay) {
    // The order is saved; the order page offers "Pay now" again.
    return fail(502, 'PAYMENT_INIT_FAILED', 'We could not open the payment page. Please try again.', base);
  }
  // F17: the payment page must not open at a total the customer was not shown. The fee is worked
  // out again when the payment starts; if what this payment charges differs from what the page
  // showed, the page shows the new total and asks before opening it. With no fee line on either
  // side (every payment today) this never triggers.
  const charged = pay.customerFee?.total ?? Number(order.total_amount);
  const shown = expectedPayTotal ?? Number(order.total_amount);
  if (expectedPayTotal !== undefined && Math.round(charged * 100) !== Math.round(shown * 100)) {
    return NextResponse.json({
      ...base, paymentUrl: pay.url, paymentReference: pay.reference,
      totalChanged: true, totalToPay: charged, ...(pay.customerFee && { paymentFee: pay.customerFee.fee }),
    });
  }
  return NextResponse.json({ ...base, paymentUrl: pay.url, paymentReference: pay.reference });
}

function mapPlaceResult(result: Json, biz: { bot_code: string }) {
  switch (result.error) {
    case 'unpaid_order_exists':
      return fail(409, 'UNPAID_ORDER_EXISTS', 'You have an order waiting for payment', {
        orderId: result.order_id, orderPageUrl: orderPageUrl(result.order_id as string),
      });
    case 'shop_busy':
      return fail(429, 'SHOP_BUSY', 'This shop is busy right now. Order on WhatsApp.', { botCode: biz.bot_code });
    case 'promo_already_used':
      return fail(400, 'PROMO_USED', 'You have already used this promo code.');
    case 'promo_not_found':
    case 'promo_exhausted':
      return fail(409, 'PROMO_INVALID', 'This promo code is no longer available.');
    case 'not_verified':
    case 'token_not_found':
    case 'token_already_used':
      return fail(401, 'NOT_VERIFIED', 'Please verify your phone again');
    case 'token_expired':
      return fail(401, 'VERIFY_EXPIRED', 'Your verification expired. Please verify your phone again.');
    default:
      return fail(500, 'ERROR', SOMETHING_WRONG);
  }
}

/** Database exceptions arrive as "<code>:<detail>"; only the code is used, never shown raw. */
function mapOrderError(err: unknown, stage: 'quote' | 'place') {
  const message = err instanceof Error ? err.message : String((err as { message?: unknown })?.message ?? '');
  const code = message.split(':')[0].trim();
  if (/stock/.test(code)) return fail(409, 'OUT_OF_STOCK', 'Some items just sold out. Please review your cart.');
  if (/^(product|variant|addon)_(not_found|unavailable|wrong_)/.test(code)) {
    return fail(409, 'ITEM_UNAVAILABLE', 'Some items are no longer available. Please review your cart.');
  }
  if (/^zone/.test(code)) return fail(409, 'ZONE_UNAVAILABLE', 'This delivery option is no longer available. Choose another.');
  if (/^promo_/.test(code)) return fail(409, 'PROMO_INVALID', 'This promo code is no longer available.');
  if (/mismatch|changed/.test(code)) return fail(409, 'TOTAL_CHANGED', 'Your total has changed. Please check it before paying.');
  logger.withContext({ op: `web-checkout.${stage}`, ...safeLogErrorContext(err) }).error('[WEB-SHOP] Order pricing failed');
  return fail(503, 'PRICE_CHECK_FAILED', 'We could not check prices right now. Please try again.');
}
