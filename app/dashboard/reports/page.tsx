'use client';
import { PageHelp } from '@/components/dashboard/PageHelp';
import { getLocale, type CountryCode } from '@/lib/constants';

import { useEffect, useRef, useState } from 'react';
import { useBusiness } from '@/components/dashboard/DashboardProvider';
import { createClient } from '@/lib/supabase/client';
import { ConsentedCustomerPicker } from '@/components/dashboard/ConsentedCustomerPicker';
import { RECIPIENT_POLICY } from '@/lib/merchants/recipient-permission';
import { SortableTh } from '@/components/dashboard/SortableTh';
import { sortTime, useTableSort } from '@/lib/table-sort';


interface Document {
  id: string;
  customer_phone: string;
  customer_name: string | null;
  title: string;
  file_path: string;
  file_url: string | null;
  file_size: number;
  status: string;
  sent_at: string | null;
  created_at: string;
}

const STORAGE_QUOTAS: Record<string, number> = {
  free: 50 * 1024 * 1024,
  growth: 500 * 1024 * 1024,
  business: 2 * 1024 * 1024 * 1024,
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

export default function DocumentSharePage() {
  const business = useBusiness();
  const tier = business.subscription_tier || 'free';
  const quota = STORAGE_QUOTAS[tier] || STORAGE_QUOTAS.free;
  const [documents, setDocuments] = useState<Document[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Only the latest load may write state (uploads, sends and Try again all reload).
  const loadSeq = useRef(0);
  // Which business the shown documents belong to (see fetchDocuments).
  const loadedFor = useRef<string | null>(null);
  // The business the page last started loading, successful or not.
  const requestedFor = useRef<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [sending, setSending] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkSending, setBulkSending] = useState(false);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [page, setPage] = useState(1);
  const [uploadError, setUploadError] = useState('');
  const perPage = 20;

  // Upload form state
  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState('');
  const [customerPhone, setCustomerPhone] = useState('');
  const [customerName, setCustomerName] = useState('');

  async function fetchDocuments() {
    const seq = ++loadSeq.current;
    const supabase = createClient();
    const { data, error } = await supabase
      .from('customer_reports')
      .select('*')
      .eq('business_id', business.id)
      .order('created_at', { ascending: false });
    if (seq !== loadSeq.current) return;
    if (error) {
      // Keep this business's documents already shown; a failed read is not an empty
      // list (#1715). After a business switch, never leave the previous one's documents.
      if (loadedFor.current !== business.id) setDocuments([]);
      setLoadError('Failed to load');
    } else {
      loadedFor.current = business.id;
      setLoadError(null);
      setDocuments((data as Document[]) || []);
    }
    setLoading(false);
  }

  function retryLoad() {
    setLoadError(null);
    if (documents.length === 0) setLoading(true);
    fetchDocuments();
  }

  useEffect(() => {
    // A different business: clear the previous one's documents and show Loading until these arrive.
    if (requestedFor.current !== null && requestedFor.current !== business.id) {
      setDocuments([]);
      setLoadError(null);
      setLoading(true);
    }
    requestedFor.current = business.id;
    fetchDocuments();
  }, [business.id]);

  const storageUsed = documents.reduce((sum, d) => sum + (d.file_size || 0), 0);
  const storagePercent = Math.min(100, Math.round((storageUsed / quota) * 100));

  // Filter + search
  const filtered = documents.filter(d => {
    if (statusFilter !== 'all' && d.status !== statusFilter) return false;
    if (search) {
      const q = search.toLowerCase();
      if (!d.title.toLowerCase().includes(q) && !(d.customer_name || '').toLowerCase().includes(q) && !d.customer_phone.includes(q)) return false;
    }
    return true;
  });

  const totalPages = Math.max(1, Math.ceil(filtered.length / perPage));
  const { sorted: sortedDocs, sortProps } = useTableSort(filtered, {
    title: (d: Document) => d.title,
    customer: (d: Document) => d.customer_name,
    size: (d: Document) => d.file_size,
    status: (d: Document) => d.status,
    date: (d: Document) => sortTime(d.created_at),
  }, { onSortChange: () => setPage(1) });
  const pageItems = sortedDocs.slice((page - 1) * perPage, page * perPage);

  async function handleUpload() {
    if (!file || !title || !customerPhone) return;
    setUploading(true);
    setUploadError('');

    try {
      const formData = new FormData();
      formData.append('file', file);
      formData.append('title', title);
      formData.append('customerPhone', customerPhone);
      formData.append('customerName', customerName);
      formData.append('businessId', business.id);

      const res = await fetch('/api/reports/upload', { method: 'POST', body: formData });
      const data = await res.json();

      if (!res.ok) {
        setUploadError(data.error || 'Upload failed');
        setUploading(false);
        return;
      }

      setFile(null);
      setTitle('');
      setCustomerPhone('');
      setCustomerName('');
      fetchDocuments();
    } catch {
      setUploadError('Network error. Please try again.');
    } finally {
      setUploading(false);
    }
  }

  async function handleSend(reportId: string) {
    setSending(reportId);
    try {
      setUploadError('');
      const response = await fetch('/api/reports/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reportIds: [reportId], businessId: business.id }),
      });
      const result = await response.json();
      if (!response.ok || result.results?.some((item: { status: string }) => item.status !== 'sent')) setUploadError(result.error || 'Document not sent. Check recipient consent and try again.');
      fetchDocuments();
    } catch {
      setUploadError('Unable to confirm delivery. Refresh before retrying.');
    } finally {
      setSending(null);
    }
  }

  async function handleDelete(reportId: string) {
    if (!confirm('Delete this document? This cannot be undone.')) return;
    setDeleting(reportId);
    try {
      await fetch('/api/reports/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reportId, businessId: business.id }),
      });
      setSelectedIds(prev => { const next = new Set(prev); next.delete(reportId); return next; });
      fetchDocuments();
    } finally {
      setDeleting(null);
    }
  }

  async function handleBulkSend() {
    if (selectedIds.size === 0) return;
    setBulkSending(true);
    try {
      setUploadError('');
      const response = await fetch('/api/reports/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reportIds: Array.from(selectedIds), businessId: business.id }),
      });
      const result = await response.json();
      if (!response.ok || result.results?.some((item: { status: string }) => item.status !== 'sent')) setUploadError(result.error || 'Some documents were not sent. Check recipient consent and try again.');
      setSelectedIds(new Set());
      fetchDocuments();
    } catch {
      setUploadError('Unable to confirm delivery. Refresh before retrying.');
    } finally {
      setBulkSending(false);
    }
  }

  function toggleSelect(id: string) {
    const next = new Set(selectedIds);
    if (next.has(id)) next.delete(id); else next.add(id);
    setSelectedIds(next);
  }

  const pendingDocs = filtered.filter(r => r.status === 'pending');

  return (
    <div>
      <h1 className="text-2xl font-bold text-gray-900">Document Share</h1>
      <p className="mt-1 text-sm text-gray-500">
        Upload documents and share them with customers via WhatsApp.
      </p>

      <PageHelp
        pageKey="reports"
        title="Document Share"
        description="Upload a PDF or image for a customer and send it on WhatsApp. They get a secure link and enter the last 4 digits of their phone number to open it."
      />

      <p className="mt-3 text-sm text-amber-700">{RECIPIENT_POLICY}</p>
      {/* Storage Usage */}
      <div className="mt-4 flex items-center gap-3">
        <div className="flex-1 h-2 rounded-full bg-gray-100 overflow-hidden">
          <div
            className={`h-full rounded-full transition-all ${storagePercent > 90 ? 'bg-red-500' : storagePercent > 70 ? 'bg-yellow-500' : 'bg-brand'}`}
            style={{ width: `${storagePercent}%` }}
          />
        </div>
        <span className="text-xs text-gray-500 whitespace-nowrap">
          {formatBytes(storageUsed)} / {formatBytes(quota)}
        </span>
      </div>

      {/* Upload Section */}
      <div className="mt-5 rounded-xl border border-gray-200 bg-white p-6">
        <h2 className="text-sm font-semibold text-gray-900">Upload Document</h2>
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <div>
            <label className="block text-xs font-medium text-gray-600">Title *</label>
            <input type="text" value={title} onChange={e => setTitle(e.target.value)}
              placeholder="e.g., Lab Results - March 2026"
              className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-brand focus:outline-none" />
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-600">Customer Phone (WhatsApp) *</label>
            <ConsentedCustomerPicker businessId={business.id} onSelect={customer => { setCustomerPhone(customer.phone); setCustomerName(customer.name || ''); }} />
            {customerPhone && <p className="mt-2 text-sm">Selected: {customerName || 'Customer'} · {customerPhone}</p>}
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-600">Customer Name</label>
            <input type="text" value={customerName} onChange={e => setCustomerName(e.target.value)}
              placeholder="Optional"
              className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-brand focus:outline-none" />
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-600">File * (PDF, PNG, JPG — max 10MB)</label>
            <input type="file" accept=".pdf,.png,.jpg,.jpeg" onChange={e => { setFile(e.target.files?.[0] || null); setUploadError(''); }}
              className="mt-1 w-full text-sm text-gray-500 file:mr-3 file:rounded-lg file:border-0 file:bg-brand-50 file:px-4 file:py-2 file:text-sm file:font-medium file:text-brand hover:file:bg-brand-100" />
          </div>
        </div>
        {uploadError && <p className="mt-2 text-xs text-red-600">{uploadError}</p>}
        <button onClick={handleUpload} disabled={uploading || !file || !title || !customerPhone}
          className="mt-4 rounded-lg bg-brand px-5 py-2 text-sm font-semibold text-white hover:bg-brand-600 disabled:opacity-50">
          {uploading ? 'Uploading...' : 'Upload Document'}
        </button>
      </div>

      {loadError && (
        <p role="alert" className="mt-6 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700 dark:border-red-900 dark:bg-red-900/20 dark:text-red-300">{loadError} <button onClick={retryLoad} className="underline">Try again</button></p>
      )}

      {/* Filters */}
      <div className="mt-6 flex flex-wrap items-center gap-3">
        <input type="text" value={search} onChange={e => { setSearch(e.target.value); setPage(1); }}
          placeholder="Search by title, name, or phone..."
          className="rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-brand focus:outline-none sm:w-64" />
        <select value={statusFilter} onChange={e => { setStatusFilter(e.target.value); setPage(1); }}
          className="rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-brand focus:outline-none">
          <option value="all">All Statuses</option>
          <option value="pending">Pending</option>
          <option value="sent">Sent</option>
          <option value="failed">Failed</option>
        </select>
        {(search || statusFilter !== 'all') && (
          <button onClick={() => { setSearch(''); setStatusFilter('all'); setPage(1); }}
            className="text-sm text-brand hover:underline">Clear</button>
        )}
        <span className="text-xs text-gray-400">{filtered.length} document{filtered.length !== 1 ? 's' : ''}</span>
      </div>

      {/* Bulk Actions */}
      {selectedIds.size > 0 && (
        <div className="mt-3 flex items-center gap-3 rounded-lg bg-brand-50 px-4 py-3">
          <span className="text-sm font-medium text-brand">{selectedIds.size} selected</span>
          <button onClick={handleBulkSend} disabled={bulkSending}
            className="rounded-lg bg-brand px-4 py-1.5 text-sm font-medium text-white hover:bg-brand-600 disabled:opacity-50">
            {bulkSending ? 'Sending...' : 'Send All via WhatsApp'}
          </button>
          <button onClick={() => setSelectedIds(new Set())} className="text-sm text-gray-500 hover:text-gray-700">Clear</button>
        </div>
      )}

      {/* Documents Table */}
      <div className="mt-4 overflow-x-auto rounded-xl border border-gray-200 bg-white">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-gray-100 bg-gray-50/50">
            <tr>
              <th scope="col" className="px-4 py-3">
                {pendingDocs.length > 0 && (
                  <input type="checkbox"
                    checked={selectedIds.size === pendingDocs.length && pendingDocs.length > 0}
                    onChange={() => {
                      if (selectedIds.size === pendingDocs.length) setSelectedIds(new Set());
                      else setSelectedIds(new Set(pendingDocs.map(r => r.id)));
                    }}
                    className="rounded border-gray-300" />
                )}
              </th>
              <SortableTh {...sortProps('title')} scope="col" className="px-4 py-3 text-xs font-semibold text-gray-500">Title</SortableTh>
              <SortableTh {...sortProps('customer')} scope="col" className="px-4 py-3 text-xs font-semibold text-gray-500">Customer</SortableTh>
              <SortableTh {...sortProps('size')} scope="col" className="px-4 py-3 text-xs font-semibold text-gray-500">Size</SortableTh>
              <SortableTh {...sortProps('status')} scope="col" className="px-4 py-3 text-xs font-semibold text-gray-500">Status</SortableTh>
              <SortableTh {...sortProps('date')} scope="col" className="px-4 py-3 text-xs font-semibold text-gray-500">Date</SortableTh>
              <th scope="col" className="px-4 py-3 text-xs font-semibold text-gray-500">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-50">
            {loading ? (
              <tr><td colSpan={7} className="px-4 py-8 text-center text-gray-400">Loading...</td></tr>
            ) : pageItems.length === 0 ? (
              loadError && documents.length === 0 ? null : <tr><td colSpan={7} className="px-4 py-8 text-center text-gray-400">No documents found.</td></tr>
            ) : pageItems.map(d => (
              <tr key={d.id} className="hover:bg-gray-50/50">
                <td className="px-4 py-3">
                  {d.status === 'pending' && (
                    <input type="checkbox" checked={selectedIds.has(d.id)} onChange={() => toggleSelect(d.id)} className="rounded border-gray-300" />
                  )}
                </td>
                <td className="px-4 py-3">
                  <p className="font-medium text-gray-900">{d.title}</p>
                </td>
                <td className="px-4 py-3">
                  <p className="text-gray-800">{d.customer_name || '-'}</p>
                  <p className="text-xs text-gray-400">{d.customer_phone}</p>
                </td>
                <td className="px-4 py-3 text-gray-500 text-xs">{d.file_size ? formatBytes(d.file_size) : '-'}</td>
                <td className="px-4 py-3">
                  <span className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${
                    d.status === 'sent' ? 'bg-green-50 text-green-700' :
                    d.status === 'failed' ? 'bg-red-50 text-red-700' :
                    'bg-yellow-50 text-yellow-700'
                  }`}>{d.status}</span>
                </td>
                <td className="px-4 py-3 text-xs text-gray-500 whitespace-nowrap">
                  {new Date(d.created_at).toLocaleDateString(getLocale((business.country_code || 'NG') as CountryCode), { month: 'short', day: 'numeric' })}
                  {d.sent_at && <span className="block text-gray-400">Sent {new Date(d.sent_at).toLocaleDateString(getLocale((business.country_code || 'NG') as CountryCode), { month: 'short', day: 'numeric' })}</span>}
                </td>
                <td className="px-4 py-3">
                  <div className="flex items-center gap-1">
                    {(d.status === 'pending' || d.status === 'failed') && (
                      <button onClick={() => handleSend(d.id)} disabled={sending === d.id}
                        className="rounded-lg bg-green-600 px-3 py-1 text-xs font-medium text-white hover:bg-green-700 disabled:opacity-50">
                        {sending === d.id ? 'Sending...' : d.status === 'failed' ? 'Retry' : 'Send'}
                      </button>
                    )}
                    <button onClick={() => handleDelete(d.id)} disabled={deleting === d.id}
                      className="rounded-lg p-1.5 text-gray-400 hover:bg-red-50 hover:text-red-500 disabled:opacity-50"
                      title="Delete">
                      <svg aria-hidden="true" className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                      </svg>
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Pagination */}
      {totalPages > 1 && (
        <div className="mt-4 flex items-center justify-between">
          <p className="text-xs text-gray-500">Page {page} of {totalPages}</p>
          <div className="flex gap-1">
            <button onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page === 1}
              className="rounded-lg border border-gray-200 px-3 py-1.5 text-sm disabled:opacity-50">Prev</button>
            <button onClick={() => setPage(p => Math.min(totalPages, p + 1))} disabled={page === totalPages}
              className="rounded-lg border border-gray-200 px-3 py-1.5 text-sm disabled:opacity-50">Next</button>
          </div>
        </div>
      )}
    </div>
  );
}
