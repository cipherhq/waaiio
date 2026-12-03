import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createServiceClient } from '@/lib/supabase/service';
import { getMerchantAccountingHold } from '@/lib/payouts/accounting-hold';
import { logger } from '@/lib/logger';
import { getPlatformFees } from '@/lib/getPlatformFees';
import { resolveTrialStatus } from '@/lib/trial-status';
import { figuresRefused, heldSaleCurrencies, payoutFigures } from '@/lib/payouts/one-sum';
import { getCurrencyCode, type CountryCode, type SubscriptionTier } from '@/lib/constants';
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
    // total_revenue: all completed business revenue regardless of custody (display only)
    const total_revenue = bookingGross + orderGross + invoiceGross - totalRefunds;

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
      return NextResponse.json({ error: 'Unable to verify payout and adjustment balances' }, { status: 503 });
    }

    let paidOut = (payouts || []).reduce((sum, p) => sum + Number(p.net_amount || 0), 0);
    // What the split balance subtracts stays pending + approved (unchanged figure);
    // the shown "Waiting to be paid" counts every open status.
    let pending = (pendingPayouts || []).reduce((sum, p) => sum + Number(p.net_amount || 0), 0);
    const splitDeducted = (pendingPayouts || []).filter(p => p.status === 'pending' || p.status === 'approved')
      .reduce((sum, p) => sum + Number(p.net_amount || 0), 0);
    const allAdjustmentSum = (allAdjustments || []).reduce((sum, a) => sum + Number(a.amount || 0), 0);
    let pendingAdjustments = (pendingAdjustmentRows || []).reduce((sum, a) => sum + Number(a.amount || 0), 0);

    // Payout-basis gross, fees, and net — derived from platform_fees custody classification
    let gross: number;
    let totalFees: number;
    let netAvailable: number;
    let owed = 0; // W6: what the shop owes Waaiio from refunds (platform_managed only; 0 for split)

    if (biz.payout_mode === 'direct_split') {
      // For direct_split, Paystack deducts the fee at gateway level.
      // Use total_revenue as gross and the business's plan rate (the rate checkout
      // charges, Owner decision #958 rule 1) as the fee estimate. Ownership is
      // already established above; fee columns are read with the service client.
      gross = total_revenue;
      const feeService = createServiceClient();
      const { data: feeBiz, error: feeBizError } = await feeService
        .from('businesses')
        .select('subscription_tier, custom_fee_percentage, custom_fee_flat')
        .eq('id', businessId)
        .single();
      if (feeBizError || !feeBiz) {
        return NextResponse.json({ error: 'Unable to verify fee rate' }, { status: 503 });
      }
      const feeTier = (feeBiz.subscription_tier || 'free') as SubscriptionTier;
      const inTrial = await resolveTrialStatus(feeService, businessId, feeTier);
      const { feePercentage: pct } = await getPlatformFees(gross, feeTier, inTrial, {
        feePercentage: feeBiz.custom_fee_percentage != null ? Number(feeBiz.custom_fee_percentage) : null,
        feeFlat: feeBiz.custom_fee_flat != null ? Number(feeBiz.custom_fee_flat) : null,
      });
      totalFees = Math.round(gross * (pct / 100));
      netAvailable = Math.max(0, gross - totalFees - paidOut - splitDeducted + allAdjustmentSum);
    } else {
      // platform_managed: the one sum (refund fix PR 4). The figures come from
      // the database (private.payout_figures), the same function every payout
      // step uses; ownership is established above, so the service client reads them.
      const service = createServiceClient();
      let homeCurrency: string | undefined;
      try { homeCurrency = getCurrencyCode((biz.country_code || '') as CountryCode); } catch { /* unknown country */ }
      // A scalar balance must never silently mix or omit monetary currencies (M468).
      const heldCurrencies = [...(await heldSaleCurrencies(service, businessId)).keys()];
      if (!homeCurrency || heldCurrencies.some(c => c !== homeCurrency)) {
        return NextResponse.json({ error: 'Currency reconciliation required. Available balance cannot safely be represented as one currency.', settlement_held: settlementHeld }, { status: 409 });
      }
      const figures = await payoutFigures(service, businessId, homeCurrency);
      if (figuresRefused(figures)) {
        return NextResponse.json({ error: 'The payout figures for this shop need checking.', reason: figures.refused, settlement_held: settlementHeld }, { status: 409 });
      }
      const { data: openPayouts, error: openError } = await supabase
        .from('business_payouts').select('net_amount, status, transfer_method')
        .eq('business_id', businessId).eq('currency', homeCurrency).in('status', OPEN_PAYOUT_STATUSES);
      if (openError) {
        return NextResponse.json({ error: 'Unable to verify payout and adjustment balances' }, { status: 503 });
      }
      paidOut = (payouts || []).filter(p => p.currency === homeCurrency).reduce((sum, p) => sum + Number(p.net_amount || 0), 0);
      pending = (openPayouts || []).reduce((sum, p) => sum + Number(p.net_amount || 0), 0);
      pendingAdjustments = (pendingAdjustmentRows || []).filter(a => a.currency === homeCurrency).reduce((sum, a) => sum + Number(a.amount || 0), 0);
      gross = figures.sales;
      totalFees = figures.platform_fees + figures.gateway_fees;
      netAvailable = Math.max(0, figures.owed_now);
      // W6: what the shop owes from refunds. Not shown when the debt exists only
      // because approved manual-bank payouts are counted (the unanswered W16 case).
      const approvedManualBank = (openPayouts || [])
        .filter(p => p.status === 'approved' && p.transfer_method === 'manual_bank')
        .reduce((sum, p) => sum + Number(p.net_amount || 0), 0);
      owed = figures.debt_view < 0 && figures.debt_view + approvedManualBank < 0 ? Math.max(0, -figures.debt_view) : 0;
    }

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

    return NextResponse.json({
      settlement_held: settlementHeld,
      total_revenue,      // all completed business revenue (bookings + orders + invoices − refunds)
      gross,              // platform-held gross from platform_fees (platform_managed) or = total_revenue (direct_split)
      fees: totalFees,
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
