import { useEffect, useRef, useState } from 'react';
import { adminApiFetch, adminApiGet } from '@/lib/adminApi';
import { useStepUp } from '@/hooks/useStepUp';
import { StepUpDialog } from '@/components/StepUpDialog';
import { adminRefusal, btrimSpaces } from '@/lib/payoutWords';

/**
 * Provider refunds & disputes (chargeback pickup F10–F16, Owner B/F 2026-12-28).
 *
 * A refund or chargeback the provider made on a sale Waaiio holds is picked up by
 * the webhooks and holds the shop's part back from its payout. Staff resolve each
 * one here: Record refund (a real refund; the shop's balance and Waaiio's fee
 * adjust) or Close (not a refund; the hold ends). Each needs a fresh step-up that
 * the database consumes, bound to the event's amount ({"amount":"x.xx"}) or the
 * reason trimmed of spaces only. Reads and actions go through the admin API
 * (the table is service_role only).
 */

export const PAGE_TITLE = 'Provider refunds & disputes';
export const POSSIBLE_DOUBLE = 'This payment has another refund or dispute that is not closed. Check they are not the same money before recording.';
export const TAXED_HINT = "Taxed sale: resolved by the Owner's taxed-refund process.";
const UNREAD = 'Provider refunds could not be read.';
const NOT_SAVED = 'The decision was not saved. Please try again.';

/** F11: the provider's state, picked by staff from the provider dashboard. */
export const PROVIDER_CHOICES = [
  { value: 'succeeded', label: 'Provider confirms the money was taken (refund succeeded / chargeback lost)', hint: '' },
  { value: 'pending', label: 'Still pending at the provider', hint: 'Wait until the provider shows the refund or chargeback as final.' },
  { value: 'reversed', label: 'Shop won / provider reversed it', hint: 'Use Close — not a refund.' },
] as const;
type ProviderChoice = typeof PROVIDER_CHOICES[number]['value'];

const STATE_FILTERS = ['reported', 'deferred', 'matched', 'recorded', 'closed', 'all'] as const;
const STATE_LABELS: Record<string, string> = {
  reported: 'Open', deferred: 'Waiting on a Waaiio refund', matched: 'Waaiio refund', recorded: 'Recorded refund', closed: 'Closed', all: 'All',
};

export interface OutsideEvent {
  id: string; gateway: string; provider_refund_id: string; payment_id: string; business_id: string; shop: string;
  currency: string; amount: number; taxed: boolean; state: string;
  matched_refund_id: string | null; recorded_refund_id: string | null;
  decided_by: string | null; decided_by_name: string | null; decided_at: string | null; close_reason: string | null;
  reported_at: string | null; created_at: string; warning: boolean;
  siblings: Array<{ id: string; state: string; amount: number; provider_refund_id: string; created_at: string }>;
  refunds: Array<{ id: string; amount: number; status: string; provider_refund_id: string | null; created_at: string }>;
}

function money(amount: number, currency: string): string {
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency, currencyDisplay: 'code', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(amount);
  } catch {
    return `${currency} ${amount.toFixed(2)}`;
  }
}

function when(iso: string | null): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export default function ProviderRefunds() {
  const [filter, setFilter] = useState<string>('reported');
  const [events, setEvents] = useState<OutsideEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [readError, setReadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [choice, setChoice] = useState<ProviderChoice | ''>('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const stepUp = useStepUp();
  const callbackRef = useRef<((stepUpId: string) => Promise<void>) | null>(null);
  const loadGen = useRef(0);

  async function load(state = filter) {
    const gen = ++loadGen.current;
    setLoading(true);
    try {
      const res = await adminApiGet(`/api/admin/outside-refunds?state=${encodeURIComponent(state)}`);
      const body = res.ok ? await res.json().catch(() => null) : null;
      if (gen !== loadGen.current) return;
      if (!Array.isArray(body?.events)) { setReadError(UNREAD); return; }
      setEvents(body.events as OutsideEvent[]);
      setReadError('');
    } catch {
      if (gen === loadGen.current) setReadError(UNREAD);
    } finally {
      if (gen === loadGen.current) setLoading(false);
    }
  }

  useEffect(() => { load(filter); }, [filter]);

  function toggle(id: string) {
    setOpen(o => (o === id ? null : id));
    setChoice(''); setReason(''); setActionError('');
  }

  /** One step-up-guarded action; the request runs after the code is entered. */
  async function act(row: OutsideEvent, kind: 'record' | 'close') {
    if (busy) return; // F16: no double tap
    const trimmed = btrimSpaces(reason);
    if (kind === 'record' && choice !== 'succeeded') return;
    if (kind === 'close' && (trimmed.length < 1 || trimmed.length > 500)) return;
    setBusy(true);
    setActionError('');
    const onAuthorized = async (stepUpId: string) => {
      setBusy(true);
      try {
        const res = await adminApiFetch(`/api/admin/outside-refunds/${row.id}/${kind}`,
          kind === 'record' ? { stepUpId, providerStatus: 'succeeded' } : { stepUpId, reason: trimmed });
        const data = await res.json().catch(() => ({}));
        await load().catch(() => {});
        if (!res.ok) { setActionError(adminRefusal(data, NOT_SAVED)); return; }
        setOpen(null); setChoice(''); setReason('');
      } catch {
        await load().catch(() => {});
        setActionError(NOT_SAVED);
      } finally {
        setBusy(false);
      }
    };
    try {
      callbackRef.current = onAuthorized;
      await stepUp.execute({
        actionType: kind === 'record' ? 'refund_record_outside' : 'refund_outside_close',
        targetId: row.id,
        // Bound exactly as the database binds it (M609 record_outside_refund, M572 close_outside_refund).
        params: kind === 'record' ? { amount: row.amount.toFixed(2) } : { reason: trimmed },
        description: `${kind === 'record' ? 'Record refund' : 'Close — not a refund'}: ${row.shop}, ${money(row.amount, row.currency)}`,
        onAuthorized,
      });
    } catch {
      setActionError(NOT_SAVED);
      stepUp.reset();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="p-6" data-testid="provider-refunds-page">
      <h1 className="text-xl font-bold text-gray-900">{PAGE_TITLE}</h1>
      <p className="mt-1 text-sm text-gray-600">
        Refunds and chargebacks the payment provider made on sales Waaiio holds. The shop&apos;s part is held back from its payout until each one is resolved here.
      </p>

      <div className="mt-4 flex items-center gap-2">
        <label className="text-sm text-gray-700" htmlFor="provider-refunds-filter">Show</label>
        <select id="provider-refunds-filter" value={filter} onChange={e => { setOpen(null); setFilter(e.target.value); }}
          className="rounded-lg border border-gray-300 px-2 py-1.5 text-sm">
          {STATE_FILTERS.map(s => <option key={s} value={s}>{STATE_LABELS[s]}</option>)}
        </select>
        <button onClick={() => load()} disabled={loading} className="rounded-lg border border-gray-300 px-3 py-1.5 text-sm disabled:opacity-50">Refresh</button>
      </div>

      {readError && <p role="alert" className="mt-3 text-sm text-red-700" data-testid="provider-refunds-read-error">{readError}</p>}
      {actionError && (
        <div role="alert" className="mt-3 text-sm text-red-700" data-testid="provider-refunds-action-error">
          <p>{actionError}</p>
          <button onClick={() => setActionError('')} className="mt-1 font-medium underline">Dismiss</button>
        </div>
      )}

      {!loading && !readError && events.length === 0 && <p className="mt-6 text-sm text-gray-500">Nothing here.</p>}

      <div className="mt-4 space-y-2">
        {events.map(row => (
          <div key={row.id} className="rounded-lg border border-gray-200 bg-white text-sm" data-testid="provider-refund-row">
            <button onClick={() => toggle(row.id)} aria-expanded={open === row.id} aria-controls={`provider-refund-detail-${row.id}`} className="flex w-full flex-wrap items-center gap-x-4 gap-y-1 px-3 py-2 text-left">
              <span className="font-medium text-gray-900">{row.shop}</span>
              <span>{money(row.amount, row.currency)}</span>
              <span className="text-gray-600">{row.gateway === 'stripe' ? 'Stripe' : row.gateway === 'paystack' ? 'Paystack' : row.gateway}</span>
              <span className="font-mono text-xs text-gray-500">{row.provider_refund_id}</span>
              <span className="text-gray-600">{STATE_LABELS[row.state] ?? row.state}</span>
              {row.taxed && <span className="rounded bg-gray-100 px-1.5 text-xs text-gray-700">Taxed</span>}
              {row.warning && <span className="rounded bg-amber-100 px-1.5 text-xs font-medium text-amber-800" data-testid="possible-double-badge">Possible double</span>}
              <span className="text-xs text-gray-500">{when(row.reported_at || row.created_at)}</span>
            </button>

            {open === row.id && (
              <div id={`provider-refund-detail-${row.id}`} className="border-t border-gray-100 px-3 py-3" data-testid="provider-refund-detail">
                <p className="text-xs text-gray-500">Payment <span className="font-mono">{row.payment_id}</span> · picked up {when(row.created_at)}</p>
                {row.warning && <p role="alert" className="mt-2 rounded bg-amber-50 px-2 py-1.5 text-amber-800" data-testid="possible-double-warning">{POSSIBLE_DOUBLE}</p>}

                {(row.siblings.length > 0 || row.refunds.length > 0) && (
                  <div className="mt-2 text-xs text-gray-700">
                    {row.siblings.map(s => <p key={s.id}>Other provider event: {money(s.amount, row.currency)}, {STATE_LABELS[s.state] ?? s.state}, <span className="font-mono">{s.provider_refund_id}</span></p>)}
                    {row.refunds.map(r => <p key={r.id}>Refund in Waaiio: {money(r.amount, row.currency)}, {r.status}</p>)}
                  </div>
                )}

                {row.state === 'reported' ? (
                  <div className="mt-3 space-y-4">
                    {row.taxed ? (
                      <p className="text-gray-700" data-testid="taxed-hint">{TAXED_HINT}</p>
                    ) : (
                      <fieldset className="space-y-1">
                        <legend className="font-medium text-gray-900">Record refund</legend>
                        <p className="text-xs text-gray-600">Provider id <span className="font-mono">{row.provider_refund_id}</span> · amount {money(row.amount, row.currency)} (from the provider, not editable)</p>
                        {PROVIDER_CHOICES.map(c => (
                          <label key={c.value} className="flex items-start gap-2">
                            <input type="radio" name={`provider-state-${row.id}`} value={c.value} checked={choice === c.value} onChange={() => setChoice(c.value)}
                              aria-describedby={choice === c.value && c.hint ? `provider-choice-hint-${row.id}` : undefined} />
                            <span>{c.label}</span>
                          </label>
                        ))}
                        {choice && PROVIDER_CHOICES.find(c => c.value === choice)?.hint && (
                          <p id={`provider-choice-hint-${row.id}`} className="text-xs text-amber-700" data-testid="provider-choice-hint">{PROVIDER_CHOICES.find(c => c.value === choice)?.hint}</p>
                        )}
                        <button disabled={busy || choice !== 'succeeded'} onClick={() => act(row, 'record')}
                          className="mt-1 rounded-lg bg-green-600 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-50">
                          Record refund
                        </button>
                      </fieldset>
                    )}
                    <div className="space-y-1">
                      <label className="block font-medium text-gray-900" htmlFor={`close-reason-${row.id}`}>Close — not a refund</label>
                      <textarea id={`close-reason-${row.id}`} value={reason} onChange={e => setReason(e.target.value)} maxLength={500} rows={2}
                        placeholder="Reason (up to 500 characters)" className="w-full rounded-lg border border-gray-300 px-2 py-1.5 text-sm" />
                      <button disabled={busy || btrimSpaces(reason).length === 0} onClick={() => act(row, 'close')}
                        className="rounded-lg bg-gray-800 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-50">
                        Close — not a refund
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="mt-3 text-xs text-gray-700" data-testid="provider-refund-readonly">
                    {row.decided_at && <p>Decided by {row.decided_by_name ?? '—'} on {when(row.decided_at)}</p>}
                    {row.close_reason && <p>Reason: {row.close_reason}</p>}
                    {row.recorded_refund_id && <p>Recorded refund <span className="font-mono">{row.recorded_refund_id}</span></p>}
                    {row.matched_refund_id && <p>Matched a refund made in Waaiio <span className="font-mono">{row.matched_refund_id}</span></p>}
                    {row.state === 'deferred' && <p>A refund made in Waaiio is still running on this payment. This is checked again every hour.</p>}
                  </div>
                )}
              </div>
            )}
          </div>
        ))}
      </div>

      <StepUpDialog
        open={stepUp.state.phase === 'awaiting-code' || stepUp.state.phase === 'verifying'}
        description={stepUp.state.description} method={stepUp.state.method}
        error={stepUp.state.error}
        loading={stepUp.state.phase === 'verifying'}
        onSubmit={(code) => { if (callbackRef.current) stepUp.submitCode(code, callbackRef.current); }}
        onCancel={() => { stepUp.reset(); callbackRef.current = null; setBusy(false); }}
      />
    </div>
  );
}
