/**
 * Tell a country's shops before it opens the payment fee (fee pass-on F57, S31).
 *
 * "Check" lists every active shop in the country and where it stands: to be told, already told,
 * to be retried, or started with no result (staff decide; never sent again by itself). It sends
 * nothing. "Send" needs a full admin and a security code bound to this country and opening date;
 * it sends the approved email and dashboard alert to shops not yet told and retries known
 * failures, one batch at a time. The server refuses it until the public pages carry the payment
 * fee words, and for an opening less than 30 days away.
 */
import { useRef, useState } from 'react';
import type { CountryRow } from '@/lib/countries';
import { adminApiFetch } from '@/lib/adminApi';
import { useStepUp } from '@/hooks/useStepUp';
import { StepUpDialog } from '@/components/StepUpDialog';

const PATH = '/api/admin/customer-fee/notice';

type ShopState = 'told' | 'to_send' | 'retry' | 'started_no_result';
interface ShopStatus { businessId: string; name: string; state: ShopState; failedReason?: string }
interface Preview { country: string; opensOn: string; publicFrom: string | null; shops: ShopStatus[] }
interface RunResult {
  sent: number; alreadyTold: number; remaining: number; stoppedReason?: string;
  failed: Array<{ name: string; reason: string }>;
  startedNoResult: Array<{ name: string }>;
}

const STATE_LABEL: Record<ShopState, string> = {
  to_send: 'To be told',
  told: 'Told',
  retry: 'Failed, will be retried',
  started_no_result: 'Started, no result: check by hand',
};

export function CustomerFeeNoticePanel({ countries, canMutate }: { countries: CountryRow[]; canMutate: boolean }) {
  const [country, setCountry] = useState('');
  const [opensOn, setOpensOn] = useState('');
  // The recorded exception to 30 days' notice (Owner decision 2026-12-28, "open at release").
  const [withoutNotice, setWithoutNotice] = useState(false);
  const [reason, setReason] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [result, setResult] = useState<RunResult | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [sending, setSending] = useState(false);
  const stepUp = useStepUp();
  // From pressing Send until the run has answered (security check included): no second press.
  // A check that ended in an error frees the button again.
  const stepUpRunning = stepUp.state.phase !== 'idle' && stepUp.state.phase !== 'done' && stepUp.state.phase !== 'error';
  const sendLocked = busy || sending || stepUpRunning;
  const callbackRef = useRef<((stepUpId: string) => Promise<void>) | null>(null);

  async function post(body: Record<string, unknown>) {
    const res = await adminApiFetch(PATH, body);
    const data = await res.json().catch(() => ({})) as Record<string, unknown>;
    return { ok: res.ok, data };
  }

  async function check() {
    setError(''); setResult(null); setPreview(null);
    if (!country || !opensOn) { setError('Choose a country and the date it opens.'); return; }
    setBusy(true);
    try {
      const { ok, data } = await post({ mode: 'preview', country, opensOn, ...(withoutNotice ? { withoutNotice: true } : {}) });
      if (!ok) { setError(typeof data.error === 'string' ? data.error : 'Could not check the shops.'); return; }
      setPreview(data as unknown as Preview);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not check the shops.');
    } finally {
      setBusy(false);
    }
  }

  function send() {
    if (!preview || sendLocked) return;
    setError(''); setResult(null);
    const waiver = withoutNotice ? { reason: reason.trim() } : null;
    if (waiver && waiver.reason.length < 10) { setError('Say why the shops are not given 30 days\' notice.'); return; }
    const onAuthorized = async (stepUpId: string) => {
      setSending(true);
      try {
        const { data } = await post({
          mode: 'send', country: preview.country, opensOn: preview.opensOn, stepUpId,
          ...(waiver ? { withoutNotice: true, withoutNoticeReason: waiver.reason } : {}),
        });
        if (typeof data.error === 'string') { setError(data.error); return; }
        setResult(data as unknown as RunResult);
        if ((data as unknown as RunResult).stoppedReason) setError((data as unknown as RunResult).stoppedReason!);
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Could not tell the shops.');
      } finally {
        setSending(false);
      }
    };
    callbackRef.current = onAuthorized;
    stepUp.execute({
      actionType: 'admin_broadcast',
      targetId: null,
      params: {
        kind: 'customer_fee_notice', country: preview.country, opens_on: preview.opensOn,
        ...(waiver ? { without_notice: true, without_notice_reason: waiver.reason } : {}),
      },
      description: `Tell the shops in ${preview.country} about the payment fee (opens ${preview.opensOn})`
        + (waiver ? `, without 30 days' notice: ${waiver.reason}` : ''),
      onAuthorized,
    }).catch((e: unknown) => {
      // Before the code dialog opens: say it here, or Send looks as if it did nothing.
      setError(e instanceof Error && e.message ? e.message : 'Could not start the security check.');
    });
  }

  const counts = preview ? preview.shops.reduce<Record<ShopState, number>>(
    (acc, s) => ({ ...acc, [s.state]: acc[s.state] + 1 }), { to_send: 0, told: 0, retry: 0, started_no_result: 0 },
  ) : null;
  const toSend = counts ? counts.to_send + counts.retry : 0;

  return (
    <section className="mt-8 rounded-2xl border border-gray-200 bg-white p-6" aria-labelledby="customer-fee-notice-heading">
      <h2 id="customer-fee-notice-heading" className="text-lg font-semibold text-gray-900">Tell shops before a country opens</h2>
      <p className="mt-1 text-sm text-gray-500">
        Every active shop in the country gets one email and one dashboard alert, at least 30 days before the
        payment fee opens there. Nobody is told twice. Check first; checking sends nothing.
      </p>

      <div className="mt-4 flex flex-wrap items-end gap-3">
        <label className="text-sm text-gray-700">
          Country
          <select aria-label="Country to tell" value={country} onChange={e => { setCountry(e.target.value); setPreview(null); setResult(null); }}
            className="mt-1 block rounded-lg border border-gray-300 px-3 py-2 text-sm">
            <option value="">Choose…</option>
            {countries.map(c => <option key={c.code} value={c.code}>{c.name} ({c.code})</option>)}
          </select>
        </label>
        <label className="text-sm text-gray-700">
          Opens on
          <input aria-label="Opens on" type="date" value={opensOn} onChange={e => { setOpensOn(e.target.value); setPreview(null); setResult(null); }}
            className="mt-1 block rounded-lg border border-gray-300 px-3 py-2 text-sm" />
        </label>
        <button type="button" onClick={check} disabled={busy || sending || stepUpRunning}
          className="rounded-xl border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50">
          Check
        </button>
      </div>

      {canMutate && (
        <div className="mt-3 text-sm text-gray-700">
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={withoutNotice}
              onChange={e => { setWithoutNotice(e.target.checked); setPreview(null); setResult(null); }} />
            Open without 30 days&rsquo; notice
          </label>
          {withoutNotice && (
            <label className="mt-2 block">
              Reason (kept in the audit record)
              <textarea aria-label="Reason for opening without 30 days' notice" aria-required="true" value={reason}
                onChange={e => setReason(e.target.value)} rows={2}
                className="mt-1 block w-full rounded-lg border border-gray-300 px-3 py-2 text-sm" />
            </label>
          )}
        </div>
      )}

      {error && <p role="alert" className="mt-3 text-sm text-red-600">{error}</p>}

      {preview && counts && (
        <div className="mt-4 text-sm text-gray-700" data-testid="customer-fee-notice-preview">
          <p>
            {preview.shops.length} active shops: {counts.to_send} to be told, {counts.told} told,
            {' '}{counts.retry} to retry, {counts.started_no_result} started with no result.
          </p>
          {!preview.publicFrom && (
            <p className="mt-2 text-amber-700">
              The public pages do not mention the payment fee yet, so shops cannot be told yet.
            </p>
          )}
          {preview.shops.filter(s => s.state !== 'told' && s.state !== 'to_send').length > 0 && (
            <ul className="mt-2 list-disc pl-5">
              {preview.shops.filter(s => s.state !== 'told' && s.state !== 'to_send').map(s => (
                <li key={s.businessId}>{s.name}: {STATE_LABEL[s.state]}{s.failedReason ? ` (${s.failedReason})` : ''}</li>
              ))}
            </ul>
          )}
          {canMutate && (
            <button type="button" onClick={send} disabled={toSend === 0 || !preview.publicFrom || sendLocked}
              className="mt-3 rounded-xl bg-brand px-4 py-2 text-sm font-medium text-white disabled:opacity-50">
              {sending || stepUpRunning ? 'Sending…' : `Send to ${toSend} shops`}
            </button>
          )}
        </div>
      )}

      {result && (
        <p role="status" className="mt-3 text-sm text-gray-700">
          Sent {result.sent}. Already told {result.alreadyTold}. Failed {result.failed.length}.
          {' '}Started with no result {result.startedNoResult.length}.
          {result.remaining > 0 ? ` ${result.remaining} left: check and send again.` : ''}
        </p>
      )}

      <StepUpDialog
        open={stepUp.state.phase === 'awaiting-code' || stepUp.state.phase === 'verifying'}
        description={stepUp.state.description} method={stepUp.state.method}
        error={stepUp.state.error}
        loading={stepUp.state.phase === 'verifying'}
        onSubmit={(code) => { if (callbackRef.current) void stepUp.submitCode(code, callbackRef.current); }}
        onCancel={() => { stepUp.reset(); callbackRef.current = null; }}
      />
    </section>
  );
}
