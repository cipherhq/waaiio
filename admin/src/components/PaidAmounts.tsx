import type { ReactNode } from 'react';
import { fmtCurrency, fmtDateTime } from '@/lib/formatters';
import { PAID_TAG_LABEL, PAID_TAG_STYLE, paidView, paymentLabels, type PaidView } from '@/lib/paidStatus';
import type { PaidState } from '@/hooks/usePaidSummaries';

/** Money in a known currency; an unknown currency is said, never guessed. */
export function money(amount: number, currency: string | null): string {
  return currency ? fmtCurrency(amount, currency) : `${amount.toLocaleString()} (currency unavailable)`;
}

/** Each currency on its own; never one summed figure. */
function perCurrency(values: Record<string, number>): string {
  const entries = Object.entries(values).filter(([, v]) => v > 0);
  return entries.length ? entries.map(([c, v]) => fmtCurrency(v, c)).join(' · ') : '—';
}

export function viewFor(state: PaidState, total: number | null, currency: string | null, status: string): PaidView | null {
  return state.state === 'ready' ? paidView(total, currency, status, state.summary) : null;
}

/** The Paid cell: real amount, "Loading…", or "Couldn't load" (never 0). */
export function PaidCell({ state, view }: { state: PaidState; view: PaidView | null }) {
  if (state.state === 'loading') return <span className="text-gray-400">Loading…</span>;
  if (state.state === 'error' || !view) return <span className="text-red-600">Couldn't load</span>;
  const unknown = state.summary.unknown_currency_paid;
  const text = perCurrency(view.paid);
  return <span>{unknown > 0 ? `${text === '—' ? '' : `${text} · `}${unknown.toLocaleString()} (currency unavailable)` : text}</span>;
}

/** The Still to pay cell. */
export function DueCell({ state, view, currency }: { state: PaidState; view: PaidView | null; currency: string | null }) {
  if (state.state === 'loading') return <span className="text-gray-400">…</span>;
  if (state.state === 'error' || !view) return <span className="text-red-600">Couldn't load</span>;
  if (view.due == null) return <span className="text-gray-400">—</span>;
  return <span className="text-amber-700">{money(view.due, currency)}</span>;
}

/** The payment tag; cancelled rows with money paid say so. */
export function PaidTag({ state, view }: { state: PaidState; view: PaidView | null }) {
  if (state.state !== 'ready' || !view) return null;
  const paidText = view.tag === 'cancelled' && Object.keys(view.paid).length > 0 ? ` · ${perCurrency(view.paid)} paid, not refunded here` : '';
  return (
    <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${PAID_TAG_STYLE[view.tag]}`}>
      {PAID_TAG_LABEL[view.tag]}{paidText}
    </span>
  );
}

/** Panel section "What the customer owes" (F19). */
export function PaymentBreakdown({ state, total, currency, status, depositAmount }: {
  state: PaidState; total: number | null; currency: string | null; status: string; depositAmount?: number | null;
}) {
  return (
    <div className="mt-4 rounded-lg bg-gray-50 p-4">
      <p className="text-xs font-semibold uppercase text-gray-500 mb-2">What the customer owes</p>
      {state.state === 'loading' ? (
        <p className="text-sm text-gray-400">Loading payments…</p>
      ) : state.state === 'error' ? (
        <p role="alert" className="text-sm text-red-600">Couldn't load payments. Paid amounts are not shown rather than shown wrong.</p>
      ) : (
        <Breakdown state={state} total={total} currency={currency} status={status} depositAmount={depositAmount} />
      )}
    </div>
  );
}

function Breakdown({ state, total, currency, status, depositAmount }: {
  state: Extract<PaidState, { state: 'ready' }>; total: number | null; currency: string | null; status: string; depositAmount?: number | null;
}) {
  const view = paidView(total, currency, status, state.summary);
  const labels = paymentLabels(state.summary.payments, depositAmount, total);
  return (
    <div className="space-y-2 text-sm">
      <Line label="Total" value={total != null ? money(Number(total), currency) : '—'} />
      {state.summary.payments.length === 0 ? (
        <p className="text-gray-500">No payments recorded.</p>
      ) : state.summary.payments.map((p, i) => (
        <Line
          key={p.id}
          label={`${labels[i]} · ${fmtDateTime(p.created_at)}${p.payment_method || p.gateway ? ` · ${[p.payment_method, p.gateway].filter(Boolean).join(' via ')}` : ''}`}
          value={`${money(p.amount, p.currency)}${p.status === 'refunded' ? ' (refunded)' : p.refund_amount > 0 ? ` (−${money(p.refund_amount, p.currency)} refunded)` : ''}`}
        />
      ))}
      <div className="border-t border-gray-200 pt-2">
        <Line label="Paid" value={<PaidCell state={state} view={view} />} />
        <Line label="Still to pay" value={<DueCell state={state} view={view} currency={currency} />} />
      </div>
      <PaidTag state={state} view={view} />
    </div>
  );
}

function Line({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4">
      <span className="text-gray-500">{label}</span>
      <span className="text-right font-medium text-gray-900">{value}</span>
    </div>
  );
}
