import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { logger } from '@/lib/logger';
import { feeRowCurrency, sumByCurrency } from '@/shared/reseller-money';

export async function GET() {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const { data: reseller } = await supabase
      .from('resellers')
      .select('*')
      .eq('user_id', user.id)
      .maybeSingle();

    if (!reseller) return NextResponse.json({ error: 'Reseller profile not found' }, { status: 404 });

    // Count sub-accounts by status
    const { count: totalAccounts } = await supabase
      .from('businesses')
      .select('id', { count: 'exact', head: true })
      .eq('reseller_id', reseller.id);

    const { count: activeAccounts } = await supabase
      .from('businesses')
      .select('id', { count: 'exact', head: true })
      .eq('reseller_id', reseller.id)
      .eq('status', 'active');

    const suspendedAccounts = (totalAccounts ?? 0) - (activeAccounts ?? 0);

    // Revenue + commission from platform_fees: major units, per currency (#1108 follow-up)
    const now = new Date();
    const thisMonthStart = new Date(now.getFullYear(), now.getMonth(), 1).toISOString();
    const lastMonthStart = new Date(now.getFullYear(), now.getMonth() - 1, 1).toISOString();
    const lastMonthEnd = thisMonthStart;

    // All-time totals
    const { data: allTimeFees } = await supabase
      .from('platform_fees')
      .select('transaction_amount, reseller_commission, payments(currency)')
      .eq('reseller_id', reseller.id);

    const totalRevenue = sumByCurrency(allTimeFees || [], feeRowCurrency, f => f.transaction_amount);
    const totalCommission = sumByCurrency(allTimeFees || [], feeRowCurrency, f => f.reseller_commission);

    // This month
    const { data: thisMonthFees } = await supabase
      .from('platform_fees')
      .select('transaction_amount, reseller_commission, payments(currency)')
      .eq('reseller_id', reseller.id)
      .gte('created_at', thisMonthStart);

    const thisMonthRevenue = sumByCurrency(thisMonthFees || [], feeRowCurrency, f => f.transaction_amount);
    const thisMonthCommission = sumByCurrency(thisMonthFees || [], feeRowCurrency, f => f.reseller_commission);

    // Last month
    const { data: lastMonthFees } = await supabase
      .from('platform_fees')
      .select('transaction_amount, reseller_commission, payments(currency)')
      .eq('reseller_id', reseller.id)
      .gte('created_at', lastMonthStart)
      .lt('created_at', lastMonthEnd);

    const lastMonthRevenue = sumByCurrency(lastMonthFees || [], feeRowCurrency, f => f.transaction_amount);
    const lastMonthCommission = sumByCurrency(lastMonthFees || [], feeRowCurrency, f => f.reseller_commission);

    return NextResponse.json({
      stats: {
        accounts: {
          total: totalAccounts ?? 0,
          active: activeAccounts ?? 0,
          suspended: suspendedAccounts,
        },
        revenue: {
          total: totalRevenue,
          this_month: thisMonthRevenue,
          last_month: lastMonthRevenue,
        },
        commission: {
          total: totalCommission,
          this_month: thisMonthCommission,
          last_month: lastMonthCommission,
        },
        reseller: {
          commission_percentage: reseller.commission_percentage,
          billing_type: reseller.billing_type,
          max_sub_accounts: reseller.max_sub_accounts,
        },
      },
    });
  } catch {
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
