import { useEffect, useRef, useState } from 'react';
import { adminDb } from '@/lib/supabase';
import { useAdminSession } from '@/components/AdminLayout';
import { Pagination } from '@/components/Pagination';
import { SortableTh } from '@/components/SortableTh';
import { useTableSort } from '@/lib/tableSort';
import { StatusBadge } from '@/components/StatusBadge';
import { DetailModal, DetailRow } from '@/components/DetailModal';
import { SummaryCard } from '@/components/SummaryCard';
import { fmtCurrency } from '@/lib/formatters';
import {
  type CurrencyTotals, UNKNOWN_CURRENCY, addTotals, feeRowCurrency, formatTotals,
  hasAnyAmount, subtractTotalsFloorZero, sumByCurrency, totalsSortKey,
} from '@shared/reseller-money';
import { DollarSign, Wallet, TrendingUp, Search, AlertCircle } from 'lucide-react';

interface ResellerFinancial {
  id: string;
  company_name: string;
  tier: string;
  status: string;
  commission_percentage: number;
  active_sub_accounts: number;
  // Per-currency totals in major units (#1108 follow-up): never summed across currencies.
  total_revenue: CurrencyTotals;
  total_commission_earned: CurrencyTotals;
  total_commission_paid: CurrencyTotals;
  commission_owed: CurrencyTotals;
}

interface MonthlyBreakdown {
  month: string;
  revenue: CurrencyTotals;
  commission: CurrencyTotals;
}

// Amounts are stored in major units; fmtCurrency formats major units directly.
function fmtMoney(amount: number, currency: string): string {
  return currency === UNKNOWN_CURRENCY ? `${amount.toFixed(2)} (currency unknown)` : fmtCurrency(amount, currency);
}
const fmtTotals = (t: CurrencyTotals) => formatTotals(t, fmtMoney);

const PER_PAGE = 20;

export default function ResellerFinancials() {
  const adminSession = useAdminSession();
  const role = adminSession?.role;

  // Role guard: admin + finance only
  if (role !== 'admin' && role !== 'finance') {
    return (
      <div className="flex flex-col items-center justify-center py-20 text-center">
        <AlertCircle className="h-12 w-12 text-red-400 mb-4" />
        <h2 className="text-xl font-semibold text-gray-900">Access Denied</h2>
        <p className="text-sm text-gray-500 mt-2">This page is restricted to admin and finance roles.</p>
      </div>
    );
  }

  const [resellers, setResellers] = useState<ResellerFinancial[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [tierFilter, setTierFilter] = useState('all');
  const [page, setPage] = useState(1);

  // Detail modal
  const [selected, setSelected] = useState<ResellerFinancial | null>(null);
  const [monthlyData, setMonthlyData] = useState<MonthlyBreakdown[]>([]);
  const [monthlyLoading, setMonthlyLoading] = useState(false);

  const [loadError, setLoadError] = useState('');
  const [monthlyError, setMonthlyError] = useState('');
  const overviewGeneration = useRef(0);
  const monthlyGeneration = useRef(0);

  // Summary totals
  const totalPlatformRevenue = resellers.reduce((sum, r) => addTotals(sum, r.total_revenue), {} as CurrencyTotals);
  const totalCommissionEarned = resellers.reduce((sum, r) => addTotals(sum, r.total_commission_earned), {} as CurrencyTotals);
  const totalCommissionPaid = resellers.reduce((sum, r) => addTotals(sum, r.total_commission_paid), {} as CurrencyTotals);
  const totalOutstanding = resellers.reduce((sum, r) => addTotals(sum, r.commission_owed), {} as CurrencyTotals);

  useEffect(() => {
    loadFinancials();
    return () => { overviewGeneration.current++; monthlyGeneration.current++; };
  }, []);

  async function loadFinancials() {
    const generation = ++overviewGeneration.current;
    monthlyGeneration.current++;
    setSelected(null);
    setLoading(true);
    setLoadError('');
    setResellers([]);
    try {
      // Fetch all resellers
      const { data: rows, error } = await adminDb
        .from('resellers')
        .select('id, company_name, billing_type, commission_percentage, status, created_at, tier')
        .order('created_at', { ascending: false });

      if (error || !Array.isArray(rows)) throw new Error('Resellers unavailable');
      if (rows.length === 0) {
        if (generation === overviewGeneration.current) setResellers([]);
        return;
      }

      const resellerIds = rows.map(r => r.id);

      // Count active sub-accounts per reseller
      const { data: subAccounts, error: subError } = await adminDb
        .from('businesses')
        .select('reseller_id')
        .in('reseller_id', resellerIds)
        .eq('status', 'active');

      if (subError || !Array.isArray(subAccounts)) throw new Error('Sub-accounts unavailable');
      const subCountMap = new Map<string, number>();
      if (subAccounts) {
        for (const row of subAccounts) {
          if (row.reseller_id) {
            subCountMap.set(row.reseller_id, (subCountMap.get(row.reseller_id) || 0) + 1);
          }
        }
      }

      // Aggregate platform_fees by reseller_id
      const { data: feeRows, error: feeError } = await adminDb
        .from('platform_fees')
        .select('reseller_id, transaction_amount, reseller_commission, payments(currency)')
        .in('reseller_id', resellerIds);

      if (feeError || !Array.isArray(feeRows)) throw new Error('Fees unavailable');
      const feesByReseller = new Map<string, typeof feeRows>();
      for (const f of feeRows) {
        if (f.reseller_id) feesByReseller.set(f.reseller_id, [...(feesByReseller.get(f.reseller_id) || []), f]);
      }

      // Aggregate paid payouts per reseller
      const { data: payoutRows, error: payoutError } = await adminDb
        .from('reseller_payouts')
        .select('reseller_id, net_amount, currency')
        .eq('status', 'paid')
        .in('reseller_id', resellerIds);

      if (payoutError || !Array.isArray(payoutRows)) throw new Error('Payouts unavailable');

      const enriched: ResellerFinancial[] = rows.map(r => {
        const fees = feesByReseller.get(r.id) || [];
        const earned = sumByCurrency(fees, feeRowCurrency, f => f.reseller_commission);
        const paid = sumByCurrency(payoutRows.filter(p => p.reseller_id === r.id), p => p.currency, p => p.net_amount);
        return {
          id: r.id,
          company_name: r.company_name,
          tier: r.tier || 'starter',
          status: r.status,
          commission_percentage: r.commission_percentage,
          active_sub_accounts: subCountMap.get(r.id) || 0,
          total_revenue: sumByCurrency(fees, feeRowCurrency, f => f.transaction_amount),
          total_commission_earned: earned,
          total_commission_paid: paid,
          commission_owed: subtractTotalsFloorZero(earned, paid),
        };
      });

      if (generation === overviewGeneration.current) setResellers(enriched);
    } catch {
      if (generation === overviewGeneration.current) setLoadError('Financial overview unavailable. Retry to load a complete snapshot.');
    } finally {
      if (generation === overviewGeneration.current) setLoading(false);
    }
  }

  async function loadMonthlyBreakdown(resellerId: string) {
    const generation = ++monthlyGeneration.current;
    setMonthlyError('');
    setMonthlyLoading(true);
    setMonthlyData([]);
    try {
      const { data: feeRows, error: feeError } = await adminDb
        .from('platform_fees')
        .select('transaction_amount, reseller_commission, created_at, payments(currency)')
        .eq('reseller_id', resellerId)
        .order('created_at', { ascending: true });

      if (feeError || !Array.isArray(feeRows)) throw new Error('Monthly fees unavailable');

      // Group by YYYY-MM
      const monthMap = new Map<string, typeof feeRows>();
      for (const f of feeRows) {
        const month = new Date(f.created_at).toISOString().slice(0, 7); // YYYY-MM
        monthMap.set(month, [...(monthMap.get(month) || []), f]);
      }

      const breakdown: MonthlyBreakdown[] = Array.from(monthMap.entries())
        .sort(([a], [b]) => b.localeCompare(a)) // newest first
        .map(([month, rows]) => ({
          month,
          revenue: sumByCurrency(rows, feeRowCurrency, f => f.transaction_amount),
          commission: sumByCurrency(rows, feeRowCurrency, f => f.reseller_commission),
        }));

      if (generation === monthlyGeneration.current) setMonthlyData(breakdown);
    } catch {
      if (generation === monthlyGeneration.current) setMonthlyError('Monthly breakdown unavailable.');
    } finally {
      if (generation === monthlyGeneration.current) setMonthlyLoading(false);
    }
  }

  function handleRowClick(r: ResellerFinancial) {
    setSelected(r);
    loadMonthlyBreakdown(r.id);
  }

  function formatMonth(ym: string): string {
    const [year, month] = ym.split('-');
    const date = new Date(parseInt(year), parseInt(month) - 1);
    return date.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
  }

  // Filtering
  const filtered = resellers.filter(r => {
    if (tierFilter !== 'all' && r.tier !== tierFilter) return false;
    if (search) {
      const q = search.toLowerCase();
      return r.company_name.toLowerCase().includes(q);
    }
    return true;
  });

  const totalPages = Math.max(1, Math.ceil(filtered.length / PER_PAGE));

  const tierLabel: Record<string, string> = {
    starter: 'Starter',
    professional: 'Professional',
    enterprise: 'Enterprise',
  };

  const { sorted, sortProps } = useTableSort(filtered, {
    company: r => r.company_name,
    tier: r => tierLabel[r.tier] || r.tier,
    subAccounts: r => r.active_sub_accounts,
    revenue: r => totalsSortKey(r.total_revenue),
    earned: r => totalsSortKey(r.total_commission_earned),
    owed: r => totalsSortKey(r.commission_owed),
    status: r => r.status,
  }, { onSortChange: () => setPage(1) });
  const paginated = sorted.slice((page - 1) * PER_PAGE, page * PER_PAGE);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-gray-900">Reseller Financials</h1>
        <p className="text-sm text-gray-500 mt-1">Financial overview of all reseller partners.</p>
      </div>

      <button onClick={loadFinancials} className="text-sm text-brand">Refresh financials</button>
      {loadError && <p role="alert">{loadError} <button onClick={loadFinancials}>Retry financials</button></p>}
      {/* Summary cards */}
      {!loading && !loadError && (
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <SummaryCard label="Total Platform Revenue" value={fmtTotals(totalPlatformRevenue)} icon={DollarSign} color="blue" />
        <SummaryCard label="Total Commission Earned" value={fmtTotals(totalCommissionEarned)} icon={TrendingUp} color="green" />
        <SummaryCard label="Total Commission Paid" value={fmtTotals(totalCommissionPaid)} icon={Wallet} color="purple" />
        <SummaryCard label="Outstanding Balance" value={fmtTotals(totalOutstanding)} icon={AlertCircle} color={hasAnyAmount(totalOutstanding) ? 'yellow' : 'green'} />
      </div>

      )}
      {/* Filters */}
      <div className="flex flex-wrap gap-3">
        <div className="relative flex-1 min-w-[200px]">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
          <input
            type="text"
            placeholder="Search by company name..."
            value={search}
            onChange={e => { setSearch(e.target.value); setPage(1); }}
            className="w-full rounded-xl border border-gray-300 py-2.5 pl-10 pr-4 text-sm focus:border-brand focus:outline-none focus:ring-1 focus:ring-brand"
          />
        </div>
        <select
          value={tierFilter}
          onChange={e => { setTierFilter(e.target.value); setPage(1); }}
          className="rounded-xl border border-gray-300 px-3 py-2.5 text-sm focus:border-brand focus:outline-none"
        >
          <option value="all">All Tiers</option>
          <option value="starter">Starter</option>
          <option value="professional">Professional</option>
          <option value="enterprise">Enterprise</option>
        </select>
      </div>

      {/* Table */}
      <div className="overflow-x-auto rounded-xl border border-gray-200 bg-white">
        <table className="w-full text-sm">
          <thead className="border-b border-gray-200 bg-gray-50">
            <tr>
              <SortableTh {...sortProps('company')} className="px-4 py-3 text-left font-medium text-gray-600">Company Name</SortableTh>
              <SortableTh {...sortProps('tier')} className="px-4 py-3 text-left font-medium text-gray-600">Tier</SortableTh>
              <SortableTh {...sortProps('subAccounts')} className="px-4 py-3 text-center font-medium text-gray-600">Active Sub-Accounts</SortableTh>
              <SortableTh {...sortProps('revenue')} className="px-4 py-3 text-right font-medium text-gray-600">Total Revenue</SortableTh>
              <SortableTh {...sortProps('earned')} className="px-4 py-3 text-right font-medium text-gray-600">Commission Earned</SortableTh>
              <SortableTh {...sortProps('owed')} className="px-4 py-3 text-right font-medium text-gray-600">Commission Owed</SortableTh>
              <SortableTh {...sortProps('status')} className="px-4 py-3 text-center font-medium text-gray-600">Status</SortableTh>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {loading ? (
              <tr>
                <td colSpan={7} className="px-4 py-12 text-center text-gray-400">
                  Loading financials...
                </td>
              </tr>
            ) : loadError ? (
              <tr><td colSpan={7}>Financial data unavailable.</td></tr>
            ) : paginated.length === 0 ? (
              <tr>
                <td colSpan={7} className="px-4 py-12 text-center text-gray-400">
                  No resellers found.
                </td>
              </tr>
            ) : (
              paginated.map(r => (
                <tr
                  key={r.id}
                  className="hover:bg-gray-50 cursor-pointer transition"
                  onClick={() => handleRowClick(r)}
                >
                  <td className="px-4 py-3 font-medium text-gray-900">{r.company_name}</td>
                  <td className="px-4 py-3 text-gray-600 capitalize">{tierLabel[r.tier] || r.tier}</td>
                  <td className="px-4 py-3 text-center text-gray-700">{r.active_sub_accounts}</td>
                  <td className="px-4 py-3 text-right text-gray-700">{fmtTotals(r.total_revenue)}</td>
                  <td className="px-4 py-3 text-right text-gray-700">{fmtTotals(r.total_commission_earned)}</td>
                  <td className="px-4 py-3 text-right font-medium text-gray-900">
                    <span className={hasAnyAmount(r.commission_owed) ? 'text-yellow-700' : 'text-green-600'}>{fmtTotals(r.commission_owed)}</span>
                  </td>
                  <td className="px-4 py-3 text-center"><StatusBadge status={r.status} /></td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <Pagination page={page} totalPages={totalPages} onPageChange={setPage} />

      {/* Detail Modal with Monthly Breakdown */}
      <DetailModal open={!!selected} onClose={() => { monthlyGeneration.current++; setSelected(null); }} title="Reseller Financial Details" wide>
        {selected && (
          <div className="space-y-5">
            <div className="space-y-3 text-sm">
              <DetailRow label="Company Name" value={selected.company_name} />
              <DetailRow label="Tier" value={tierLabel[selected.tier] || selected.tier} />
              <DetailRow label="Commission Rate" value={`${selected.commission_percentage}%`} />
              <DetailRow label="Active Sub-Accounts" value={selected.active_sub_accounts} />
              <DetailRow label="Total Revenue" value={fmtTotals(selected.total_revenue)} />
              <DetailRow label="Total Commission Earned" value={fmtTotals(selected.total_commission_earned)} />
              <DetailRow label="Total Commission Paid" value={fmtTotals(selected.total_commission_paid)} />
              <DetailRow label="Commission Owed" value={
                <span className={hasAnyAmount(selected.commission_owed) ? 'text-yellow-700' : 'text-green-600'}>
                  {fmtTotals(selected.commission_owed)}
                </span>
              } />
              <DetailRow label="Status" value={<StatusBadge status={selected.status} />} />
            </div>

            {/* Monthly Breakdown */}
            <div>
              <h4 className="text-sm font-semibold text-gray-900 mb-3">Monthly Breakdown</h4>
              {monthlyLoading ? (
                <p className="text-sm text-gray-400">Loading breakdown...</p>
              ) : monthlyError ? (
                <p role="alert">{monthlyError} <button onClick={() => loadMonthlyBreakdown(selected.id)}>Retry monthly breakdown</button></p>
              ) : monthlyData.length === 0 ? (
                <p className="text-sm text-gray-400">No transaction data available.</p>
              ) : (
                <div className="overflow-x-auto rounded-lg border border-gray-200">
                  <table className="w-full text-sm">
                    <thead className="border-b border-gray-200 bg-gray-50">
                      <tr>
                        <th className="px-3 py-2 text-left font-medium text-gray-600">Month</th>
                        <th className="px-3 py-2 text-right font-medium text-gray-600">Revenue</th>
                        <th className="px-3 py-2 text-right font-medium text-gray-600">Commission</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100">
                      {monthlyData.map(m => (
                        <tr key={m.month}>
                          <td className="px-3 py-2 text-gray-700">{formatMonth(m.month)}</td>
                          <td className="px-3 py-2 text-right text-gray-700">{fmtTotals(m.revenue)}</td>
                          <td className="px-3 py-2 text-right text-gray-700">{fmtTotals(m.commission)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )}
      </DetailModal>
    </div>
  );
}
