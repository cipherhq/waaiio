import { useEffect, useRef, useState } from 'react';
import { supabase, adminDb } from '@/lib/supabase';
import { adminApiGet } from '@/lib/adminApi';
import { useStepUp } from '@/hooks/useStepUp';
import { StepUpDialog } from '@/components/StepUpDialog';
import { adminRefusal, APPROVED_STATE_WORDS, btrimSpaces, DECISION_NOT_SAVED, REFUND_STATE_WORDS } from '@/lib/payoutWords';

/**
 * Refunds waiting for Waaiio's approval (refund fix PR 5c; approved words N29,
 * N13, N22, N33). A shop's refund that would leave the shop owing Waaiio waits
 * here; it is not a customer request. Approve sends it at once; decline is
 * final and its reason is sent to the shop. Each decision needs a fresh
 * step-up, consumed by the database function and bound to the decision, the
 * amount (approve) and the reason trimmed of spaces only (as SQL btrim).
 *
 * The "would leave the shop owing" figure is the shop's debt from the one sum
 * (max(0, -debt_view)); the database works it out again when an admin decides.
 */

/** Reason recorded in the audit for an approval (approve has no reason field in N13). */
export const APPROVE_AUDIT_REASON = 'Approved in Admin, Payments';

/** Existing approved words for a failed read of the queue. */
const UNREAD = 'Refunds waiting for approval could not be read.';

interface Waiting {
  id: string; amount: number; business_id: string; payment_id: string; created_at: string;
  /** null when the payment's currency could not be read: the row shows "—" and cannot be approved. */
  shop: string; currency: string | null; owing: number | null;
}

function money(amount: number, currency: string | null): string {
  if (!currency) return '—';
  try {
    const digits = Number.isInteger(amount) ? 0 : 2;
    return new Intl.NumberFormat('en', { style: 'currency', currency, currencyDisplay: 'code', minimumFractionDigits: digits, maximumFractionDigits: digits }).format(amount);
  } catch {
    return `${currency} ${amount}`;
  }
}

/**
 * refreshSignal: given by Admin Payments, bumped after each of its successful
 * reads (every 30 seconds; during a Payments outage the page shows its error
 * view and the queue is not shown). The queue then reads again, except
 * while a decision request is in flight, so nothing typed is lost. Without it
 * the queue reads once.
 *
 * A failed read keeps the rows already shown, says so and disables Approve and
 * Decline until a read succeeds (refund fix PR 6b). The read error and the
 * error of a decision are kept apart: a refresh clears only the read error; a
 * refused decision stays until the admin's next decision or Dismiss.
 */
export function RefundApprovalQueue({ canDecide, refreshSignal, fromRoute = false }: { canDecide: boolean; refreshSignal?: number; fromRoute?: boolean }) {
  const [rows, setRows] = useState<Waiting[]>([]);
  const [readError, setReadError] = useState('');
  // The last read of the waiting refunds failed: the rows shown are the previous ones.
  const [stale, setStale] = useState(false);
  const [actionError, setActionError] = useState('');
  // What happened to an approved refund that was not finished (kept on screen until dismissed).
  const [notices, setNotices] = useState<string[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [declining, setDeclining] = useState<string | null>(null);
  const [declineReason, setDeclineReason] = useState('');
  const stepUp = useStepUp();
  const callbackRef = useRef<((stepUpId: string) => Promise<void>) | null>(null);
  // Each read takes a number; a read that finishes after a newer one started is dropped,
  // so a slow, stale read can never overwrite what a later read (or a decision) showed.
  const loadGen = useRef(0);

  async function load() {
    const gen = ++loadGen.current;
    const current = () => gen === loadGen.current;
    let refunds: Array<{ id: string; amount: number; business_id: string; payment_id: string; created_at: string }>;
    let names: Map<string, string>;
    let currencies: Map<string, string>;
    let partReadFailed = false;
    if (fromRoute) {
      // Finance (view only, F28): the read-only route; the browser's table reads are admin-only.
      const res = await adminApiGet('/api/admin/payments?queue=waiting').catch(() => null);
      const body = res && res.ok ? await res.json().catch(() => null) : null;
      if (!current()) return;
      if (!Array.isArray(body?.data)) { setReadError(UNREAD); setStale(true); return; }
      const data = body.data as Array<{ id: string; amount: number; business_id: string; payment_id: string; created_at: string; shop: string; currency: string | null }>;
      refunds = data;
      names = new Map(data.map(r => [r.business_id, r.shop]));
      currencies = new Map(data.filter(r => r.currency).map(r => [r.payment_id, r.currency as string]));
    } else {
      const { data, error: refundsError } = await adminDb.from('refunds')
        .select('id, amount, business_id, payment_id, created_at')
        .eq('status', 'awaiting_approval').order('created_at', { ascending: true });
      if (!current()) return;
      if (refundsError || !Array.isArray(data)) {
        // Keep the rows (and an open decline field with its reason); no decision until a read succeeds.
        setReadError(UNREAD); setStale(true); return;
      }
      refunds = data;
      if (refunds.length === 0) { setRows([]); setReadError(''); setStale(false); return; }
      const shopIds = [...new Set(refunds.map(r => r.business_id as string))];
      const paymentIds = [...new Set(refunds.map(r => r.payment_id as string))];
      const [{ data: shops, error: shopsError }, { data: payments, error: paymentsError }] = await Promise.all([
        adminDb.from('businesses').select('id, name').in('id', shopIds),
        adminDb.from('payments').select('id, currency').in('id', paymentIds),
      ]);
      if (!current()) return;
      // A failed read is said, not filled with a default (no assumed currency).
      partReadFailed = !!(shopsError || paymentsError);
      names = new Map((shops || []).map((b: { id: string; name: string }) => [b.id, b.name]));
      currencies = new Map((payments || []).map((p: { id: string; currency: string }) => [p.id, p.currency]));
    }
    if (refunds.length === 0) { setRows([]); setReadError(''); setStale(false); return; }

    const { data: sessionData } = await supabase.auth.getSession();
    const token = sessionData?.session?.access_token;
    const apiUrl = import.meta.env.VITE_API_URL || '';
    const owingCache = new Map<string, number | null>();
    async function owing(businessId: string, currency: string): Promise<number | null> {
      const key = `${businessId}:${currency}`;
      if (owingCache.has(key)) return owingCache.get(key)!;
      let value: number | null = null;
      if (token && /^[A-Z]{3}$/.test(currency)) {
        const res = await fetch(`${apiUrl}/api/admin/payouts/figures?businessId=${businessId}&currency=${currency}`, {
          headers: { Authorization: `Bearer ${token}` },
        }).catch(() => null);
        const body = res && res.ok ? await res.json().catch(() => null) : null;
        const debt = Number(body?.figures?.debt_view);
        if (Number.isFinite(debt)) value = Math.max(0, -debt);
      }
      owingCache.set(key, value);
      return value;
    }

    const out: Waiting[] = [];
    for (const r of refunds as { id: string; amount: number; business_id: string; payment_id: string; created_at: string }[]) {
      const currency = currencies.get(r.payment_id) || null;
      out.push({ ...r, amount: Number(r.amount), shop: names.get(r.business_id) || r.business_id, currency, owing: currency ? await owing(r.business_id, currency) : null });
    }
    if (!current()) return;
    setRows(out);
    setReadError(partReadFailed ? UNREAD : '');
    setStale(false);
  }

  useEffect(() => {
    if (refreshSignal === undefined) { load(); return; }
    if (refreshSignal === 0) return; // the page has not read yet
    // Skipped only while a decision request is in flight; an open decline field keeps
    // its reason (a read never touches it) and the step-up window is modal.
    if (busy) return;
    load();
  }, [refreshSignal]);

  // The decline field stays open while its refund is still waiting; if it has left the list
  // after a successful read, close it (a failed read keeps the rows, so it stays open).
  useEffect(() => {
    if (declining && !rows.some(r => r.id === declining)) { setDeclining(null); setDeclineReason(''); }
  }, [rows, declining]);

  async function decide(row: Waiting, decision: 'approve' | 'decline') {
    const reason = btrimSpaces(decision === 'approve' ? APPROVE_AUDIT_REASON : declineReason);
    if (!reason) return;
    setBusy(row.id);
    setActionError('');
    try {
      const onAuthorized = async (stepUpId: string) => {
        // The step-up dialog runs this after the code is entered, outside decide()'s
        // try: a failure here must still show (the hook would only keep it to itself).
        setBusy(row.id); // the request is in flight: page refreshes wait for its answer
        try {
          const { data: sessionData } = await supabase.auth.getSession();
          const token = sessionData?.session?.access_token;
          if (!token) { setActionError('Session expired — please re-login'); return; }
          const apiUrl = import.meta.env.VITE_API_URL || '';
          const res = await fetch(`${apiUrl}/api/admin/refunds/${row.id}/decide`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ decision, reason, stepUpId }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            // Read again first (for example "This refund was already decided."), then say why.
            await load().catch(() => {});
            setActionError(adminRefusal(data, DECISION_NOT_SAVED));
            return;
          }
          setDeclining(null); setDeclineReason('');
          // Approved but not finished: say what happened (W4, W5, N1); for a failed refund the
          // provider's own reason (B12), sent only with state 'failed'; else B10/B11. Any other
          // text from the server is never shown. It stays approved; the note stays on screen.
          if (decision === 'approve' && typeof data.state === 'string' && data.state !== 'success') {
            const providerReason = data.state === 'failed' && typeof data.message === 'string' && data.message;
            const text = REFUND_STATE_WORDS[data.state] || providerReason || APPROVED_STATE_WORDS[data.state] || data.state;
            setNotices(n => [...n, `${row.shop}, ${money(row.amount, row.currency)}: ${text}`]);
          }
          await load();
        } catch {
          // The server may have recorded it before the connection dropped: read again so
          // the queue shows its true state, then say the answer was not confirmed.
          await load().catch(() => {});
          setActionError(DECISION_NOT_SAVED);
        } finally {
          setBusy(null);
        }
      };
      callbackRef.current = onAuthorized;
      await stepUp.execute({
        actionType: 'refund_debt_approve',
        targetId: row.id,
        params: decision === 'approve'
          ? { amount: row.amount.toFixed(2), decision: 'approve', reason }
          : { decision: 'decline', reason },
        description: `${decision === 'approve' ? 'Approve refund' : 'Decline'}: ${row.shop}, ${money(row.amount, row.currency)}`,
        onAuthorized,
      });
    } catch {
      setActionError(DECISION_NOT_SAVED);
      stepUp.reset();
    } finally {
      setBusy(null);
    }
  }

  if (rows.length === 0 && !readError && !actionError && notices.length === 0) return null;

  return (
    <div className="mt-4 rounded-xl border border-purple-200 bg-purple-50 p-4" data-testid="refund-approval-queue">
      {/* N29 (approved words) */}
      <h3 className="text-sm font-semibold text-purple-900">Refunds waiting for Waaiio&apos;s approval</h3>
      <p className="mt-0.5 text-xs text-purple-800">Refunds a shop made that would leave it owing money. Not customer requests.</p>
      {readError && <p role="alert" className="mt-2 text-xs text-red-700" data-testid="refund-approval-read-error">{readError}</p>}
      {actionError && (
        <div role="alert" className="mt-2 text-xs text-red-700" data-testid="refund-approval-action-error">
          <p>{actionError}</p>
          <button onClick={() => setActionError('')} className="mt-1 font-medium underline">Dismiss</button>
        </div>
      )}
      {notices.length > 0 && (
        <div className="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800" data-testid="refund-approval-notices">
          {notices.map((n, i) => <p key={i}>{n}</p>)}
          <button onClick={() => setNotices([])} className="mt-1 font-medium underline">Dismiss</button>
        </div>
      )}
      <div className="mt-3 space-y-2">
        {rows.map(row => (
          <div key={row.id} className="rounded-lg bg-white px-3 py-2 text-sm" data-testid="refund-approval-row">
            <div className="flex items-center justify-between gap-3">
              <div>
                {/* N13 (approved words); N22 as the status */}
                <p className="text-gray-900">
                  Refunds waiting for approval: {row.shop}, {money(row.amount, row.currency)}, would leave the shop owing {row.owing === null ? '—' : money(row.owing, row.currency)}.
                </p>
                <p className="text-xs text-amber-700">Waiting for approval</p>
              </div>
              {canDecide && (
                <div className="flex shrink-0 gap-2">
                  <button disabled={stale || busy === row.id || !row.currency} onClick={() => decide(row, 'approve')}
                    className="rounded-lg bg-green-100 px-3 py-1.5 text-xs font-medium text-green-700 hover:bg-green-200 disabled:opacity-50">
                    Approve refund
                  </button>
                  <button disabled={stale || busy === row.id} onClick={() => { setDeclining(row.id); setDeclineReason(''); }}
                    className="rounded-lg bg-red-100 px-3 py-1.5 text-xs font-medium text-red-700 hover:bg-red-200 disabled:opacity-50">
                    Decline
                  </button>
                </div>
              )}
            </div>
            {declining === row.id && (
              <div className="mt-2 flex items-end gap-2">
                <label className="flex-1 text-xs text-gray-700">
                  {/* N33 (approved words) */}
                  Reason (sent to the shop)
                  <input value={declineReason} onChange={e => setDeclineReason(e.target.value)} maxLength={500}
                    className="mt-1 w-full rounded-lg border border-gray-300 px-2 py-1.5 text-sm" />
                </label>
                <button disabled={stale || !declineReason.trim() || busy === row.id} onClick={() => decide(row, 'decline')}
                  className="rounded-lg bg-red-600 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-50">
                  Decline
                </button>
                <button disabled={busy === row.id} onClick={() => { setDeclining(null); setDeclineReason(''); }}
                  className="rounded-lg border border-gray-300 px-3 py-1.5 text-xs font-medium text-gray-700 disabled:opacity-50">
                  Cancel
                </button>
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
        onCancel={() => { stepUp.reset(); callbackRef.current = null; }}
      />
    </div>
  );
}

/** N37 (approved words): "Approved by {admin} on {date}" for the payment's approved refunds. */
export function RefundApprovalNote({ paymentId }: { paymentId: string }) {
  const [lines, setLines] = useState<string[]>([]);
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const { data: refunds } = await adminDb.from('refunds').select('approved_by, approved_at')
        .eq('payment_id', paymentId).not('approved_at', 'is', null).order('approved_at', { ascending: true });
      const rows = (refunds || []) as { approved_by: string | null; approved_at: string }[];
      if (rows.length === 0) { if (!cancelled) setLines([]); return; }
      const ids = [...new Set(rows.map(r => r.approved_by).filter((id): id is string => !!id))];
      const { data: admins } = ids.length
        ? await adminDb.from('profiles').select('id, first_name, last_name, email').in('id', ids)
        : { data: [] };
      const names = new Map((admins || []).map((a: { id: string; first_name?: string | null; last_name?: string | null; email?: string | null }) =>
        [a.id, [a.first_name, a.last_name].filter(Boolean).join(' ') || a.email || a.id]));
      const fmt = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
      if (!cancelled) setLines(rows.map(r => `Approved by ${(r.approved_by && names.get(r.approved_by)) || r.approved_by || '—'} on ${fmt(r.approved_at)}`));
    })();
    return () => { cancelled = true; };
  }, [paymentId]);
  if (lines.length === 0) return null;
  return (
    <div data-testid="refund-approved-note" className="mt-2 space-y-0.5 text-xs text-gray-600">
      {lines.map((l, i) => <p key={i}>{l}</p>)}
    </div>
  );
}
