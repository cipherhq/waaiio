import { Fragment, useEffect, useState } from 'react';
import { adminApiGet } from '@/lib/adminApi';
import { AlertTriangle, RefreshCw, Wallet } from 'lucide-react';
import { useAdminSession } from '@/components/AdminLayout';
import { LatePaymentActions } from '@/components/LatePaymentActions';

/**
 * Admin read-only "Late payments" list (late payment part 3, F21/F24/F22).
 *
 * A payment the provider says was paid but whose order could not use it
 * (late), that needs a person to check it (payment_review), or that only
 * Waaiio staff should see (internal_review). Every label is rendered by the
 * server route (/api/admin/late-payments) — custody (LU2) and kind (LU5).
 *
 * Part 4 (L4) adds the actions on an open case (LatePaymentActions): hand-close,
 * review -> late, custody correction and acknowledge, each checked again by the
 * server; none moves customer money.
 */

interface LatePaymentEvent {
  at: string;
  role: string;
  from_state: string | null;
  to_state: string;
  reference: string | null;
  reason: string | null;
  evidence_date?: string | null;
}

interface LatePaymentRow {
  id: string;
  payment_id: string;
  business: string;
  order: string | null;
  kind: string;
  kind_label: string;
  reason: string;
  custody_label: string | null;
  provider: string;
  provider_fee: string | number | null;
  waaiio_share_taken: string | number | null;
  amount: string | number;
  currency: string;
  state: string;
  close_result: string | null;
  closed_at: string | null;
  created_at: string;
  due_date: string;
  told: { shop: boolean; customer: boolean; admin: boolean };
  notice_route?: 'account_number';
  notice_delivery?: { customer: string; customer_return: string; shop: string; admin: string };
  counts_as_sale: boolean;
  history: LatePaymentEvent[];
}

const STATE_LABEL: Record<string, string> = {
  open: 'Open',
  refund_started: 'Refund started',
  refunded: 'Refunded',
  closed_by_hand: 'Closed by hand',
};

function fmtMoney(amount: string | number, currency: string): string {
  const n = typeof amount === 'number' ? amount : parseFloat(amount);
  if (!Number.isFinite(n)) return `${currency} —`;
  return `${currency} ${n.toFixed(2)}`;
}

function toldSummary(told: LatePaymentRow['told']): string {
  const who = [told.shop && 'shop', told.customer && 'customer', told.admin && 'Waaiio'].filter(Boolean);
  return who.length ? who.join(', ') : 'nobody yet';
}

export default function LatePayments() {
  const [rows, setRows] = useState<LatePaymentRow[]>([]);
  const [held, setHeld] = useState<Record<string, string>>({});
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState<string | null>(null);
  const adminSession = useAdminSession();

  async function load() {
    setLoading(true);
    setError('');
    try {
      const res = await adminApiGet('/api/admin/late-payments');
      if (!res.ok) {
        setError(res.status === 403 ? 'You do not have access to late payments.' : 'Failed to load late payments.');
        setRows([]);
        return;
      }
      const json = await res.json();
      setRows(json.data || []);
      setHeld(json.waaiioHeldByCurrency || {});
      setTruncated(!!json.truncated);
    } catch {
      setError('Failed to load late payments.');
      setRows([]);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    load();
  }, []);

  const heldEntries = Object.entries(held);

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-bold text-gray-900">
            <AlertTriangle className="h-5 w-5 text-amber-500" />
            Late payments
          </h1>
          <p className="mt-1 text-sm text-gray-500">
            Payments that arrived after an order closed, or that need a person to check them.
          </p>
        </div>
        <button
          onClick={load}
          disabled={loading}
          className="flex items-center gap-2 rounded-xl bg-gray-100 px-4 py-2 text-sm font-medium text-gray-700 transition hover:bg-gray-200 disabled:opacity-50"
        >
          <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>

      {/* F24: Waaiio-held total per currency. */}
      <div className="rounded-2xl border border-gray-200 bg-white p-4">
        <div className="flex items-center gap-2 text-sm font-semibold text-gray-700">
          <Wallet className="h-4 w-4 text-brand" />
          Held by Waaiio (open cases)
        </div>
        {heldEntries.length === 0 ? (
          <p className="mt-2 text-sm text-gray-400">Nothing held.</p>
        ) : (
          <div className="mt-2 flex flex-wrap gap-2">
            {heldEntries.map(([cur, amt]) => (
              <span key={cur} className="rounded-lg bg-amber-50 px-3 py-1.5 text-sm font-semibold text-amber-700">
                {fmtMoney(amt, cur)}
              </span>
            ))}
          </div>
        )}
      </div>

      {error && <div className="rounded-xl bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div>}

      {loading ? (
        <div className="flex items-center justify-center py-16">
          <div className="h-8 w-8 animate-spin rounded-full border-4 border-brand border-t-transparent" />
        </div>
      ) : rows.length === 0 && !error ? (
        <div className="rounded-2xl border border-gray-200 bg-white p-10 text-center text-sm text-gray-400">
          No late payments.
        </div>
      ) : (
        <div className="rounded-2xl border border-gray-200 bg-white">
          {truncated && (
            <div className="rounded-t-2xl bg-amber-50 px-4 py-2 text-xs font-medium text-amber-700">
              Showing the newest 999 only.
            </div>
          )}
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="border-b border-gray-100 bg-gray-50">
                <tr>
                  <th className="px-4 py-3 text-left font-medium text-gray-500">Shop</th>
                  <th className="px-4 py-3 text-left font-medium text-gray-500">Order</th>
                  <th className="px-4 py-3 text-left font-medium text-gray-500">Kind</th>
                  <th className="px-4 py-3 text-left font-medium text-gray-500">Amount</th>
                  <th className="px-4 py-3 text-left font-medium text-gray-500">Held by</th>
                  <th className="px-4 py-3 text-left font-medium text-gray-500">Status</th>
                  <th className="px-4 py-3 text-left font-medium text-gray-500">Told</th>
                  <th className="px-4 py-3 text-left font-medium text-gray-500">Due</th>
                  <th className="px-4 py-3 text-left font-medium text-gray-500"></th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <Fragment key={r.id}>
                    <tr className="border-b border-gray-50 last:border-0">
                      <td className="px-4 py-3 text-gray-900">{r.business}</td>
                      <td className="px-4 py-3 text-gray-600">{r.order || '—'}</td>
                      <td className="px-4 py-3">
                        <span className="rounded-md bg-gray-100 px-2 py-0.5 text-xs font-medium text-gray-700">{r.kind_label}</span>
                        {r.counts_as_sale && (
                          <span className="ml-1 rounded-md bg-blue-50 px-2 py-0.5 text-xs font-medium text-blue-700">counts as a sale</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-gray-900">{fmtMoney(r.amount, r.currency)}</td>
                      <td className="px-4 py-3 text-gray-600">{r.custody_label || '—'}</td>
                      <td className="px-4 py-3 text-gray-600">{STATE_LABEL[r.state] || r.state}</td>
                      <td className="px-4 py-3 text-gray-600">
                        {r.notice_route === 'account_number' && r.notice_delivery ? (
                          <div className="space-y-1">
                            <div className="font-medium">Handled by account-number route</div>
                            <div>Customer: {r.notice_delivery.customer}</div>
                            <div>Return: {r.notice_delivery.customer_return}</div>
                            <div>Shop: {r.notice_delivery.shop}</div>
                            <div>Waaiio: {r.notice_delivery.admin}</div>
                          </div>
                        ) : toldSummary(r.told)}
                      </td>
                      <td className="px-4 py-3 text-gray-600">{r.due_date}</td>
                      <td className="px-4 py-3 text-right">
                        <button
                          onClick={() => setExpanded(expanded === r.id ? null : r.id)}
                          className="text-xs font-medium text-brand hover:underline"
                        >
                          {expanded === r.id ? 'Hide' : 'Details'}
                        </button>
                      </td>
                    </tr>
                    {expanded === r.id && (
                      <tr className="bg-gray-50">
                        <td colSpan={9} className="px-4 py-3">
                          <div className="grid grid-cols-2 gap-x-8 gap-y-1 text-xs text-gray-600 sm:grid-cols-3">
                            <div><span className="text-gray-400">Reason:</span> {r.reason}</div>
                            <div><span className="text-gray-400">Provider:</span> {r.provider}</div>
                            <div><span className="text-gray-400">Provider fee:</span> {r.provider_fee != null ? fmtMoney(r.provider_fee, r.currency) : '—'}</div>
                            <div><span className="text-gray-400">Waaiio share taken:</span> {r.waaiio_share_taken != null ? fmtMoney(r.waaiio_share_taken, r.currency) : '—'}</div>
                            <div><span className="text-gray-400">Opened:</span> {new Date(r.created_at).toLocaleString()}</div>
                            {r.closed_at && <div><span className="text-gray-400">Closed:</span> {new Date(r.closed_at).toLocaleString()} ({r.close_result})</div>}
                          </div>
                          {r.history.length > 0 && (
                            <div className="mt-3">
                              <div className="text-xs font-semibold text-gray-500">History</div>
                              <ul className="mt-1 space-y-0.5 text-xs text-gray-600">
                                {r.history.map((e, i) => (
                                  <li key={i}>
                                    {new Date(e.at).toLocaleString()} — {e.from_state ? `${e.from_state} → ` : ''}{e.to_state}
                                    {e.role ? ` (${e.role})` : ''}{e.reference ? ` · ${e.reference}` : ''}{e.evidence_date ? ` · ${e.evidence_date}` : ''}{e.reason ? ` · ${e.reason}` : ''}
                                  </li>
                                ))}
                              </ul>
                            </div>
                          )}
                          <LatePaymentActions row={r} role={adminSession?.role} onChanged={load} />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
