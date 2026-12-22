import { useEffect, useMemo, useState } from 'react';
import { adminDb } from '@/lib/supabase';
import { useAdminSession } from '@/components/AdminLayout';
import { SortableTh } from '@/components/SortableTh';
import { useTableSort } from '@/lib/tableSort';
import { adminApiGet } from '@/lib/adminApi';
import { TitanTestAdminPanel } from '@/components/TitanTestAdminPanel';
import { ByoProviderQaPanel } from '@/components/ByoProviderQaPanel';
import { OWED_NOW_UNREAD, w17Reason } from '@/lib/payoutWords';

interface Subscription {
  id: string;
  business_id: string;
  plan: string;
  amount: number;
  currency: string;
  status: string;
  created_at: string;
}

interface Business {
  id: string;
  category: string;
  country_code: string;
  subscription_tier: string;
}

/** One row of /api/admin/finance (M594); `currency: null` = currency not recorded. Amounts in major units. */
type Counted = { currency: string | null; count: number; amount: number };
interface FinanceFigures {
  currencies: Array<{ currency: string | null; fees: number; fees_direct: number; fees_gateway: number; gross: number; refunds: number }>;
  payouts: Array<{ currency: string | null; paid_out: number; outstanding: number }>;
  /** delivery_refunds (M609): Waaiio Delivery refunds sent in the month; gross counts the whole payment, so it comes off too. */
  months: Array<{ month: string; currency: string | null; transactions: number; gross: number; refunds: number; delivery_refunds?: number; fees: number }>;
  payment_status: Array<Counted & { status: string }>;
  payout_status: Array<Counted & { status: string }>;
  gateways: Array<Counted & { gateway: string | null }>;
  categories: Array<Counted & { category: string | null }>;
  countries: Array<Counted & { country: string | null }>;
  /** M609: refunds of the Waaiio Delivery part, sent (Waaiio's own money; never in `refunds`). */
  waaiio_delivery_refunds?: Array<{ currency: string; count: number; amount: number }>;
}
const FIGURE_KEYS = ['currencies', 'payouts', 'months', 'payment_status', 'payout_status', 'gateways', 'categories', 'countries'] as const;

/** '' is the key for money whose currency was not recorded. */
const curKey = (c: string | null) => c ?? '';
const curLabel = (c: string) => c || 'Currency not recorded';

/** The page opens on the last 12 months (this month and the 11 before), on the viewer's clock. */
export function defaultDateFrom(now = new Date()): string {
  const d = new Date(now.getFullYear(), now.getMonth() - 11, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
}

/** The /api/admin/finance query: local whole days [from 00:00, day after to 00:00), the viewer's zone, a country. */
export function financeQuery(dateFrom: string, dateTo: string, country: string): string {
  const q = new URLSearchParams();
  if (dateFrom) q.set('from', new Date(`${dateFrom}T00:00:00`).toISOString());
  if (dateTo) {
    const end = new Date(`${dateTo}T00:00:00`);
    end.setDate(end.getDate() + 1);
    q.set('to', end.toISOString());
  }
  q.set('tz', Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  if (country !== 'all') q.set('country', country);
  return `/api/admin/finance?${q.toString()}`;
}

/** Sums rows into { key: { count, amounts per currency } }; amounts never added across currencies. */
function group<T extends Counted>(rows: T[], keyOf: (r: T) => string) {
  const out: Record<string, { count: number; amounts: Record<string, number> }> = {};
  for (const r of rows) {
    const k = keyOf(r);
    const g = (out[k] ||= { count: 0, amounts: {} });
    g.count += Number(r.count || 0);
    g.amounts[curKey(r.currency)] = (g.amounts[curKey(r.currency)] || 0) + Number(r.amount || 0);
  }
  return out;
}

export default function Finance() {
  // Keep the independently authorized Titan pilot available when finance figures are unavailable.
  return <><TitanTestAdminPanel /><ByoProviderQaPanel /><FinanceBody /></>;
}

function FinanceBody() {
  const session = useAdminSession();
  const hasAccess = session && ['admin', 'finance'].includes(session.role);
  const [loading, setLoading] = useState(true);
  const [figures, setFigures] = useState<FinanceFigures | null>(null);
  const [figuresLoading, setFiguresLoading] = useState(false);
  const [businesses, setBusinesses] = useState<Business[]>([]);
  const [subscriptions, setSubscriptions] = useState<Subscription[]>([]);
  const [queryErrors, setQueryErrors] = useState<string[]>([]);
  const [reloadCount, setReloadCount] = useState(0);

  // Filters
  const [dateFrom, setDateFrom] = useState(defaultDateFrom);
  const [dateTo, setDateTo] = useState('');
  const [countryFilter, setCountryFilter] = useState<string>('all');
  // A start date after the end date is stopped here; no request is sent for it.
  const rangeInvalid = !!dateFrom && !!dateTo && dateFrom > dateTo;
  // N10: what Waaiio owes shops now, from the one sum, not filtered by date or country.
  const [owedNow, setOwedNow] = useState<Record<string, number> | null>(null);
  // The read error's text (shown under N10), or '' when the summary was read.
  const [owedNowError, setOwedNowError] = useState('');
  // Shops whose figures are refused: not counted in N10, listed with N7's reason words.
  const [owedNowRefused, setOwedNowRefused] = useState<string[]>([]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await adminApiGet('/api/admin/payouts/owed-summary');
        const body = await res.json().catch(() => null);
        if (cancelled) return;
        if (!res.ok || !body || typeof body.currencies !== 'object' || body.currencies === null) {
          setOwedNowError(OWED_NOW_UNREAD);
          return;
        }
        const byCurrency: Record<string, number> = {};
        for (const [currency, v] of Object.entries(body.currencies as Record<string, { owed_now?: number }>)) {
          byCurrency[currency] = Number(v?.owed_now ?? 0);
        }
        setOwedNow(byCurrency);
        const refused = Array.isArray(body.refused) ? body.refused as { name?: string; business_id?: string; reason?: string }[] : [];
        setOwedNowRefused(refused.map(r => `${r.name || r.business_id || '—'}, ${w17Reason(String(r.reason ?? ''))}`));
      } catch {
        if (!cancelled) setOwedNowError(OWED_NOW_UNREAD);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  // Money: one server sum (M594) for the chosen dates and country; shop and plan counts are read below.
  useEffect(() => {
    let cancelled = false;
    async function load() {
      setFiguresLoading(true);
      try {
        const settled = await Promise.allSettled([
          adminApiGet(financeQuery(dateFrom, dateTo, countryFilter)).then(async res => (res.ok ? res.json() : null)),
          adminDb.from('businesses').select('id, category, country_code, subscription_tier'),
          adminDb.from('subscriptions').select('id, business_id, plan, amount, currency, status, created_at').eq('status', 'active'),
        ]);
        if (cancelled) return;
        const [money, biz, subs] = settled;
        const errors: string[] = [];
        const body = money.status === 'fulfilled' ? money.value : null;
        const moneyOk = !!body && FIGURE_KEYS.every(k => Array.isArray(body[k]));
        if (money.status === 'rejected') errors.push('finance figures (network)');
        else if (!moneyOk) errors.push('finance figures');
        const rows = [biz, subs].map((r, i) => {
          const name = ['businesses', 'subscriptions'][i];
          if (r.status === 'rejected') { errors.push(`${name} (network)`); return []; }
          if (r.value.error || !Array.isArray(r.value.data)) { errors.push(name); return []; }
          return r.value.data;
        });
        setQueryErrors(errors);
        setFigures(errors.length === 0 ? body as FinanceFigures : null);
        setBusinesses(errors.length === 0 ? rows[0] as Business[] : []);
        setSubscriptions(errors.length === 0 ? rows[1] as Subscription[] : []);
      } catch {
        // e.g. a date the browser accepts but cannot turn into a time: show the error, never stale figures.
        if (cancelled) return;
        setQueryErrors(['finance figures']);
        setFigures(null);
        setBusinesses([]);
        setSubscriptions([]);
      } finally {
        if (!cancelled) { setFiguresLoading(false); setLoading(false); }
      }
    }
    if (rangeInvalid) { setFiguresLoading(false); setLoading(false); return; }
    if (hasAccess) void load();
    return () => { cancelled = true; };
  }, [hasAccess, reloadCount, dateFrom, dateTo, countryFilter, rangeInvalid]);

  // Country map for the shop counts
  const bizCountryMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const b of businesses) map.set(b.id, b.country_code || 'NG');
    return map;
  }, [businesses]);

  // Available countries for filter
  const availableCountries = useMemo(() => {
    const countries = new Set(businesses.map(b => b.country_code || 'NG'));
    // Keep the chosen country listed even when the shop list could not be read (error screen).
    if (countryFilter !== 'all') countries.add(countryFilter);
    return Array.from(countries).sort();
  }, [businesses, countryFilter]);

  const countryLabels: Record<string, string> = { NG: 'Nigeria', US: 'United States', CA: 'Canada', GB: 'United Kingdom', GH: 'Ghana' };

  function matchesCountry(businessId: string): boolean {
    if (countryFilter === 'all') return true;
    return bizCountryMap.get(businessId) === countryFilter;
  }

  /** Format a per-currency record as "₦5,000 · $500" */
  function formatMultiCurrency(amounts: Record<string, number>): string {
    const entries = Object.entries(amounts).filter(([, a]) => a > 0);
    if (entries.length === 0) return '—';
    return entries.map(([cur, amt]) => formatMoney(amt, cur)).join(' · ');
  }

  // Per-currency figures, as the server summed them (never added across currencies).
  const metrics = useMemo(() => {
    const per = (pick: (c: FinanceFigures['currencies'][number]) => number) =>
      Object.fromEntries((figures?.currencies ?? []).map(c => [curKey(c.currency), pick(c)]));
    const perPayout = (pick: (c: FinanceFigures['payouts'][number]) => number) =>
      Object.fromEntries((figures?.payouts ?? []).map(c => [curKey(c.currency), pick(c)]));
    return {
      grossVolume: per(c => c.gross),
      totalRefunds: per(c => c.refunds),
      platformFeesByCurrency: per(c => c.fees),
      directTransferFeesByCurrency: per(c => c.fees_direct),
      gatewayFeesByCurrency: per(c => c.fees_gateway),
      paidOutByCurrency: perPayout(c => c.paid_out),
      outstandingByCurrency: perPayout(c => c.outstanding),
      paymentBuckets: group(figures?.payment_status ?? [], r => r.status),
      payoutBuckets: group(figures?.payout_status ?? [], r => r.status),
      gatewayBuckets: group(figures?.gateways ?? [], r => r.gateway || 'unknown'),
    };
  }, [figures]);

  // Monthly rollup: every month and currency row in the chosen window (none dropped)
  const monthly = useMemo(() => (figures?.months ?? []).map(m => ({
    month: m.month.slice(0, 7),
    currency: curKey(m.currency),
    transactions: Number(m.transactions || 0),
    gross: Number(m.gross || 0),
    refunded: Number(m.refunds || 0),
    deliveryRefunded: Number(m.delivery_refunds || 0),
    fees: Number(m.fees || 0),
    // Ties out: gross counts the whole payment (goods and the Waaiio Delivery part), so both kinds of refund come off.
    net: Number(m.gross || 0) - Number(m.refunds || 0) - Number(m.delivery_refunds || 0) - Number(m.fees || 0),
  })), [figures]);

  const monthlySort = useTableSort(monthly, {
    month: row => row.month,
    currency: row => row.currency,
    transactions: row => row.transactions,
    gross: row => row.gross,
    refunds: row => row.refunded,
    deliveryRefunds: row => row.deliveryRefunded,
    fees: row => row.fees,
    net: row => row.net,
  });

  // Category payment volume breakdown (per currency, ranked by transaction count)
  const categoryVolume = useMemo(() => Object.entries(group(figures?.categories ?? [], r => r.category || 'other'))
    .map(([category, { amounts, count }]) => ({ category, amounts, txCount: count }))
    .sort((a, b) => b.txCount - a.txCount)
    .slice(0, 10), [figures]);

  const maxCatTxCount = Math.max(...categoryVolume.map(c => c.txCount), 1);

  if (!hasAccess) {
    return (
      <div className="flex min-h-[50vh] flex-col items-center justify-center text-center">
        <p className="text-lg font-semibold text-gray-900">Access Restricted</p>
        <p className="mt-1 text-sm text-gray-500">Only admin and finance roles can view financial data.</p>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="flex min-h-[50vh] items-center justify-center">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-brand border-t-transparent" />
      </div>
    );
  }

  const header = (
    <div className="flex items-center justify-between flex-wrap gap-4">
      <div>
        <h1 className="text-2xl font-bold text-gray-900">Finance</h1>
        <p className="mt-1 text-sm text-gray-500">Comprehensive financial dashboard</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-label="Country"
          value={countryFilter}
          onChange={e => setCountryFilter(e.target.value)}
          className="rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-brand focus:outline-none"
        >
          <option value="all">All Countries</option>
          {availableCountries.map(cc => (
            <option key={cc} value={cc}>{countryLabels[cc] || cc}</option>
          ))}
        </select>
        <input type="date" aria-label="From date" value={dateFrom} onChange={e => setDateFrom(e.target.value)}
          className="rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-brand focus:outline-none" />
        <span className="text-sm text-gray-400">to</span>
        <input type="date" aria-label="To date" value={dateTo} onChange={e => setDateTo(e.target.value)}
          className="rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-brand focus:outline-none" />
        {(dateFrom || dateTo || countryFilter !== 'all') && (
          <button onClick={() => { setDateFrom(''); setDateTo(''); setCountryFilter('all'); }}
            className="text-xs text-brand hover:underline">Clear all</button>
        )}
        <button type="button" disabled title="Export unavailable until row coverage is complete and reconciled"
          className="rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-400 opacity-50">Export CSV</button>
      </div>
    </div>
  );
  const updating = <span role="status" aria-live="polite">{figuresLoading ? ' Updating…' : ''}</span>;

  if (rangeInvalid) {
    return (
      <div>
        {header}
        <div role="alert" className="mt-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
          The start date is after the end date. Change one of the dates to see figures.
        </div>
      </div>
    );
  }

  if (queryErrors.length > 0) {
    return (
      <div>
        {header}
        <div role="alert" className="mt-4 rounded-xl border border-red-200 bg-red-50 px-4 py-3">
          <p className="font-semibold text-red-800">Finance data unavailable — source queries failed</p>
          <p className="mt-1 text-sm text-red-700">Failed sources: {queryErrors.join(', ')}. Financial figures are hidden rather than shown as zeros.</p>
        </div>
        <button type="button" onClick={() => setReloadCount(n => n + 1)}
          className="mt-3 rounded-lg border px-3 py-2">Retry finance data</button>
        <span className="ml-2 text-sm text-gray-500">{updating}</span>
      </div>
    );
  }

  return (
    <div>
      {header}

      <div className="mt-3 text-xs text-gray-400">
        Every figure is in the money's own currency; 'Currency not recorded' is money with no valid currency.{updating}
      </div>

      {/* Metric Cards */}
      {/* Per-currency transaction volume */}
      {Object.keys(metrics.grossVolume).length > 0 && (
        <div className="mt-6">
          <h3 className="text-xs font-medium uppercase tracking-wide text-gray-400 mb-3">Transaction Volume by Currency</h3>
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {Object.entries(metrics.grossVolume).filter(([, a]) => a > 0).map(([cur, amt]) => (
              <MetricCard key={`vol-${cur}`} label={`Volume (${curLabel(cur)})`} value={formatMoney(amt, cur)} color="blue" />
            ))}
            {Object.entries(metrics.totalRefunds).filter(([, a]) => a > 0).map(([cur, amt]) => (
              <MetricCard key={`ref-${cur}`} label={`Provider refunds (${curLabel(cur)})`} value={formatMoney(amt, cur)} color="red" />
            ))}
            {(figures?.waaiio_delivery_refunds ?? []).filter(r => r.amount > 0).map(r => (
              <MetricCard key={`wdref-${r.currency}`} label={`Waaiio Delivery refunds (${curLabel(r.currency)})`}
                value={formatMoney(r.amount, r.currency)} color="red" />
            ))}
          </div>
          {Object.values(metrics.totalRefunds).some(a => a > 0) && (
            <p className="mt-2 text-xs text-gray-500">Refunds settled by the shop or by an admin are not included.</p>
          )}
        </div>
      )}

      {/* Platform metrics — per currency */}
      <div className="mt-6">
        <h3 className="text-xs font-medium uppercase tracking-wide text-gray-400 mb-3">Platform</h3>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <MetricCard label="Platform Fees Earned" value={formatMultiCurrency(metrics.platformFeesByCurrency)} color="green" />
          <MetricCard label="Fees on merchant-held payments (not deducted from payouts)" value={formatMultiCurrency(metrics.directTransferFeesByCurrency)} color="indigo" />
          <MetricCard label="Gateway Revenue" value={formatMultiCurrency(metrics.gatewayFeesByCurrency)} color="blue" />
          {/* N10 (approved words): owed now from the one sum, not filtered by date */}
          <MetricCard label="Owed now (not filtered by date)" value={owedNowError || owedNow === null ? '—' : formatMultiCurrency(owedNow)} color="yellow"
            notes={owedNowError ? [owedNowError] : owedNowRefused} />
          <MetricCard label="Paid Out" value={formatMultiCurrency(metrics.paidOutByCurrency)} color="green" />
          <MetricCard label="Outstanding (pending, approved or being sent)" value={formatMultiCurrency(metrics.outstandingByCurrency)} color="red" />
        </div>
      </div>

      {/* Payment Status Breakdown */}
      <div className="mt-8 grid gap-6 lg:grid-cols-2">
        <div className="rounded-xl border border-gray-200 bg-white p-5">
          <h3 className="text-sm font-semibold text-gray-900">Payment Status Breakdown</h3>
          <div className="mt-4 space-y-3">
            {Object.entries(metrics.paymentBuckets).map(([status, data]) => (
              <div key={status} className="flex items-center justify-between text-sm">
                <div className="flex items-center gap-2">
                  <span className={`inline-block h-3 w-3 rounded-full ${
                    status === 'success' ? 'bg-green-400' :
                    status === 'pending' ? 'bg-yellow-400' :
                    status === 'failed' ? 'bg-red-400' :
                    'bg-gray-400'
                  }`} />
                  <span className="text-gray-600 capitalize">{status}</span>
                </div>
                <div className="text-right">
                  <span className="font-medium text-gray-900">{data.count}</span>
                  <span className="ml-2 text-gray-500">({formatMultiCurrency(data.amounts)})</span>
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="rounded-xl border border-gray-200 bg-white p-5">
          <h3 className="text-sm font-semibold text-gray-900">Payout Status Breakdown</h3>
          <div className="mt-4 space-y-3">
            {Object.entries(metrics.payoutBuckets).map(([status, data]) => (
              <div key={status} className="flex items-center justify-between text-sm">
                <div className="flex items-center gap-2">
                  <span className={`inline-block h-3 w-3 rounded-full ${
                    status === 'paid' ? 'bg-green-400' :
                    status === 'processing' ? 'bg-blue-400' :
                    status === 'pending' ? 'bg-yellow-400' :
                    status === 'rejected' ? 'bg-red-400' :
                    'bg-gray-400'
                  }`} />
                  <span className="text-gray-600 capitalize">{status}</span>
                </div>
                <div className="text-right">
                  <span className="font-medium text-gray-900">{data.count}</span>
                  <span className="ml-2 text-gray-500">({formatMultiCurrency(data.amounts)})</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Gateway Breakdown + ARR */}
      <div className="mt-8 grid gap-6 lg:grid-cols-2">
        <div className="rounded-xl border border-gray-200 bg-white p-5">
          <h3 className="text-sm font-semibold text-gray-900">Payment Gateway Breakdown</h3>
          <div className="mt-4 space-y-3">
            {Object.entries(metrics.gatewayBuckets).map(([gw, data]) => (
              <div key={gw} className="flex items-center justify-between text-sm">
                <div className="flex items-center gap-2">
                  <span className={`inline-block h-3 w-3 rounded-full ${
                    gw === 'stripe' ? 'bg-purple-400' :
                    gw === 'paystack' ? 'bg-blue-400' :
                    'bg-gray-400'
                  }`} />
                  <span className="text-gray-600 capitalize">{gw}</span>
                </div>
                <div className="text-right">
                  <span className="font-medium text-gray-900">{data.count} payments</span>
                  <span className="ml-2 text-gray-500">({formatMultiCurrency(data.amounts)})</span>
                </div>
              </div>
            ))}
            {Object.keys(metrics.gatewayBuckets).length === 0 && (
              <p className="text-xs text-gray-400">No payment data</p>
            )}
          </div>
        </div>

        <div className="rounded-xl border border-gray-200 bg-white p-5">
          <h3 className="text-sm font-semibold text-gray-900">Recurring Revenue (annual normalization not verified)</h3>
          <div className="mt-4 space-y-4">
            {(() => {
              const mrrByCurrency: Record<string, number> = {};
              for (const sub of subscriptions) {
                const cur = sub.currency || 'NGN';
                const monthly = sub.amount || 0;
                mrrByCurrency[cur] = (mrrByCurrency[cur] || 0) + monthly;
              }
              const entries = Object.entries(mrrByCurrency).filter(([, a]) => a > 0);
              if (entries.length === 0) return <p className="text-xs text-gray-400">No active subscriptions</p>;
              return entries.map(([cur, mrr]) => (
                <div key={cur} className="space-y-1">
                  <div className="flex justify-between text-sm">
                    <span className="text-gray-600">MRR ({cur})</span>
                    <span className="font-semibold text-gray-900">{formatMoney(mrr, cur)}</span>
                  </div>
                  <div className="flex justify-between text-sm">
                    <span className="text-gray-600">ARR ({cur})</span>
                    <span className="font-semibold text-gray-900">{formatMoney(mrr * 12, cur)}</span>
                  </div>
                </div>
              ));
            })()}
          </div>
        </div>
      </div>

      {/* Payment Volume by Category */}
      {categoryVolume.length > 0 && (
        <div className="mt-8 rounded-xl border border-gray-200 bg-white p-5">
          <h3 className="text-sm font-semibold text-gray-900">Payment Volume by Business Category</h3>
          <p className="mt-0.5 text-xs text-gray-400">Ranked by transaction count. Per-currency amounts shown separately.</p>
          <div className="mt-4 space-y-3">
            {categoryVolume.map(({ category, amounts, txCount }) => (
              <div key={category} className="flex items-center gap-3">
                <span className="w-24 text-sm text-gray-600 capitalize truncate">{category}</span>
                <div className="flex-1 h-6 bg-gray-100 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-brand rounded-full transition-all"
                    style={{ width: `${(txCount / maxCatTxCount) * 100}%` }}
                  />
                </div>
                <span className="text-xs text-gray-500 w-12 text-right">{txCount} tx</span>
                <span className="text-sm font-medium text-gray-900 w-36 text-right">{formatMultiCurrency(amounts)}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Revenue by Country */}
      <div className="mt-8 grid gap-6 lg:grid-cols-2">
        <div className="rounded-xl border border-gray-200 bg-white p-5">
          <h3 className="text-sm font-semibold text-gray-900">Businesses and Payment Volume by Country</h3>
          <div className="mt-4 space-y-3">
            {(() => {
              const byCountry = new Map<string, { count: number; volumeByCurrency: Record<string, number>; subs: number }>();
              const bizMap = new Map(businesses.map(b => [b.id, b]));
              for (const b of businesses) {
                if (!matchesCountry(b.id)) continue;
                const cc = b.country_code || 'Unknown';
                const row = byCountry.get(cc) || { count: 0, volumeByCurrency: {}, subs: 0 };
                row.count++;
                byCountry.set(cc, row);
              }
              for (const c of figures?.countries ?? []) {
                const cc = c.country || 'Unknown';
                const row = byCountry.get(cc) || { count: 0, volumeByCurrency: {}, subs: 0 };
                row.volumeByCurrency[curKey(c.currency)] = (row.volumeByCurrency[curKey(c.currency)] || 0) + Number(c.amount || 0);
                byCountry.set(cc, row);
              }
              for (const s of subscriptions) {
                if (!matchesCountry(s.business_id)) continue;
                const biz = bizMap.get(s.business_id);
                const cc = biz?.country_code || 'Unknown';
                const row = byCountry.get(cc) || { count: 0, volumeByCurrency: {}, subs: 0 };
                row.subs++;
                byCountry.set(cc, row);
              }
              const FLAG: Record<string, string> = { NG: '🇳🇬', US: '🇺🇸', GB: '🇬🇧', CA: '🇨🇦', GH: '🇬🇭', KE: '🇰🇪', ZA: '🇿🇦', IN: '🇮🇳' };
              return Array.from(byCountry.entries())
                .sort((a, b) => b[1].count - a[1].count)
                .map(([cc, data]) => (
                  <div key={cc} className="flex items-center justify-between text-sm">
                    <span className="text-gray-700">{FLAG[cc] || '🌍'} {cc}</span>
                    <div className="text-right space-x-3">
                      <span className="text-gray-500">{data.count} biz</span>
                      <span className="text-gray-500">{data.subs} paid</span>
                      <span className="font-medium text-gray-900">{formatMultiCurrency(data.volumeByCurrency)}</span>
                    </div>
                  </div>
                ));
            })()}
          </div>
        </div>

        <div className="rounded-xl border border-gray-200 bg-white p-5">
          <h3 className="text-sm font-semibold text-gray-900">Businesses by Subscription Tier</h3>
          <div className="mt-4 space-y-3">
            {(() => {
              const byTier = new Map<string, { count: number; mrrByCurrency: Record<string, number> }>();
              for (const b of businesses) {
                const tier = b.subscription_tier || 'free';
                const row = byTier.get(tier) || { count: 0, mrrByCurrency: {} };
                row.count++;
                byTier.set(tier, row);
              }
              for (const s of subscriptions) {
                const tier = s.plan || 'free';
                const row = byTier.get(tier) || { count: 0, mrrByCurrency: {} };
                const cur = s.currency || 'NGN';
                row.mrrByCurrency[cur] = (row.mrrByCurrency[cur] || 0) + Number(s.amount || 0);
                byTier.set(tier, row);
              }
              const TIER_COLORS: Record<string, string> = {
                free: 'bg-gray-200', growth: 'bg-amber-400', business: 'bg-purple-500',
              };
              const TIER_LABELS: Record<string, string> = {
                free: 'Starter (Free)', growth: 'Growth (Pro)', business: 'Premium',
              };
              const totalBiz = businesses.length || 1;
              return ['free', 'growth', 'business'].map(tier => {
                const data = byTier.get(tier) || { count: 0, mrrByCurrency: {} };
                const pct = Math.round((data.count / totalBiz) * 100);
                return (
                  <div key={tier}>
                    <div className="flex items-center justify-between text-sm mb-1">
                      <span className="text-gray-700">{TIER_LABELS[tier] || tier}</span>
                      <div className="text-right space-x-3">
                        <span className="text-gray-500">{data.count} ({pct}%)</span>
                        <span className="font-medium text-green-700">MRR: {formatMultiCurrency(data.mrrByCurrency)}</span>
                      </div>
                    </div>
                    <div className="h-2 bg-gray-100 rounded-full overflow-hidden">
                      <div className={`h-full rounded-full ${TIER_COLORS[tier] || 'bg-gray-300'}`} style={{ width: `${pct}%` }} />
                    </div>
                  </div>
                );
              });
            })()}
          </div>
        </div>
      </div>

      {/* Subscription MRR Summary */}
      {subscriptions.length > 0 && (() => {
        // Free (amount 0) plans are active subscriptions but not paying ones (#1108).
        const paidSubscriptions = subscriptions.filter(s => Number(s.amount || 0) > 0);
        const mrrByCur: Record<string, number> = {};
        for (const sub of paidSubscriptions) {
          const cur = sub.currency || 'NGN';
          mrrByCur[cur] = (mrrByCur[cur] || 0) + Number(sub.amount || 0);
        }
        return (
          <div className="mt-6 grid gap-4 sm:grid-cols-3">
            <MetricCard
              label="Total MRR (Subscriptions)"
              value={formatMultiCurrency(mrrByCur)}
              color="green"
            />
            <MetricCard
              label="Active Paid Subscribers"
              value={String(paidSubscriptions.length)}
              color="blue"
            />
            <MetricCard
              label="Avg Revenue Per Subscriber"
              value={formatMultiCurrency(Object.fromEntries(
                Object.entries(mrrByCur).map(([cur, amt]) => {
                  const count = paidSubscriptions.filter(s => (s.currency || 'NGN') === cur).length;
                  return [cur, count > 0 ? amt / count : 0];
                })
              ))}
              color="purple"
            />
          </div>
        );
      })()}

      {/* Monthly Rollup Table */}
      <div className="mt-8">
        <h3 className="text-lg font-semibold text-gray-900">Monthly Rollup</h3>
        <p className="mt-1 text-xs text-gray-500">Each amount is counted in its own month: sales by payment date, refunds by refund date, fees by fee date.</p>
        <div className="mt-4 overflow-x-auto rounded-xl border border-gray-200 bg-white">
          {monthly.length === 0 ? (
            <div className="py-12 text-center text-sm text-gray-500">No data yet</div>
          ) : (
            <table className="w-full text-sm">
              <thead className="border-b border-gray-100 bg-gray-50">
                <tr>
                  <SortableTh {...monthlySort.sortProps('month')} className="px-4 py-3 text-left font-medium text-gray-500">Month</SortableTh>
                  <SortableTh {...monthlySort.sortProps('currency')} className="px-4 py-3 text-left font-medium text-gray-500">Currency</SortableTh>
                  <SortableTh {...monthlySort.sortProps('transactions')} className="px-4 py-3 text-right font-medium text-gray-500">Transactions</SortableTh>
                  <SortableTh {...monthlySort.sortProps('gross')} className="px-4 py-3 text-right font-medium text-gray-500">Gross Volume</SortableTh>
                  <SortableTh {...monthlySort.sortProps('refunds')} className="px-4 py-3 text-right font-medium text-gray-500">Refunds</SortableTh>
                  <SortableTh {...monthlySort.sortProps('deliveryRefunds')} className="px-4 py-3 text-right font-medium text-gray-500">Waaiio Delivery refunds</SortableTh>
                  <SortableTh {...monthlySort.sortProps('fees')} className="px-4 py-3 text-right font-medium text-gray-500">Platform Fees</SortableTh>
                  <SortableTh {...monthlySort.sortProps('net')} className="px-4 py-3 text-right font-medium text-gray-500">Gross − refunds − Waaiio Delivery refunds − fees</SortableTh>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-50">
                {monthlySort.sorted.map(row => (
                  <tr key={`${row.month}-${row.currency}`} className="transition hover:bg-gray-50">
                    <td className="px-4 py-3 font-medium text-gray-900">{formatMonth(row.month)}</td>
                    <td className="px-4 py-3 text-gray-600">{row.currency || 'Currency not recorded'}</td>
                    <td className="px-4 py-3 text-right text-gray-600">{row.transactions}</td>
                    <td className="px-4 py-3 text-right text-gray-900">{formatMoney(row.gross, row.currency)}</td>
                    <td className="px-4 py-3 text-right text-red-600">{row.refunded > 0 ? formatMoney(row.refunded, row.currency) : '—'}</td>
                    <td className="px-4 py-3 text-right text-red-600">{row.deliveryRefunded > 0 ? formatMoney(row.deliveryRefunded, row.currency) : '—'}</td>
                    <td className="px-4 py-3 text-right text-green-700">{formatMoney(row.fees, row.currency)}</td>
                    <td className="px-4 py-3 text-right font-medium text-gray-900">{formatMoney(row.net, row.currency)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
}

function MetricCard({ label, value, color, notes }: { label: string; value: string; color: string; notes?: string[] }) {
  const colors: Record<string, string> = {
    blue: 'bg-blue-50 border-blue-100',
    green: 'bg-green-50 border-green-100',
    yellow: 'bg-yellow-50 border-yellow-100',
    red: 'bg-red-50 border-red-100',
    purple: 'bg-purple-50 border-purple-100',
    indigo: 'bg-indigo-50 border-indigo-100',
    gray: 'bg-gray-50 border-gray-100',
  };
  return (
    <div className={`rounded-xl border p-4 ${colors[color] || 'bg-gray-50 border-gray-100'}`}>
      <p className="text-xs font-medium text-gray-500">{label}</p>
      <p className="mt-1 text-xl font-bold text-gray-900">{value}</p>
      {notes && notes.length > 0 && (
        <div className="mt-1 space-y-0.5 text-xs text-gray-600" data-testid="metric-notes">
          {notes.map((n, i) => <p key={i}>{n}</p>)}
        </div>
      )}
    </div>
  );
}

function formatMonth(m: string) {
  const [year, month] = m.split('-');
  const date = new Date(Number(year), Number(month) - 1);
  return date.toLocaleDateString('en-US', { month: 'short', year: 'numeric' });
}

function formatMoney(amount: number, currency = 'NGN'): string {
  if (currency === '') return `${amount.toLocaleString()} (Currency not recorded)`;
  const locales: Record<string, string> = { NGN: 'en-NG', USD: 'en-US', GBP: 'en-GB', CAD: 'en-CA', GHS: 'en-GH', KES: 'en-KE', ZAR: 'en-ZA' };
  const wholeOnly = ['NGN', 'GHS', 'KES'].includes(currency);
  const hasCents = !wholeOnly && amount % 1 !== 0;
  try {
    return new Intl.NumberFormat(locales[currency] || 'en-US', {
      style: 'currency', currency,
      minimumFractionDigits: hasCents ? 2 : 0,
      maximumFractionDigits: hasCents ? 2 : 0,
    }).format(amount);
  } catch {
    return `${currency} ${amount.toLocaleString()}`;
  }
}
