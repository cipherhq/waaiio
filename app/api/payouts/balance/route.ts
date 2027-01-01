import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { getMerchantAccountingHold } from '@/lib/payouts/accounting-hold';
import { logger } from '@/lib/logger';
import { readMerchantRecordedFees } from '@/lib/payments/merchant-recorded-report';
import { currentMerchantReportOwner } from '@/lib/payments/merchant-report-owner';
import { figuresRefused, heldSaleCurrencies, payoutFigures } from '@/lib/payouts/one-sum';
import { getCurrencyCode, type CountryCode } from '@/lib/constants';
import { loadCountries } from '@/lib/countries';
import { REVENUE_ORDER_STATUSES, refundComesOffOrderRevenue } from '@/lib/orders/revenue-statuses';

// Payouts not yet paid, stopped or failed: N3 "Waiting to be paid" counts all of them.
const OPEN_PAYOUT_STATUSES = ['pending', 'held', 'approved', 'processing', 'review_required'];

export async function GET(request: NextRequest) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const businessId = request.nextUrl.searchParams.get('business_id');
  if (!businessId) {
    return NextResponse.json({ error: 'Missing business_id' }, { status: 400 });
  }

  // Verify the user owns this business
  const { data: biz } = await supabase
    .from('businesses')
    .select('id, payout_mode, country_code')
    .eq('id', businessId)
    .eq('owner_id', user.id)
    .single();

  if (!biz) {
    return NextResponse.json({ error: 'Business not found' }, { status: 404 });
  }

  try {
    // The hold table is service-only; ownership must be established before this read.
    const settlementHeld = await getMerchantAccountingHold(createServiceClient(), businessId);
    await loadCountries();
    const service = createServiceClient();
    let homeCurrency: string;
    try { homeCurrency = getCurrencyCode((biz.country_code || '') as CountryCode); } catch {
      return NextResponse.json({ error: 'Currency reconciliation required. Available balance cannot safely be represented as one currency.', settlement_held: settlementHeld }, { status: 409 });
    }
    // Provider-owned recorded earnings are independent of held funds. A fee
    // evidence/read gap cannot prevent the canonical held balance from loading.
    const recorded = await readMerchantRecordedFees(service, businessId, homeCurrency, biz.payout_mode === 'direct_split').catch(() => null);
    const connected_earnings = recorded ? { currency: recorded.currency, ...recorded.connected } : null;
    const respondWithReport = async (body: Record<string, unknown>, status = 200) => {
      if (!await currentMerchantReportOwner({ client: supabase, userId: user.id, business: biz })) {
        return NextResponse.json({ error: 'Business access changed' }, { status: 403 });
      }
      return NextResponse.json({ ...body, connected_earnings }, { status, headers: { 'Cache-Control': 'private, no-store' } });
    };
    // Total business revenue from completed bookings/orders/invoices (display metric — all modes)
    const [{ data: bookingPayments }, { data: orderPayments }, { data: invoicePayments }] = await Promise.all([
      supabase
        .from('bookings')
        .select('total_amount, deposit_amount, deposit_status')
        .eq('business_id', businessId)
        .eq('deposit_status', 'paid'),
      supabase
        .from('orders')
        .select('total_amount, status')
        .eq('business_id', businessId)
        // Every paid order, whatever the shop has moved it to since (order-revenue fix).
        .in('status', [...REVENUE_ORDER_STATUSES]),
      supabase
        .from('invoices')
        .select('total_amount, status')
        .eq('business_id', businessId)
        .eq('status', 'paid'),
    ]);

    const bookingGross = (bookingPayments || []).reduce((sum, b) => sum + Number(b.deposit_amount || b.total_amount || 0), 0);
    const orderGross = (orderPayments || []).reduce((sum, o) => sum + Number(o.total_amount || 0), 0);
    const invoiceGross = (invoicePayments || []).reduce((sum, i) => sum + Number(i.total_amount || 0), 0);

    const { data: refunds } = await supabase
      .from('refunds')
      .select('amount, payments(booking_id, order_id, orders!payments_order_id_fkey(status))')
      .eq('business_id', businessId)
      .eq('status', 'success');

    // Refund fix R3: a fully refunded booking is already left out of bookingGross
    // (deposit_status 'refunded'), so its refunds must not come off a second time.
    const refundBookingId = (r: { payments?: unknown }): string | null => {
      const p = (Array.isArray(r.payments) ? r.payments[0] : r.payments) as { booking_id?: string | null } | null | undefined;
      return p?.booking_id ?? null;
    };
    const refundBookingIds = [...new Set((refunds || []).map(refundBookingId).filter((id): id is string => !!id))];
    const droppedBookings = new Set<string>();
    for (let i = 0; i < refundBookingIds.length; i += 200) {
      const { data: dropped } = await supabase
        .from('bookings')
        .select('id')
        .eq('business_id', businessId)
        .eq('deposit_status', 'refunded')
        .in('id', refundBookingIds.slice(i, i + 200));
      for (const b of dropped || []) droppedBookings.add(b.id);
    }
    // Order-revenue fix: a refund of an order that orderGross does not count (for
    // example refunded, then cancelled) must not come off either.
    const refundOrder = (r: { payments?: unknown }) => {
      const p = (Array.isArray(r.payments) ? r.payments[0] : r.payments) as { order_id?: string | null; orders?: unknown } | null | undefined;
      const o = (Array.isArray(p?.orders) ? p?.orders[0] : p?.orders) as { status?: string | null } | null | undefined;
      return { id: p?.order_id ?? null, order: o };
    };
    const totalRefunds = (refunds || [])
      .filter(r => { const id = refundBookingId(r); return !(id && droppedBookings.has(id)); })
      .filter(r => { const { id, order } = refundOrder(r); return refundComesOffOrderRevenue(order, id); })
      .reduce((sum, r) => sum + Number(r.amount || 0), 0);
    // #1760 S15 (Owner Q2 = B): Scan to Pay payments count in total revenue, once each, at the
    // amount the customer paid. A refunded one is counted here and its refund comes off above
    // (it has no booking or order, so refundComesOffOrderRevenue keeps it). Unlike the reads
    // above, a failed read is an error, never a lower total.
    const scanToPayGross = await sumScanToPayRevenue(supabase, businessId);
    if (scanToPayGross === null) {
      return NextResponse.json({ error: 'Failed to fetch balance' }, { status: 500 });
    }
    // total_revenue: all completed business revenue regardless of custody (display only)
    const total_revenue = bookingGross + orderGross + invoiceGross + scanToPayGross - totalRefunds;

    // Payout basis: already-paid and pending payouts (shared across both modes)
    // Adjustments: fetch ALL for the lifetime balance, unapplied-only for display.
    // Prior payouts' net_amount already includes applied adjustments; including them
    // again in the lifetime sum cancels correctly (P1-2 fix).
    const [{ data: payouts, error: paidError }, { data: pendingPayouts, error: pendingError }, { data: allAdjustments, error: adjustmentsError }, { data: pendingAdjustmentRows, error: pendingAdjustmentsError }] = await Promise.all([
      supabase
        .from('business_payouts')
        .select('net_amount, status, currency')
        .eq('business_id', businessId)
        .in('status', ['paid', 'processing']),
      // N3 "Waiting to be paid": every open status (refund fix R3).
      supabase
        .from('business_payouts')
        .select('net_amount, status, currency')
        .eq('business_id', businessId)
        .in('status', OPEN_PAYOUT_STATUSES),
      supabase
        .from('payout_adjustments')
        .select('amount, currency')
        .eq('business_id', businessId),
      supabase
        .from('payout_adjustments')
        .select('amount, currency')
        .eq('business_id', businessId)
        .is('applied_to_payout_id', null),
    ]);

    if (paidError || pendingError || adjustmentsError || pendingAdjustmentsError) {
      return respondWithReport({ error: 'Unable to verify payout and adjustment balances', settlement_held: settlementHeld }, 503);
    }

    let paidOut = (payouts || []).reduce((sum, p) => sum + Number(p.net_amount || 0), 0);
    let pendingAdjustments = (pendingAdjustmentRows || []).reduce((sum, a) => sum + Number(a.amount || 0), 0);

    // Held money is always the existing canonical one sum, even if this shop
    // now routes its new sales directly. Never mix it with connected earnings.
    const heldCurrencies = [...(await heldSaleCurrencies(service, businessId)).keys()];
    if (heldCurrencies.some(c => c !== homeCurrency)) {
      return respondWithReport({ error: 'Currency reconciliation required. Available balance cannot safely be represented as one currency.', settlement_held: settlementHeld }, 409);
    }
    const figures = await payoutFigures(service, businessId, homeCurrency);
    if (figuresRefused(figures)) {
      return respondWithReport({ error: 'The payout figures for this shop need checking.', reason: figures.refused, settlement_held: settlementHeld }, 409);
    }
    const { data: openPayouts, error: openError } = await supabase
      .from('business_payouts').select('net_amount, status, transfer_method')
      .eq('business_id', businessId).eq('currency', homeCurrency).in('status', OPEN_PAYOUT_STATUSES);
    if (openError) {
      return respondWithReport({ error: 'Unable to verify payout and adjustment balances', settlement_held: settlementHeld }, 503);
    }
    paidOut = (payouts || []).filter(p => p.currency === homeCurrency).reduce((sum, p) => sum + Number(p.net_amount || 0), 0);
    const pending = (openPayouts || []).reduce((sum, p) => sum + Number(p.net_amount || 0), 0);
    pendingAdjustments = (pendingAdjustmentRows || []).filter(a => a.currency === homeCurrency).reduce((sum, a) => sum + Number(a.amount || 0), 0);
    const gross = figures.sales;
    const totalFees = figures.platform_fees + figures.gateway_fees;
    const netAvailable = Math.max(0, figures.owed_now);
    // Existing refund debt rule (W6); no amount from external sales is folded in.
    const approvedManualBank = (openPayouts || [])
      .filter(p => p.status === 'approved' && p.transfer_method === 'manual_bank')
      .reduce((sum, p) => sum + Number(p.net_amount || 0), 0);
    const owed = figures.debt_view < 0 && figures.debt_view + approvedManualBank < 0 ? Math.max(0, -figures.debt_view) : 0;

    // Get pending revenue from orders (confirmed but not yet paid)
    const { data: pendingOrders } = await supabase
      .from('orders')
      .select('total_amount')
      .eq('business_id', businessId)
      .in('status', ['confirmed', 'processing', 'shipped', 'ready']);

    const pendingOrderRevenue = (pendingOrders || []).reduce((sum, o) => sum + Number(o.total_amount || 0), 0);

    // Get pending revenue from bookings (confirmed but payment pending)
    const { data: pendingBookings } = await supabase
      .from('bookings')
      .select('total_amount')
      .eq('business_id', businessId)
      .eq('status', 'confirmed');

    const pendingBookingRevenue = (pendingBookings || []).reduce((sum, b) => sum + Number(b.total_amount || 0), 0);

    // Total completed orders and bookings count
    const { count: completedOrderCount } = await supabase
      .from('orders')
      .select('id', { count: 'exact', head: true })
      .eq('business_id', businessId)
      .in('status', [...REVENUE_ORDER_STATUSES]);

    const { count: completedBookingCount } = await supabase
      .from('bookings')
      .select('id', { count: 'exact', head: true })
      .eq('business_id', businessId)
      .eq('status', 'confirmed');

    return respondWithReport({
      settlement_held: settlementHeld,
      total_revenue,      // all completed business revenue (bookings + orders + invoices − refunds)
      gross,              // platform-held gross only; independent of current payout mode
      fees: totalFees,    // legacy combined fee total, retained for existing API consumers
      platform_fees: figures.platform_fees,
      gateway_fees: figures.gateway_fees,
      net_available: netAvailable,
      owed,
      paid_out: paidOut,
      pending_payouts: pending, // N3 "Waiting to be paid"
      pending_adjustments: pendingAdjustments,
      pending_order_revenue: pendingOrderRevenue,
      pending_booking_revenue: pendingBookingRevenue,
      total_orders: completedOrderCount || 0,
      total_bookings: completedBookingCount || 0,
    });
  } catch (error) {
    logger.error('Balance error:', (error as Error).message);
    return NextResponse.json({ error: 'Failed to calculate balance' }, { status: 500 });
  }
}

/**
 * #1760 S15: the sum of this business's successful (or since refunded) Scan to Pay payments:
 * rows with a payment link and no booking, order, invoice, reservation or campaign. Read with the
 * owner's own client (policy "Owners view payments by business", M244). Null on a read error.
 */
async function sumScanToPayRevenue(
  supabase: Awaited<ReturnType<typeof createClient>>, businessId: string,
): Promise<number | null> {
  const PAGE = 1000;
  let total = 0;
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from('payments')
      .select('id, amount')
      .eq('business_id', businessId)
      .in('status', ['success', 'refunded'])
      .not('metadata->>payment_link_id', 'is', null)
      .is('metadata->>order_id', null)
      .is('booking_id', null)
      .is('order_id', null)
      .is('invoice_id', null)
      .is('reservation_id', null)
      .is('campaign_id', null)
      .order('id')
      .range(from, from + PAGE - 1);
    if (error) {
      logger.error('[PAYOUTS] Scan to Pay revenue read failed', { business_id: businessId });
      return null;
    }
    const rows = data || [];
    total += rows.reduce((sum, p) => sum + Number(p.amount || 0), 0);
    if (rows.length < PAGE) return total;
  }
}
