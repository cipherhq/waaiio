import { useEffect, useRef, useState } from 'react';
import { adminApiGet, adminJson } from '@/lib/adminApi';
import { Pagination } from '@/components/Pagination';
import { SortableTh } from '@/components/SortableTh';
import { sortTime, useTableSort } from '@/lib/tableSort';
import { StatusBadge } from '@/components/StatusBadge';
import { fmtDate, fmtDateTime } from '@/lib/formatters';

interface ReportRecord {
  id: string;
  business_id: string;
  business_name?: string;
  customer_phone: string;
  customer_name: string | null;
  title: string;
  status: string;
  sent_at: string | null;
  created_at: string;
}

export default function Reports() {
  const [reports, setReports] = useState<ReportRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [statusFilter, setStatusFilter] = useState('all');
  const perPage = 20;
  const loadingRef = useRef(false);

  async function loadData() {
    if (loadingRef.current) return;
    loadingRef.current = true;
    setLoading(true);
    setLoadError(null);

    try {
      const { reports: rows } = await adminJson<{ reports: ReportRecord[] }>(await adminApiGet('/api/admin/customer-reports'));
      setReports(rows);
    } catch (err) {
      setReports([]);
      setLoadError(`Could not load customer documents: ${err instanceof Error ? err.message : 'request failed'}`);
    } finally {
      setLoading(false);
      loadingRef.current = false;
    }
  }

  useEffect(() => { loadData(); }, []);

  const filtered = statusFilter === 'all'
    ? reports
    : reports.filter(r => r.status === statusFilter);

  const total = filtered.length;
  const totalPages = Math.ceil(total / perPage);
  const { sorted, sortProps } = useTableSort(filtered, {
    business: r => r.business_name,
    customer: r => r.customer_name,
    title: r => r.title,
    status: r => r.status,
    uploaded: r => sortTime(r.created_at),
    sent: r => sortTime(r.sent_at),
  }, { onSortChange: () => setPage(1) });
  const paginated = sorted.slice((page - 1) * perPage, page * perPage);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-gray-900">Customer documents</h1>
        <p className="text-sm text-gray-500">Files shops have sent, or tried to send, to their customers.</p>
      </div>

      {/* Filters */}
      <div className="flex gap-3">
        <select
          value={statusFilter}
          onChange={e => { setStatusFilter(e.target.value); setPage(1); }}
          className="rounded-lg border border-gray-300 px-3 py-2 text-sm"
        >
          <option value="all">All Statuses</option>
          <option value="pending">Pending</option>
          <option value="sent">Sent</option>
          <option value="failed">Failed</option>
        </select>
      </div>

      {/* Table */}
      <div className="overflow-x-auto rounded-xl border border-gray-200 bg-white">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-gray-100 bg-gray-50">
            <tr>
              <SortableTh {...sortProps('business')} className="px-4 py-3 text-xs font-semibold text-gray-500">Business</SortableTh>
              <SortableTh {...sortProps('customer')} className="px-4 py-3 text-xs font-semibold text-gray-500">Customer</SortableTh>
              <SortableTh {...sortProps('title')} className="px-4 py-3 text-xs font-semibold text-gray-500">Title</SortableTh>
              <SortableTh {...sortProps('status')} className="px-4 py-3 text-xs font-semibold text-gray-500">Status</SortableTh>
              <SortableTh {...sortProps('uploaded')} className="px-4 py-3 text-xs font-semibold text-gray-500">Uploaded</SortableTh>
              <SortableTh {...sortProps('sent')} className="px-4 py-3 text-xs font-semibold text-gray-500">Sent</SortableTh>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-50">
            {loading ? (
              <tr><td colSpan={6} className="px-4 py-8 text-center text-gray-400">Loading...</td></tr>
            ) : loadError ? (
              <tr><td colSpan={6} role="alert" className="px-4 py-8 text-center text-red-600">{loadError}</td></tr>
            ) : paginated.length === 0 ? (
              // Owner wording (F32): the "none yet" message only when nothing is filtered out.
              <tr><td colSpan={6} className="px-4 py-8 text-center text-gray-400">{statusFilter === 'all' ? 'No shop has sent a document yet' : 'No documents with this status.'}</td></tr>
            ) : paginated.map(r => (
              <tr key={r.id} className="hover:bg-gray-50/50">
                <td className="px-4 py-3 font-medium text-gray-900">{r.business_name}</td>
                <td className="px-4 py-3 text-gray-600">
                  {r.customer_name || '-'}
                  <br />
                  <span className="text-xs text-gray-400">{r.customer_phone}</span>
                </td>
                <td className="px-4 py-3 text-gray-700">{r.title}</td>
                <td className="px-4 py-3">
                  <StatusBadge status={r.status} />
                </td>
                <td className="px-4 py-3 text-gray-500">{fmtDate(r.created_at)}</td>
                <td className="px-4 py-3 text-gray-500">{r.sent_at ? fmtDateTime(r.sent_at) : '-'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {totalPages > 1 && (
        <Pagination page={page} totalPages={totalPages} onPageChange={setPage} />
      )}
    </div>
  );
}
