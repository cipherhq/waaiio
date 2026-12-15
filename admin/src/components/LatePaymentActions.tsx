/**
 * Late payment part 4 (L4): admin actions on one open case — hand-close (F32), review -> late
 * (S6a), custody correction (F36) and acknowledge (F38). The server checks the role again, and
 * each change except acknowledge needs a step-up that the database consumes, bound to this case
 * and the exact (trimmed) values. Nothing here moves customer money.
 */
import { useRef, useState } from 'react';
import { useStepUp } from '@/hooks/useStepUp';
import { StepUpDialog } from '@/components/StepUpDialog';
import { adminApiFetch } from '@/lib/adminApi';

export const LATE_WRITE_ROLES = ['admin'];
export const LATE_ACK_ROLES = ['admin', 'finance'];

/** The database trims exactly these; the step-up is bound to the trimmed text. */
const trim = (s: string) => s.replace(/^[ \t\n\r\f\v]+|[ \t\n\r\f\v]+$/g, '');

/**
 * Admin words for who holds the money (Owner, 2026-12-15: "Approve + fix the 2"). The shop's
 * LU2 labels ("Held by you") read wrongly to staff, so admin uses its own plain words.
 * 'unknown' is never a correction target, so it has no option here.
 */
export const ADMIN_CUSTODY_WORDS: Record<string, string> = {
  merchant_own: "Shop's own account",
  merchant_split: 'Split payment',
  waaiio_held: 'Waaiio holds it',
};

export type LateCase = { id: string; kind: string; reason: string; state: string; custody_label: string | null };

export function LatePaymentActions({ row, role, onChanged }: { row: LateCase; role?: string; onChanged: () => void }) {
  const stepUp = useStepUp();
  const callbackRef = useRef<((stepUpId: string) => Promise<void>) | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [result, setResult] = useState<'no_action' | 'money_returned'>('no_action');
  const [reference, setReference] = useState('');
  const [refundDate, setRefundDate] = useState('');
  const [closeReason, setCloseReason] = useState('');
  const [newKind, setNewKind] = useState('late');
  const [kindReason, setKindReason] = useState('');
  const [custody, setCustody] = useState('merchant_own');
  const [providerRef, setProviderRef] = useState('');
  const [custodyReason, setCustodyReason] = useState('');

  const canWrite = !!role && LATE_WRITE_ROLES.includes(role);
  const canAck = !!role && LATE_ACK_ROLES.includes(role);
  const open = row.state === 'open';
  if (!open || (!canWrite && !canAck)) return null;
  const path = `/api/admin/late-payments/${row.id}`;
  const custodyUnknown = row.custody_label === 'Not known';

  async function post(body: Record<string, unknown>) {
    const res = await adminApiFetch(path, body);
    const data = await res.json().catch(() => ({}));
    setMessage(res.ok ? 'Saved.' : data.error || 'Not saved. Please try again.');
    if (res.ok) onChanged();
  }

  async function change(actionType: string, params: Record<string, unknown>, description: string, body: Record<string, unknown>) {
    setMessage('');
    setBusy(true);
    const onAuthorized = async (stepUpId: string) => {
      callbackRef.current = null;
      try { await post({ ...body, stepUpId }); } catch { setMessage('Not saved. Please try again.'); } finally { setBusy(false); }
    };
    callbackRef.current = onAuthorized;
    try {
      await stepUp.execute({ actionType, targetId: row.id, params, description, onAuthorized });
    } catch (err) {
      callbackRef.current = null;
      setBusy(false);
      setMessage(err instanceof Error ? err.message : 'Authorization failed');
      stepUp.reset();
    }
  }

  function handClose() {
    const reason = trim(closeReason);
    const ref = result === 'money_returned' ? trim(reference) : '';
    const date = result === 'money_returned' ? refundDate : '';
    if (reason.length < 3) { setMessage('Enter a reason of 3 to 500 characters.'); return; }
    if (result === 'money_returned' && (!ref || !/^\d{4}-\d{2}-\d{2}$/.test(date))) {
      setMessage("Enter the shop's refund reference and the refund date."); return;
    }
    void change('late_payment_hand_close',
      { reason, reference: ref || null, refund_date: date || null, result },
      `Close this case by hand (${result === 'money_returned' ? 'money returned' : 'no action'}): ${reason}`,
      { action: 'hand_close', result, reference: ref || null, refundDate: date || null, reason });
  }

  function reclassify() {
    const reason = trim(kindReason);
    if (reason.length < 3) { setMessage('Enter a reason of 3 to 500 characters.'); return; }
    void change('late_payment_reclassify', { new_kind: newKind, reason },
      `Change this case to "${newKind === 'late' ? 'Closed order / Second payment' : 'Payment to check'}": ${reason}`,
      { action: 'reclassify', newKind, reason });
  }

  function correctCustody() {
    const reason = trim(custodyReason);
    const ref = trim(providerRef);
    if (!ref) { setMessage("Enter the provider's reference."); return; }
    if (reason.length < 3) { setMessage('Enter a reason of 3 to 500 characters.'); return; }
    void change('late_payment_custody_correct', { custody, provider_reference: ref, reason },
      `Set who holds the money: ${ADMIN_CUSTODY_WORDS[custody]}, provider reference ${ref}: ${reason}`,
      { action: 'correct_custody', custody, providerReference: ref, reason });
  }

  async function acknowledge() {
    setMessage('');
    setBusy(true);
    try { await post({ action: 'acknowledge' }); } catch { setMessage('Not saved. Please try again.'); } finally { setBusy(false); }
  }

  const input = 'rounded-lg border border-gray-300 px-2 py-1 text-xs';
  const button = 'rounded-lg bg-brand px-3 py-1 text-xs font-semibold text-white disabled:opacity-50';
  return (
    <div className="mt-4 space-y-3 border-t border-gray-200 pt-3" data-testid="late-payment-actions">
      {canAck && (
        <button type="button" className={button} disabled={busy} onClick={acknowledge}>Acknowledge</button>
      )}
      {canWrite && (
        <>
          <fieldset className="space-y-1">
            <legend className="text-xs font-semibold text-gray-600">Close by hand</legend>
            <select aria-label="Close result" className={input} value={result} onChange={e => setResult(e.target.value as 'no_action' | 'money_returned')}>
              <option value="no_action">No action</option>
              <option value="money_returned">Money returned by the shop</option>
            </select>
            {result === 'money_returned' && (
              <>
                <input aria-label="Refund reference" className={input} placeholder="Shop's refund reference" value={reference} onChange={e => setReference(e.target.value)} />
                <input aria-label="Refund date" type="date" className={input} value={refundDate} onChange={e => setRefundDate(e.target.value)} />
              </>
            )}
            <input aria-label="Close reason" className={input} placeholder="Reason" value={closeReason} onChange={e => setCloseReason(e.target.value)} />
            <button type="button" className={button} disabled={busy} onClick={handClose}>Close</button>
          </fieldset>
          {(row.kind === 'payment_review' || row.kind === 'internal_review') && (
            <fieldset className="space-y-1">
              <legend className="text-xs font-semibold text-gray-600">Change kind</legend>
              <select aria-label="New kind" className={input} value={newKind} onChange={e => setNewKind(e.target.value)}>
                <option value="late">Closed order / Second payment</option>
                {row.kind === 'internal_review' && <option value="payment_review">Payment to check</option>}
              </select>
              <input aria-label="Kind reason" className={input} placeholder="Reason" value={kindReason} onChange={e => setKindReason(e.target.value)} />
              <button type="button" className={button} disabled={busy} onClick={reclassify}>Change</button>
            </fieldset>
          )}
          {custodyUnknown && (
            <fieldset className="space-y-1">
              <legend className="text-xs font-semibold text-gray-600">Who holds the money</legend>
              <select aria-label="Custody" className={input} value={custody} onChange={e => setCustody(e.target.value)}>
                {Object.entries(ADMIN_CUSTODY_WORDS).map(([value, words]) => (
                  <option key={value} value={value}>{words}</option>
                ))}
              </select>
              <input aria-label="Provider reference" className={input} placeholder="Provider's reference" value={providerRef} onChange={e => setProviderRef(e.target.value)} />
              <input aria-label="Custody reason" className={input} placeholder="Reason" value={custodyReason} onChange={e => setCustodyReason(e.target.value)} />
              <button type="button" className={button} disabled={busy} onClick={correctCustody}>Save</button>
            </fieldset>
          )}
        </>
      )}
      {message && <p role="status" className="text-xs text-gray-700">{message}</p>}
      <StepUpDialog
        open={!!callbackRef.current && (stepUp.state.phase === 'awaiting-code' || stepUp.state.phase === 'verifying' || stepUp.state.phase === 'error')}
        description={stepUp.state.description} method={stepUp.state.method}
        error={stepUp.state.error} loading={stepUp.state.phase === 'verifying'}
        onSubmit={async code => { if (callbackRef.current) await stepUp.submitCode(code, callbackRef.current); }}
        onCancel={() => { stepUp.reset(); callbackRef.current = null; setBusy(false); }}
      />
    </div>
  );
}
