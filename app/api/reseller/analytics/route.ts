import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { logger } from '@/lib/logger';
import { type CurrencyTotals, feeRowCurrency, sumByCurrency, totalsSortKey } from '@/shared/reseller-money';

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const { data: reseller } = await supabase
      .from('resellers')
      .select('id')
      .eq('user_id', user.id)
      .maybeSingle();

    if (!reseller) return NextResponse.json({ error: 'Reseller profile not found' }, { status: 404 });

    // Fetch sub-accounts for this reseller
    const { data: businesses } = await supabase
      .from('businesses')
      .select('id, name, category, status, created_at')
      .eq('reseller_id', reseller.id);

    const accountList = businesses || [];
    const accountIds = accountList.map((b) => b.id);

    // Fetch all platform_fees for this reseller
    const { data: fees } = await supabase
      .from('platform_fees')
      .select('business_id, transaction_amount, reseller_commission, created_at, payments(currency)')
      .eq('reseller_id', reseller.id);

    const allFees = fees || [];

    // Fetch bookings and orders counts per business
    let bookingCounts: Record<string, number> = {};
    let orderCounts: Record<string, number> = {};

    if (accountIds.length > 0) {
      const { data: bookings } = await supabase
        .from('bookings')
        .select('business_id')
        .in('business_id', accountIds);

      for (const b of bookings || []) {
        bookingCounts[b.business_id] = (bookingCounts[b.business_id] || 0) + 1;
      }

      const { data: orders } = await supabase
        .from('orders')
        .select('business_id')
        .in('business_id', accountIds);

      for (const o of orders || []) {
        orderCounts[o.business_id] = (orderCounts[o.business_id] || 0) + 1;
      }
    }

    // Build fee aggregates per business. Amounts are major units, totalled per
    // currency and never summed across currencies (#1108 follow-up).
    type Fee = (typeof allFees)[number];
    const revenueOf = (rows: Fee[]): CurrencyTotals => sumByCurrency(rows, feeRowCurrency, (f) => f.transaction_amount);
    const commissionOf = (rows: Fee[]): CurrencyTotals => sumByCurrency(rows, feeRowCurrency, (f) => f.reseller_commission);
    const feeRowsByBusiness: Record<string, Fee[]> = {};
    const lastActivityByBusiness: Record<string, string> = {};
    for (const fee of allFees) {
      const bid = fee.business_id;
      if (!bid) continue;
      (feeRowsByBusiness[bid] ||= []).push(fee);
      if (!lastActivityByBusiness[bid] || fee.created_at > lastActivityByBusiness[bid]) {
        lastActivityByBusiness[bid] = fee.created_at;
      }
    }

    // Build per-account breakdown
    const accounts = accountList.map((biz) => ({
      id: biz.id,
      name: biz.name,
      category: biz.category,
      status: biz.status,
      total_revenue: revenueOf(feeRowsByBusiness[biz.id] || []),
      total_bookings: bookingCounts[biz.id] ?? 0,
      total_orders: orderCounts[biz.id] ?? 0,
      commission_generated: commissionOf(feeRowsByBusiness[biz.id] || []),
      last_activity: lastActivityByBusiness[biz.id] ?? null,
    }));

    // Monthly trend (last 6 months)
    const now = new Date();
    const monthlyTrend: { month: string; revenue: CurrencyTotals; commission: CurrencyTotals; new_accounts: number }[] = [];

    for (let i = 5; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const monthStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      const monthStart = new Date(d.getFullYear(), d.getMonth(), 1);
      const monthEnd = new Date(d.getFullYear(), d.getMonth() + 1, 1);

      const monthFees = allFees.filter((fee) => {
        const feeDate = new Date(fee.created_at);
        return feeDate >= monthStart && feeDate < monthEnd;
      });
      const revenue = revenueOf(monthFees);
      const commission = commissionOf(monthFees);

      let newAccounts = 0;
      for (const biz of accountList) {
        const bizDate = new Date(biz.created_at);
        if (bizDate >= monthStart && bizDate < monthEnd) {
          newAccounts++;
        }
      }

      monthlyTrend.push({ month: monthStr, revenue, commission, new_accounts: newAccounts });
    }

    // Top 5 accounts by revenue. Accounts group by currency first, so amounts in
    // different currencies are never ranked against each other as one unit.
    const topAccounts = [...accounts]
      .sort((a, b) => totalsSortKey(b.total_revenue).localeCompare(totalsSortKey(a.total_revenue)))
      .slice(0, 5)
      .map((a) => ({ id: a.id, name: a.name, revenue: a.total_revenue }));

    return NextResponse.json({ accounts, monthly_trend: monthlyTrend, top_accounts: topAccounts });
  } catch (err) {
    logger.error('Reseller analytics error', err);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
