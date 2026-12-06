import { useEffect, useRef, useState } from 'react';
import { adminApiGet } from '@/lib/adminApi';
import { useAdminSession } from '@/components/AdminLayout';
import { useSearchOpen, useSeeAllText } from '@/hooks/useSearchOpen';
import { ListSearchInput, matchesText } from '@/components/ListSearchInput';
import { SearchMissNotice } from '@/components/SearchMissNotice';
import { BookingSummaryCards } from '@/components/BookingSummaryCards';
import { usePaidSummaries } from '@/hooks/usePaidSummaries';
import { DueCell, PaidCell, PaidTag, PaymentBreakdown, money, viewFor } from '@/components/PaidAmounts';
import { Pagination } from '@/components/Pagination';
import { SortableTh } from '@/components/SortableTh';
import { sortTime, useTableSort } from '@/lib/tableSort';
import { StatusBadge } from '@/components/StatusBadge';
import { DetailRow } from '@/components/DetailModal';
import { SidePanel } from '@/components/SidePanel';
import { plainStatus } from '@/lib/plainStatus';
import { CustomerLinkActions } from '@/components/CustomerLinkActions';
import { fmtDate, fmtDateTime } from '@/lib/formatters';

interface Booking {
  id: string;
  business_id: string;
  user_id: string | null;
  service_id: string | null;
  date: string;
  time: string;
  party_size: number;
  status: string;
  flow_type: string;
  total_amount: number;
  deposit_amount: number;
  deposit_status: string;
  guest_name: string | null;
  guest_phone: string | null;
  staff_name: string | null;
  reference_code: string;
  channel: string | null;
  notes: string | null;
  special_requests: string | null;
  created_at: string;
  updated_at: string | null;
  // enriched
  business_name?: string;
  service_name?: string;
  /** The shop country's currency; null when unknown (never guessed). */
  currency?: string | null;
  /** A property stay from the reservations table (no customer confirmation page yet). */
  _isStay?: boolean;
}

type ApiRow = Booking & { kind: 'booking' | 'stay'; business_category: string | null; customer_name: string | null; check_in?: string; check_out?: string | null; nights?: number | null; guests?: number | null };

/** A row from /api/admin/bookings as this page shows it (stays mapped to the booking shape). */
function fromApi(r: ApiRow): Booking & { business_category: string | null } {
  const row = r.kind === 'stay'
    ? { ...r, date: r.check_in || '', time: r.check_out ? `${r.nights || '?'} nights` : '', party_size: r.guests || 1, flow_type: 'reservation', _isStay: true, staff_name: null, service_id: null, reference_code: r.reference_code || '' }
    : r;
  return { ...row, guest_name: row.guest_name || r.customer_name || '—', service_name: row.service_name || '—' };
}

// Categories handled by the Giving page — excluded here
const GIVING_CATEGORIES = ['church', 'mosque', 'ngo', 'crowdfunding_org'];

interface BusinessOption {
  id: string;
  name: string;
}

export default function Bookings() {
  // Owner 2026-12-06 ("Yes, hide only donations"): for support and operations
  // the server already leaves donations out, so a church's (mosque's, NGO's)
  // normal bookings show here. Admin's page is unchanged.
  const role = useAdminSession()?.role;
  const showsGivingShops = role === 'support' || role === 'operations';
  const [bookings, setBookings] = useState<Booking[]>([]);
  const [loading, setLoading] = useState(true);
  const [businesses, setBusinesses] = useState<BusinessOption[]>([]);
  const [statusFilter, setStatusFilter] = useState('all');
  const [businessFilter, setBusinessFilter] = useState('all');
  const [dateStart, setDateStart] = useState('');
  const [dateEnd, setDateEnd] = useState('');
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  useSeeAllText('bookings', text => { setSearch(text); setPage(1); });
  const [selected, setSelected] = useState<Booking | null>(null);
  // Bumped on every choice of record (row click, close, search pick), so a slow
  // by-id read for an older pick never replaces a newer choice or reopens a closed panel.
  const pickRef = useRef(0);
  const choose = (b: Booking | null) => { pickRef.current += 1; setSelected(b); };
  const [searchMiss, setSearchMiss] = useState(false);
  const perPage = 20;
  const loadingRef = useRef(false);

  const [error, setError] = useState('');
  const [truncated, setTruncated] = useState(false);
  const [reloads, setReloads] = useState(0);

  async function loadBookings() {
    if (loadingRef.current) return;
    loadingRef.current = true;

    try {
      // Read-only server route (admin redesign S12d): the same rows for every
      // role allowed to open this page, not only full admins.
      const response = await adminApiGet('/api/admin/bookings');
      const body = await response.json().catch(() => null);
      if (!response.ok || !body?.data) throw new Error(body?.error || 'Unable to load bookings.');
      const rows = [...(body.data.bookings as ApiRow[]), ...(body.data.stays as ApiRow[])]
        .map(fromApi)
        .filter(r => showsGivingShops || !GIVING_CATEGORIES.includes(r.business_category || ''))
        .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());

      setBusinesses(
        [...new Map(rows.map(r => [r.business_id, { id: r.business_id, name: r.business_name || 'Unknown' }])).values()]
          .sort((a, b) => a.name.localeCompare(b.name)),
      );
      const enriched = rows;
      setBookings(enriched);
      // An open panel follows the refreshed row (e.g. a booking cancelled meanwhile).
      setSelected(prev => (prev ? enriched.find(r => r.id === prev.id && !!r._isStay === !!prev._isStay) ?? prev : prev));
      setTruncated(body.truncated?.bookings === true || body.truncated?.stays === true);
      setError('');
      setReloads(n => n + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Unable to load bookings.');
    } finally {
      setLoading(false);
      loadingRef.current = false;
    }
  }

  useEffect(() => {
    loadBookings();
    const interval = setInterval(loadBookings, 60_000);
    return () => clearInterval(interval);
  }, []);

  const filtered = bookings.filter(b => {
    if (!matchesText(search, [b.reference_code, b.guest_name, b.business_name, b.guest_phone], [b.guest_phone])) return false;
    if (statusFilter !== 'all' && b.status !== statusFilter) return false;
    if (businessFilter !== 'all' && b.business_id !== businessFilter) return false;
    if (dateStart) {
      const bookDate = b.date || b.created_at;
      if (bookDate < dateStart) return false;
    }
    if (dateEnd) {
      const bookDate = b.date || b.created_at;
      if (bookDate > dateEnd + 'T23:59:59') return false;
    }
    return true;
  });

  const totalPages = Math.max(1, Math.ceil(filtered.length / perPage));
  const { sorted, sortProps } = useTableSort(filtered, {
    id: b => b.id,
    business: b => b.business_name,
    customer: b => b.guest_name,
    service: b => b.service_name,
    date: b => sortTime(b.date || b.created_at),
    status: b => b.status,
    amount: b => (b.total_amount != null ? Number(b.total_amount) : null),
  }, { onSortChange: () => setPage(1) });
  const pageItems = sorted.slice((page - 1) * perPage, page * perPage);
  // Paid amounts for the rows on screen only (S5), refreshed with the list.
  // The open panel's booking is always included, even if a refresh moved it off this page.
  const paidRows = selected && !pageItems.some(b => b.id === selected.id && !!b._isStay === !!selected._isStay)
    ? [...pageItems, selected] : pageItems;
  const paidState = usePaidSummaries({
    bookings: paidRows.filter(b => !b._isStay).map(b => b.id),
    reservations: paidRows.filter(b => b._isStay).map(b => b.id),
  }, reloads);
  const stateOf = (b: Booking) => paidState(b._isStay ? 'reservations' : 'bookings', b.id);

  // Quick search (F10): open the picked booking or stay; one older than the list is loaded by id.
  useSearchOpen('bookings', !loading, open => {
    const isStay = open.kind === 'stay';
    const found = bookings.find(b => b.id === open.id && !!b._isStay === isStay);
    setSearchMiss(false);
    if (found) { choose(found); return; }
    const pick = ++pickRef.current;
    void (async () => {
      try {
        const response = await adminApiGet(`/api/admin/bookings?id=${encodeURIComponent(open.id)}&kind=${isStay ? 'stay' : 'booking'}`);
        const body = await response.json().catch(() => null);
        const row = (isStay ? body?.data?.stays : body?.data?.bookings)?.[0] as ApiRow | undefined;
        if (pickRef.current !== pick) return;
        if (response.ok && row) setSelected(fromApi(row));
        else setSearchMiss(true);
      } catch {
        if (pickRef.current === pick) setSearchMiss(true);
      }
    })();
  });

  if (loading) {
    return (
      <div className="flex min-h-[50vh] items-center justify-center">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-brand border-t-transparent" />
      </div>
    );
  }

  return (
    <div>
      <h1 className="text-2xl font-bold text-gray-900">Bookings <span className="ml-2 text-xs text-gray-400">Auto-refreshing</span></h1>
      <p className="mt-1 text-sm text-gray-500">Manage all customer bookings across accounts</p>
      {searchMiss && <SearchMissNotice what="booking" onClose={() => setSearchMiss(false)} />}

      {/* F11: the bookings on this page, per currency, from the same Paid/Due as the rows */}
      <BookingSummaryCards rows={pageItems.map(b => ({ total: b.total_amount, currency: b.currency ?? null, status: b.status, state: stateOf(b) }))} />

      {/* Filters */}
      <div className="mt-6 flex flex-wrap items-center gap-3">
        <ListSearchInput value={search} onChange={text => { setSearch(text); setPage(1); }} placeholder="Search by reference, customer, shop or phone..." />
        <select
          value={statusFilter}
          onChange={e => { setStatusFilter(e.target.value); setPage(1); }}
          className="rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-700 focus:border-brand focus:outline-none"
        >
          <option value="all">All Statuses</option>
          <option value="pending">Pending</option>
          <option value="confirmed">Confirmed</option>
          {/* bookings.status also has in_progress (M132) and no_show; they were reachable only under All (#1108). */}
          <option value="in_progress">In progress</option>
          <option value="completed">Completed</option>
          <option value="no_show">No-show</option>
          <option value="cancelled">Cancelled</option>
        </select>
        <select
          value={businessFilter}
          onChange={e => { setBusinessFilter(e.target.value); setPage(1); }}
          className="rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-700 focus:border-brand focus:outline-none"
        >
          <option value="all">All Accounts</option>
          {businesses.map(b => (
            <option key={b.id} value={b.id}>{b.name}</option>
          ))}
        </select>
        <input
          type="date"
          value={dateStart}
          onChange={e => { setDateStart(e.target.value); setPage(1); }}
          className="rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-700 focus:border-brand focus:outline-none"
        />
        <input
          type="date"
          value={dateEnd}
          onChange={e => { setDateEnd(e.target.value); setPage(1); }}
          className="rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-700 focus:border-brand focus:outline-none"
        />
        {(statusFilter !== 'all' || businessFilter !== 'all' || dateStart || dateEnd) && (
          <button
            onClick={() => { setStatusFilter('all'); setBusinessFilter('all'); setDateStart(''); setDateEnd(''); setPage(1); }}
            className="text-sm text-brand hover:underline"
          >
            Clear filters
          </button>
        )}
      </div>

      {error && (
        <div role="alert" className="mt-4 rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700">
          {error}{' '}
          <button onClick={() => { setLoading(true); void loadBookings(); }} className="font-medium underline">Retry loading bookings</button>
        </div>
      )}
      {truncated && (
        <p className="mt-4 text-sm text-amber-700">Showing the latest 999 bookings and 999 stays; older ones are not listed here.</p>
      )}

      {/* Table */}
      <div className="mt-4 overflow-x-auto rounded-xl border border-gray-200 bg-white">
        {error && bookings.length === 0 ? null : pageItems.length === 0 ? (
          <div className="py-16 text-center text-sm text-gray-500">No bookings found</div>
        ) : (
          <table className="w-full text-sm">
            <thead className="border-b border-gray-100 bg-gray-50">
              <tr>
                <SortableTh {...sortProps('id')} className="px-4 py-3 text-left font-medium text-gray-500">ID</SortableTh>
                <SortableTh {...sortProps('business')} className="px-4 py-3 text-left font-medium text-gray-500">Business</SortableTh>
                <SortableTh {...sortProps('customer')} className="px-4 py-3 text-left font-medium text-gray-500">Customer</SortableTh>
                <SortableTh {...sortProps('service')} className="px-4 py-3 text-left font-medium text-gray-500">Service</SortableTh>
                <SortableTh {...sortProps('date')} className="px-4 py-3 text-left font-medium text-gray-500">Date</SortableTh>
                <SortableTh {...sortProps('status')} className="px-4 py-3 text-left font-medium text-gray-500">Status</SortableTh>
                <SortableTh {...sortProps('amount')} className="px-4 py-3 text-right font-medium text-gray-500">Total</SortableTh>
                <th className="px-4 py-3 text-right font-medium text-gray-500">Paid</th>
                <th className="px-4 py-3 text-right font-medium text-gray-500">Still to pay</th>
                <th className="px-4 py-3 text-left font-medium text-gray-500">Payment</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-50">
              {pageItems.map(b => { const st = stateOf(b); const view = viewFor(st, b.total_amount, b.currency ?? null, b.status); return (
                <tr
                  key={b.id}
                  onClick={() => choose(b)}
                  // F13/S8: rows open from the keyboard too; focus comes back here on close.
                  tabIndex={0}
                  onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); choose(b); } }}
                  className="cursor-pointer transition hover:bg-gray-50 focus:bg-gray-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                >
                  <td className="px-4 py-3 text-gray-600 font-mono text-xs">{b.id.slice(0, 8)}...</td>
                  <td className="px-4 py-3 font-medium text-gray-900">{b.business_name}</td>
                  <td className="px-4 py-3 text-gray-600">{b.guest_name}</td>
                  <td className="px-4 py-3 text-gray-600">{b.service_name || '—'}</td>
                  <td className="px-4 py-3 text-gray-600 whitespace-nowrap">
                    {b.date ? fmtDate(b.date) : fmtDate(b.created_at)}
                  </td>
                  <td className="px-4 py-3">
                    <StatusBadge status={b.status} label={plainStatus(b._isStay ? 'stay' : 'booking', b.status)} />
                  </td>
                  <td className="px-4 py-3 text-right font-medium text-gray-900">
                    {b.total_amount != null ? money(Number(b.total_amount), b.currency ?? null) : '—'}
                  </td>
                  <td className="px-4 py-3 text-right text-gray-900"><PaidCell state={st} view={view} /></td>
                  <td className="px-4 py-3 text-right"><DueCell state={st} view={view} currency={b.currency ?? null} /></td>
                  <td className="px-4 py-3"><PaidTag state={st} view={view} /></td>
                </tr>
              ); })}
            </tbody>
          </table>
        )}
      </div>

      <Pagination page={page} totalPages={totalPages} onPageChange={setPage} />

      {/* Detail Modal */}
      <SidePanel
        open={!!selected}
        onClose={() => choose(null)}
        title="Booking Details"
      >
        {selected && (
          <div className="space-y-3 text-sm">
            <DetailRow label="Booking ID" value={selected.id} />
            <DetailRow label="Status" value={selected.status} />
            <DetailRow label="Created" value={fmtDateTime(selected.created_at)} />
            {selected.updated_at && (
              <DetailRow label="Last Updated" value={fmtDateTime(selected.updated_at)} />
            )}

            <div className="mt-4 rounded-lg bg-gray-50 p-4">
              <p className="text-xs font-semibold uppercase text-gray-500 mb-2">Business</p>
              <div className="space-y-2">
                <DetailRow label="Business" value={selected.business_name || '—'} />
                <DetailRow label="Business ID" value={selected.business_id} />
              </div>
            </div>

            <div className="mt-4 rounded-lg bg-gray-50 p-4">
              <p className="text-xs font-semibold uppercase text-gray-500 mb-2">Customer</p>
              <div className="space-y-2">
                <DetailRow label="Guest" value={selected.guest_name || '—'} />
                <DetailRow label="Phone" value={selected.guest_phone || '—'} />
                <DetailRow label="Customer ID" value={selected.user_id} />
              </div>
            </div>

            <div className="mt-4 rounded-lg bg-gray-50 p-4">
              <p className="text-xs font-semibold uppercase text-gray-500 mb-2">Service Details</p>
              <div className="space-y-2">
                <DetailRow label="Service" value={selected.service_name || '—'} />
                <DetailRow label="Date" value={selected.date ? fmtDate(selected.date) : '—'} />
                <DetailRow label="Time" value={selected.time || '—'} />
                <DetailRow label="Staff" value={selected.staff_name || '—'} />
                {selected.notes && <DetailRow label="Notes" value={selected.notes} />}
              </div>
            </div>

            <PaymentBreakdown
              state={stateOf(selected)}
              total={selected.total_amount}
              currency={selected.currency ?? null}
              status={selected.status}
              depositAmount={selected.deposit_amount}
            />
            <div className="mt-4 rounded-lg bg-gray-50 p-4">
              <p className="text-xs font-semibold uppercase text-gray-500 mb-2">Booking channel</p>
              <div className="space-y-2">
                <DetailRow label="Channel" value={selected.channel || '—'} />
                <DetailRow label="Reference" value={selected.reference_code || '—'} />
              </div>
            </div>

            {/* Confirmation link: bookings use the receipt, stays the /stays page */}
            <div className="mt-4 rounded-lg bg-gray-50 p-4">
              <p className="text-xs font-semibold uppercase text-gray-500 mb-2">Confirmation link</p>
              <CustomerLinkActions kind={selected._isStay ? 'stay' : 'booking'} id={selected.id} />
            </div>

            {selected.special_requests && (
              <div className="mt-4 rounded-lg bg-gray-50 p-4">
                <p className="text-xs font-semibold uppercase text-gray-500 mb-2">Special Requests</p>
                <p className="text-sm text-gray-700">{selected.special_requests}</p>
              </div>
            )}
          </div>
        )}
      </SidePanel>
    </div>
  );
}
