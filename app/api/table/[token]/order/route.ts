import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { rateLimitResponseAsync, getRateLimitKey } from '@/lib/rate-limit';
import { quoteOrderTax } from '@/lib/tax/server-quote';
import { webCheckoutBlocked } from '@/lib/customer-block';
import { loadWebCheckoutBusiness } from '@/lib/shop/web-checkout-gate';
import { buildOrderLines, parseCartLines } from '@/lib/shop/web-checkout-lines';
import { resolveWebGuestUser } from '@/lib/shop/web-guest-user';
import { availabilityTimezone, localDayIn } from '@/lib/products/availability-today';
import { validatePromoForCheckout } from '@/lib/promotions/checkout-eligibility';
import { hasTablePlan, isTableToken, resolveTableCode, tableClosedNow, TABLE_CODE_GONE, tablePayEnabled } from '@/lib/table-pay/server';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';

const MAX_NOTES = 500;
const SOMETHING_WRONG = 'Something went wrong, please try again';
const NOT_AVAILABLE = 'Online ordering is not available for this shop';

type Json = Record<string, unknown>;
const fail = (status: number, code: string, error: string, extra: Json = {}) =>
  NextResponse.json({ error, code, ...extra }, { status, headers: { 'Cache-Control': 'private, no-store' } });

/**
 * POST /api/table/[token]/order — Waaiio Pay table order (#1757 slice 2a; F13–F16, F33, F34, Q8 A, Q27 B).
 *
 * A guest at a table sends an order to the shop unpaid; it joins the table's open bill. The verified
 * phone code token from web checkout (/api/web-shop/verify/*) is used up by the order, once: a repeat
 * with the same token returns the same order. Stock is taken when the order is sent (Q23 A). No
 * payment starts here: the bill is paid later (Q1 A).
 *
 * Checks, all before the token is used: the table code and table (F10, F11), the web checkout gate
 * (F33), Premium or the trial (F30), opening hours where set (Q27 B), the blocked-customer check
 * (S9), prices from the database only, the promo once per phone (F16). The order, the bill, the
 * stock and the token's single use happen in one database transaction (svc_table_order_place_727).
 *
 * Inert in 2a: no page links here until slice 2b.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  if (!tablePayEnabled()) return NextResponse.json({ error: 'Not found' }, { status: 404 }); // switched off until release
  const ipLimit = await rateLimitResponseAsync(getRateLimitKey(request, 'table-order'), 10, 60_000);
  if (ipLimit) return ipLimit;

  const supabase = createServiceClient();
  try {
    const { token: tableToken } = await params;
    if (!isTableToken(tableToken)) return fail(404, 'CODE_INACTIVE', TABLE_CODE_GONE);
    const body = (await request.json().catch(() => ({}))) as Json;
    const tokenId = typeof body.tokenId === 'string' && /^[0-9a-f-]{36}$/i.test(body.tokenId) ? body.tokenId : null;
    const cart = parseCartLines(body.items);
    const notes = typeof body.notes === 'string' ? body.notes.trim() : '';
    const promoCode = typeof body.promoCode === 'string' ? body.promoCode.trim().toUpperCase() : '';
    const expectedTotal = typeof body.expectedTotal === 'number' ? body.expectedTotal : null;

    if (!tokenId) return fail(400, 'NOT_VERIFIED', 'Please verify your phone first');

    const table = await resolveTableCode(supabase, tableToken);
    if (!table || !table.codeActive || !table.tableOn) return fail(410, 'CODE_INACTIVE', TABLE_CODE_GONE);
    const businessId = table.businessId;

    // The verified phone token (read only here; it is used up in the order transaction).
    const { data: token } = await supabase.from('web_checkout_tokens')
      .select('id, business_id, phone_e164, phone_verified, name_first, name_last, email, email_verified, expires_at, used_at, order_id')
      .eq('id', tokenId).maybeSingle();
    if (!token || token.business_id !== businessId) return fail(401, 'NOT_VERIFIED', 'Please verify your phone first');

    // A repeat of a send that already went through: the database returns the same order, or refuses.
    if (token.used_at) return place(supabase, tableToken, tokenId, null, {}, table.tableName);

    const biz = await loadWebCheckoutBusiness(supabase, businessId);
    if (!biz) return fail(400, 'NOT_AVAILABLE', NOT_AVAILABLE);
    if (!(await hasTablePlan(supabase, businessId))) return fail(403, 'NOT_AVAILABLE', NOT_AVAILABLE);
    if (await tableClosedNow(supabase, businessId, biz.timezone)) return fail(409, 'CLOSED', 'Closed now');

    if (!token.phone_verified) return fail(401, 'NOT_VERIFIED', 'Please verify your phone first');
    if (new Date(token.expires_at as string).getTime() < Date.now()) return fail(401, 'VERIFY_EXPIRED', 'Your verification expired. Please verify your phone again.');
    if (!cart) return fail(400, 'INVALID_CART', 'Your cart could not be read. Please review it and try again.');
    if (notes.length > MAX_NOTES) return fail(400, 'NOTES_TOO_LONG', `Notes can be up to ${MAX_NOTES} characters`);

    const phone = token.phone_e164 as string;
    const email = (token.email as string | null) || null;
    const emailVerified = token.email_verified === true;

    if (await webCheckoutBlocked(supabase, {
      route: '/api/table/order', businessId, phone, email: email || undefined, countryCode: biz.country_code,
    })) {
      return fail(403, 'NOT_AVAILABLE', NOT_AVAILABLE);
    }

    // Lines from the database only (names, sizes, add-ons, prices), as web checkout.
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

    // Promo (F16, WS-SEC6): on the order it is entered on; told plainly when it cannot be used.
    let promoCodeId: string | null = null;
    if (promoCode) {
      const { data: promo } = await supabase.from('promo_codes').select('*')
        .eq('business_id', businessId).eq('code', promoCode).maybeSingle();
      const check = validatePromoForCheckout(promo, {
        businessId, flow: 'ordering', itemIds: built.lines.map(l => l.product_id), subtotal: built.subtotal + built.addonsTotal,
      });
      if (!check.ok || !promo) return fail(400, 'PROMO_INVALID', check.ok ? 'This promo code is not valid for this business.' : check.reason);
      promoCodeId = promo.id as string;
    }

    // The authoritative price (no fallback, ever). No delivery: the order is for the table (F13).
    let quote;
    try {
      quote = await quoteOrderTax(supabase, {
        businessId, userId: null, sessionId: null, items: built.lines,
        shippingCost: 0, deliveryZoneId: null, promoCodeId,
      });
    } catch (err) {
      return mapOrderError(err, 'quote');
    }
    if (!(quote.server_total > 0)) return fail(400, 'INVALID_TOTAL', 'Order total must be greater than zero');
    if (expectedTotal !== null && Math.abs(expectedTotal - quote.server_total) > 0.001) {
      return fail(409, 'TOTAL_CHANGED', 'Your total has changed. Please check it before sending.', { total: quote.server_total });
    }

    const userId = await resolveWebGuestUser(supabase, {
      phone, email, emailVerified, firstName: token.name_first as string, lastName: token.name_last as string,
    });
    if (!userId) return fail(500, 'ERROR', SOMETHING_WRONG);

    return place(supabase, tableToken, tokenId, userId, {
      total_amount: quote.server_total,
      discount_amount: quote.server_discount,
      volume_discount_amount: quote.server_volume_discount ?? 0,
      addons_total: built.addonsTotal,
      promo_code_id: promoCodeId,
      notes: notes || null,
      items: built.lines,
      tax_snapshot: quote.tax_snapshot ?? null,
    }, table.tableName);
  } catch (err) {
    logger.withContext({ op: 'table-order', ...safeLogErrorContext(err) }).error('[TABLE-PAY] order error');
    return fail(500, 'ERROR', SOMETHING_WRONG);
  }
}

async function place(
  supabase: ReturnType<typeof createServiceClient>,
  tableToken: string,
  tokenId: string,
  userId: string | null,
  order: Json,
  tableName: string,
) {
  // A repeat sends no customer: the database answers it from the token, before the customer is needed.
  const { data, error } = await supabase.rpc('svc_table_order_place_727', {
    p_table_token: tableToken, p_token_id: tokenId, p_user_id: userId, p_order: order,
  });
  if (error) return mapOrderError(error, 'place');
  const result = (data || {}) as Json;
  if (result.error) return mapPlaceResult(result);
  if (typeof result.order_id !== 'string' || typeof result.bill_id !== 'string') return fail(500, 'ERROR', SOMETHING_WRONG);
  return NextResponse.json(
    { orderId: result.order_id, referenceCode: result.reference_code, billId: result.bill_id, tableName },
    { headers: { 'Cache-Control': 'private, no-store' } },
  );
}

function mapPlaceResult(result: Json) {
  switch (result.error) {
    case 'code_inactive':
    case 'table_off':
      return fail(410, 'CODE_INACTIVE', TABLE_CODE_GONE);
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
  if (/^promo_/.test(code)) return fail(409, 'PROMO_INVALID', 'This promo code is no longer available.');
  if (/mismatch|changed/.test(code)) return fail(409, 'TOTAL_CHANGED', 'Your total has changed. Please check it before sending.');
  logger.withContext({ op: `table-order.${stage}`, ...safeLogErrorContext(err) }).error('[TABLE-PAY] Order pricing failed');
  return fail(503, 'PRICE_CHECK_FAILED', 'We could not check prices right now. Please try again.');
}
