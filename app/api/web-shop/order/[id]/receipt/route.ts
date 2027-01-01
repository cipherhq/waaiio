import { NextRequest, NextResponse } from 'next/server';
import { managedAccess, bankRpc } from '@/lib/shop/web-bank-service';
import { createServiceClient } from '@/lib/supabase/service';
import { logger } from '@/lib/logger';
import { getRateLimitKey, rateLimitResponseAsync } from '@/lib/rate-limit';
import { generateReceiptPdf } from '@/lib/pdf/receipt-generator';
import { ORDER_ITEMS_SELECT, toOrderLineItems, loadEntityReceiptTax } from '@/lib/receipts/line-items';
import { buildReceiptTax } from '@/lib/tax/receipt';
import { getEntityBalance } from '@/lib/payments/entity-balance';
import { type CountryCode, type SubscriptionTier } from '@/lib/constants';
import { isBusinessWhiteLabel } from '@/lib/whitelabel';
import { isOrderId, isPaidOrderStatus, phoneLast4 } from '../order-view';

/**
 * GET /api/web-shop/order/[id]/receipt
 *
 * WS-OP5 / WS-X2: the PDF receipt for a paid web order, from the existing generateReceiptPdf, built
 * the same way as the WhatsApp "receipt" command's order receipt (lib/receipts/generate-direct.ts).
 * Paid orders only. The order UUID is the only credential, so the phone on the PDF is masked.
 *
 * Email seam (WS-OP5): an email receipt for a confirmed email would reuse this same PDF; it is
 * not sent from here.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  if (!isOrderId(id)) return NextResponse.json({ error: 'Order not found' }, { status: 404 });
  const limited = await rateLimitResponseAsync(getRateLimitKey(request, 'web-order-receipt'), 10, 60_000);
  if (limited) return limited;

  try {
    const supabase = createServiceClient();
    const access = await managedAccess(supabase, request, id);
    if (access.kind === 'denied') return NextResponse.json({ error: 'Order not found' }, { status: 404, headers: { 'Cache-Control': 'private, no-store' } });

    const { data: order, error } = await supabase
      .from('orders')
      .select(`id, business_id, tax_snapshot, reference_code, status, total_amount, created_at, delivery_phone,
        businesses!inner(name, country_code, subscription_tier, is_whitelabel, logo_url), ${ORDER_ITEMS_SELECT}`)
      .eq('id', id)
      .eq('channel', 'web')
      .maybeSingle();
    if (error) return NextResponse.json({ error: 'Try again' }, { status: 503 });
    if (!order) return NextResponse.json({ error: 'Order not found' }, { status: 404 });

    if (access.kind === 'managed' && !access.tender.winner_payment_id) return NextResponse.json({ error: 'The receipt is ready once the order is paid' }, { status: 409 });
    let paidQuery = supabase
      .from('payments')
      .select('id, currency, paid_at')
      .eq('order_id', id)
      .eq('business_id', order.business_id)
      .eq('status', 'success');
    if (access.kind === 'managed') paidQuery = paidQuery.eq('id', access.tender.winner_payment_id);
    const { data: paid } = await paidQuery
      .order('paid_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (!paid || !isPaidOrderStatus(order.status as string)) {
      return NextResponse.json({ error: 'The receipt is ready once the order is paid' }, { status: 409 });
    }

    const biz = order.businesses as unknown as {
      name: string; country_code: string | null; subscription_tier: string | null; is_whitelabel?: boolean | null; logo_url: string | null;
    };

    // The buyer's name from the code-verified checkout (web_checkout_tokens.order_id, M636).
    const token = access.kind === 'managed'
      ? await bankRpc<{ name_first: string; name_last: string } | null>(supabase, 'receipt_contact', {
        p_business: access.tender.business_id, p_order: id, p_payment: paid.id,
      })
      : (await supabase.from('web_checkout_tokens').select('name_first, name_last').eq('order_id', id)
        .eq('business_id', order.business_id).maybeSingle()).data;
    if (access.kind === 'managed' && !token) return NextResponse.json({ error: 'The receipt is ready once the order is paid' }, { status: 409 });
    const customerName = [token?.name_first, token?.name_last].filter(Boolean).join(' ') || 'Customer';

    let amount = Number(order.total_amount || 0);
    let totalDue: number | undefined;
    let balanceDue: number | undefined;
    let items = toOrderLineItems((order as Record<string, unknown>).order_items);
    let serviceName = 'Order';
    let tax;
    if (order.tax_snapshot != null) {
      const total = Number(order.total_amount || 0);
      const balance = await getEntityBalance(supabase, { orderId: id, totalAmount: total });
      if (balance && balance.balanceDue > 0 && balance.netPaid > 0) {
        amount = balance.netPaid; totalDue = total; balanceDue = balance.balanceDue;
      }
      tax = await loadEntityReceiptTax(supabase, {
        snapshot: order.tax_snapshot, businessId: order.business_id as string, entityId: id, entityColumn: 'order_id', paidAmount: amount,
      });
      if (tax) {
        items = buildReceiptTax(tax, amount).items;
        serviceName = items.length === 1 ? items[0].name : 'Purchase';
      }
    }

    const tier = (biz.subscription_tier || 'free') as SubscriptionTier;
    const last4 = phoneLast4(order.delivery_phone as string | null);
    const pdf = await generateReceiptPdf({
      businessName: biz.name || 'Business',
      referenceCode: (order.reference_code as string) || '-',
      date: (paid.paid_at as string) || (order.created_at as string),
      serviceName,
      amount,
      paymentStatus: 'success',
      customerName,
      customerPhone: last4 ? `****${last4}` : '',
      countryCode: (biz.country_code || 'NG') as CountryCode,
      whitelabel: isBusinessWhiteLabel(tier, biz.is_whitelabel),
      logoUrl: biz.logo_url || undefined,
      currencyCode: (paid.currency as string) || undefined,
      items,
      tax,
      totalDue,
      balanceDue,
    });

    const ref = String(order.reference_code || 'order').replace(/[^A-Za-z0-9-]/g, '');
    return new NextResponse(new Uint8Array(pdf), {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="receipt-${ref}.pdf"`,
        'Cache-Control': 'private, no-store',
      },
    });
  } catch (err) {
    logger.error('[WEB-SHOP] receipt error', { orderId: id, error: (err as Error).message });
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}
