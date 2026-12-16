/**
 * Waaiio Delivery rider payouts and the payout float (requirements r3.1 PR-6, WD-F54/F55, WD-M11/M12; M624).
 *
 *  - Float: what is left to send, the low-water line, today's total against the daily cap for all riders.
 *  - Needs a person: payouts waiting for a desk check (a new rider's first jobs, a rider's daily automatic limit, a
 *    correction, a reversal), failed three times, waiting for the float or the cap, or with an unknown result.
 *    "Checked, send it", "Try again" and "Release over the cap" need a note and a step-up; the admin who handled the
 *    job, or who made or adjusted the earning, cannot do it (checked in the database). A payout past the daily cap for
 *    all riders waits for that release (Owner 2026-12-14, Q1 = B) and may then go over the cap.
 *  - Top-ups: one admin records money sent into the payout account, a different admin approves it.
 *
 * Every change is checked again on the server and inside the database (private.wdp_admin / wdp_top_up).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { adminApiFetch, adminApiGet } from '@/lib/adminApi';
import { useStepUp } from '@/hooks/useStepUp';
import { StepUpDialog } from '@/components/StepUpDialog';
import { useAdminSession } from '@/components/AdminLayout';
import {
  payoutStepUpParams, topUpDecideStepUpParams, topUpRecordStepUpParams, type PayoutAdminAction, type TopUpDecision,
} from '../../../lib/waaiio-delivery/payouts/step-up';

type Row = Record<string, any>;
const API = '/api/admin/waaiio-delivery/payouts';
const naira = (minor: number | null | undefined) => (minor === null || minor === undefined ? '—' : `₦${(Number(minor) / 100).toLocaleString('en-NG')}`);
const when = (t: string | null | undefined) => (t ? new Date(t).toLocaleString() : '—');

const box = 'rounded-2xl border border-gray-200 bg-white p-4 dark:bg-gray-900 dark:border-gray-700';
const input = 'w-full rounded-lg border border-gray-300 px-3 py-2 text-sm dark:bg-gray-800 dark:border-gray-600 dark:text-white';
const button = 'rounded-lg bg-purple-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-purple-700 disabled:opacity-50';
const secondary = 'rounded-lg border border-gray-300 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800';
const muted = 'text-xs text-gray-500 dark:text-gray-400';

export const STATUS_LABELS: Record<string, string> = {
  queued: 'Queued', waiting_check: 'Waiting for a desk check', waiting_float: 'Waiting for the float', waiting_cap: 'Waiting: daily cap reached',
  sending: 'Sending', unknown: 'Result unknown (checking)', retry_wait: 'Will try again', paid: 'Paid', failed_final: 'Failed 3 times',
  reversed: 'Reversed by the bank',
};
export const REASON_LABELS: Record<string, string> = {
  first_jobs: "New rider's first jobs", rider_daily_cap: "Over the rider's daily automatic limit", adjustment: 'A correction to pay',
  adjusted_down: 'Pay was corrected down (not sent)', reversed: 'Bank reversed it', two_person: 'Held by the desk', no_account: 'No active bank account',
  bank_hold: 'New bank details (48-hour wait)', over_max: 'Over the largest single transfer', currency: 'Not naira',
  platform_daily_cap: 'Daily cap for all riders reached (waits for a second admin to release it)', float_short: 'Float too low',
  balance_short: 'Payout account balance below the float',
};
/** A desk check can clear these reasons; the others clear by themselves or need another fix first. */
export const CHECKABLE = new Set(['first_jobs', 'rider_daily_cap', 'adjustment', 'reversed']);

const WORDS: Record<string, string> = {
  same_admin: 'A different admin must do this.', not_checkable: 'This payout is not waiting for a desk check.',
  not_failed_final: 'Only a payout that failed 3 times can be tried again.', not_capped: 'This payout is not waiting at the daily cap.', not_found: 'Not found. Reload the page.', note_required: 'Write a note (3 to 300 characters).',
  switched_off: 'Waaiio Delivery is switched off.', step_up_required: 'Confirmation expired. Please try again.',
  already_decided: 'This top-up has already been decided.', duplicate_reference: 'That bank reference is already recorded.', invalid: 'Check what you entered.',
};
const say = (code: string | undefined, fallback: string) => WORDS[code ?? ''] ?? (code || fallback);

type Act =
  | { kind: 'payout'; action: PayoutAdminAction; payoutId: string; note: string }
  | { kind: 'top_up_record'; amountMinor: number; bankReference: string; note: string }
  | { kind: 'top_up_decide'; decision: TopUpDecision; topUpId: string; note: string };

function request(a: Act) {
  if (a.kind === 'payout') {
    return { body: { action: a.action, payoutId: a.payoutId, note: a.note }, targetId: a.payoutId,
      params: payoutStepUpParams(a.action, a.payoutId, a.note), description: a.action === 'check' ? 'Send this rider payout' : a.action === 'release_cap' ? 'Send this payout over the daily cap' : 'Try this payout again' };
  }
  if (a.kind === 'top_up_record') {
    return { body: { action: 'top_up_record', amountMinor: a.amountMinor, bankReference: a.bankReference, note: a.note }, targetId: 'float',
      params: topUpRecordStepUpParams(a.amountMinor, a.bankReference, a.note), description: `Record a float top-up of ${naira(a.amountMinor)}` };
  }
  return { body: { action: `top_up_${a.decision}`, topUpId: a.topUpId, note: a.note }, targetId: a.topUpId,
    params: topUpDecideStepUpParams(a.decision, a.topUpId, a.note), description: a.decision === 'approve' ? 'Approve this float top-up' : 'Reject this float top-up' };
}

export default function WaaiioDeliveryPayouts() {
  const role = useAdminSession()?.role;
  const [data, setData] = useState<{ summary: Row; attention: Row[]; recent: Row[]; topUps: Row[] } | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const stepUp = useStepUp();
  const callbackRef = useRef<((stepUpId: string) => Promise<void>) | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await adminApiGet(API);
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || 'Could not load payouts');
      setData(body);
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load payouts');
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const act = async (a: Act): Promise<boolean> => {
    setError(''); setNotice('');
    const r = request(a);
    let done = false;
    const onAuthorized = async (stepUpId: string) => {
      const res = await adminApiFetch(API, { ...r.body, stepUpId });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(say(out.code, out.error || 'The action was not saved.'));
      done = true;
      setNotice('Done.');
      await load();
    };
    try {
      callbackRef.current = onAuthorized;
      await stepUp.execute({ actionType: 'delivery_desk_action', targetId: r.targetId, params: r.params, description: r.description, onAuthorized });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The action was not saved.');
      stepUp.reset();
    }
    return done;
  };

  const shownError = error || (stepUp.state.phase === 'error' ? stepUp.state.error : '');
  const canAct = role === 'admin' || role === 'finance';
  const s = data?.summary ?? {};
  const low = s.float_available_minor !== undefined && Number(s.float_available_minor) < Number(s.float_low_water_minor);

  return (
    <div className="max-w-5xl space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Rider payouts</h1>
        <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
          Each delivery is paid to the rider's bank on its own. Waaiio sends it from the payout account.
        </p>
      </div>
      {shownError && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-900/30 dark:text-red-300">{shownError}</p>}
      {notice && <p role="status" className="rounded-lg bg-green-50 px-3 py-2 text-sm text-green-700 dark:bg-green-900/30 dark:text-green-300">{notice}</p>}
      {!data && !error && <p className={muted}>Loading…</p>}
      {data && (
        <>
          <section className={box} aria-label="Float">
            <h2 className="text-lg font-semibold text-gray-900 dark:text-white">Float</h2>
            {!s.enabled && <p className="mt-1 text-sm text-amber-700 dark:text-amber-300">Waaiio Delivery is switched off: nothing is sent.</p>}
            <dl className="mt-2 grid grid-cols-2 gap-2 text-sm sm:grid-cols-4">
              <div><dt className={muted}>Available to send</dt><dd className={low ? 'font-semibold text-red-700 dark:text-red-300' : 'font-semibold'}>{naira(s.float_available_minor)}</dd></div>
              <div><dt className={muted}>Low-water line</dt><dd>{naira(s.float_low_water_minor)}</dd></div>
              <div><dt className={muted}>Sent today (all riders)</dt><dd>{naira(s.platform_today_minor)}</dd></div>
              <div><dt className={muted}>Daily cap</dt><dd>{naira(s.platform_daily_cap_minor)}</dd></div>
            </dl>
            {low && <p role="alert" className="mt-2 text-sm text-red-700 dark:text-red-300">The float is below the low-water line. Top it up.</p>}
            {Number(s.adjusted_after_paid) > 0 && (
              <p className="mt-2 text-sm text-amber-700 dark:text-amber-300">{s.adjusted_after_paid} payout(s) were corrected down after they were paid. Nothing is taken back automatically.</p>
            )}
          </section>

          <section className={box} aria-label="Needs a person">
            <h2 className="text-lg font-semibold text-gray-900 dark:text-white">Needs a person</h2>
            {data.attention.length === 0 ? <p className={`mt-2 ${muted}`}>Nothing waiting.</p> : data.attention.map(p => (
              <Payout key={p.id} payout={p} canAct={canAct} act={act} />
            ))}
          </section>

          <section className={box} aria-label="Top-ups">
            <h2 className="text-lg font-semibold text-gray-900 dark:text-white">Float top-ups</h2>
            {canAct && <RecordTopUp act={act} />}
            {data.topUps.length === 0 ? <p className={`mt-2 ${muted}`}>No top-ups yet.</p> : (
              <ul className="mt-2 space-y-2 text-sm">
                {data.topUps.map(t => <TopUp key={t.id} topUp={t} canAct={canAct} act={act} />)}
              </ul>
            )}
          </section>

          <section className={box} aria-label="Recent payouts">
            <h2 className="text-lg font-semibold text-gray-900 dark:text-white">Recent payouts</h2>
            {data.recent.length === 0 ? <p className={`mt-2 ${muted}`}>No payouts yet.</p> : (
              <ul className="mt-2 space-y-1 text-sm">
                {data.recent.map(p => (
                  <li key={p.id} className="flex flex-wrap gap-x-3 border-t border-gray-100 pt-1 dark:border-gray-800">
                    <span>{p.rider_name ?? 'Rider'}</span><span>{naira(p.amount_minor)}</span>
                    <span>{STATUS_LABELS[p.status] ?? p.status}</span><span className={muted}>{when(p.updated_at)}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}
      <StepUpDialog
        open={stepUp.state.phase === 'awaiting-code' || stepUp.state.phase === 'verifying'}
        description={stepUp.state.description} method={stepUp.state.method}
        error={stepUp.state.error}
        loading={stepUp.state.phase === 'verifying'}
        onSubmit={code => { if (callbackRef.current) void stepUp.submitCode(code, callbackRef.current); }}
        onCancel={() => { stepUp.reset(); callbackRef.current = null; }}
      />
    </div>
  );
}

function Payout({ payout, canAct, act }: { payout: Row; canAct: boolean; act: (a: Act) => Promise<boolean> }) {
  const [note, setNote] = useState('');
  const action: PayoutAdminAction | null = payout.status === 'failed_final' ? 'reopen'
    : payout.status === 'waiting_cap' ? 'release_cap'
    : payout.status === 'waiting_check' && CHECKABLE.has(payout.wait_reason) ? 'check' : null;
  const last = (payout.attempts ?? []).at(-1);
  return (
    <div className="mt-3 border-t border-gray-100 pt-3 text-sm dark:border-gray-800" role="region" aria-label={`Payout ${payout.id}`}>
      <div className="flex flex-wrap gap-x-4">
        <strong>{STATUS_LABELS[payout.status] ?? payout.status}</strong>
        <span>{payout.rider_name ?? 'Rider'} · {naira(payout.amount_minor)}</span>
        {payout.wait_reason && <span>{REASON_LABELS[payout.wait_reason] ?? payout.wait_reason}</span>}
        <span className={muted}>Earned {when(payout.earned_at)} · tries {payout.failed_attempts ?? 0}</span>
        {last && <span className={muted}>Last try {last.reference}: {last.status}{last.failure_reason ? ` (${last.failure_reason})` : ''}</span>}
      </div>
      {canAct && action && (
        <div className="mt-2 flex flex-wrap items-end gap-2">
          <input aria-label="Note" className={input} style={{ maxWidth: 320 }} placeholder="Note (what you checked)" value={note} onChange={e => setNote(e.target.value)} />
          <button type="button" className={button} disabled={note.trim().length < 3}
            onClick={() => void act({ kind: 'payout', action, payoutId: payout.id, note }).then(ok => { if (ok) setNote(''); })}>
            {action === 'check' ? 'Checked, send it' : action === 'release_cap' ? 'Release over the cap' : 'Try again'}
          </button>
        </div>
      )}
    </div>
  );
}

function RecordTopUp({ act }: { act: (a: Act) => Promise<boolean> }) {
  const [amount, setAmount] = useState('');
  const [ref, setRef] = useState('');
  const [note, setNote] = useState('');
  const minor = Math.round(Number(amount) * 100);
  const valid = Number.isSafeInteger(minor) && minor > 0 && ref.trim().length >= 4 && note.trim().length >= 3;
  return (
    <div className="mt-2 flex flex-wrap items-end gap-2">
      <input aria-label="Amount in naira" className={input} style={{ maxWidth: 160 }} inputMode="decimal" placeholder="Amount (₦)" value={amount} onChange={e => setAmount(e.target.value)} />
      <input aria-label="Bank reference" className={input} style={{ maxWidth: 200 }} placeholder="Bank reference" value={ref} onChange={e => setRef(e.target.value)} />
      <input aria-label="Top-up note" className={input} style={{ maxWidth: 260 }} placeholder="Note" value={note} onChange={e => setNote(e.target.value)} />
      <button type="button" className={button} disabled={!valid}
        onClick={() => void act({ kind: 'top_up_record', amountMinor: minor, bankReference: ref, note }).then(ok => { if (ok) { setAmount(''); setRef(''); setNote(''); } })}>
        Record top-up
      </button>
    </div>
  );
}

function TopUp({ topUp, canAct, act }: { topUp: Row; canAct: boolean; act: (a: Act) => Promise<boolean> }) {
  const [note, setNote] = useState('');
  const waiting = topUp.status === 'awaiting_approval';
  return (
    <li className="border-t border-gray-100 pt-2 dark:border-gray-800" aria-label={`Top-up ${topUp.id}`}>
      <span className="flex flex-wrap gap-x-3">
        <strong>{naira(topUp.amount_minor)}</strong><span>{topUp.bank_reference}</span>
        <span>{waiting ? 'Waiting for a second admin' : topUp.status}</span><span className={muted}>{when(topUp.recorded_at)}</span>
      </span>
      {canAct && waiting && (
        <span className="mt-1 flex flex-wrap gap-2">
          <input aria-label="Decision note" className={input} style={{ maxWidth: 260 }} placeholder="Note (what you checked)" value={note} onChange={e => setNote(e.target.value)} />
          <button type="button" className={button} disabled={note.trim().length < 3}
            onClick={() => void act({ kind: 'top_up_decide', decision: 'approve', topUpId: topUp.id, note })}>Approve</button>
          <button type="button" className={secondary} disabled={note.trim().length < 3}
            onClick={() => void act({ kind: 'top_up_decide', decision: 'reject', topUpId: topUp.id, note })}>Reject</button>
        </span>
      )}
    </li>
  );
}
