/**
 * Waaiio Delivery: rider payments made by hand (M631; Owner 2026-12-15). Staff pay the rider by bank transfer outside
 * Waaiio, then record it here; a different staff member confirms it. Only confirmed payments count as paid. Waaiio
 * sends no money from this section.
 *
 *  - Pick a rider: each earning shows what it owes, what is already paid (automatic payout or confirmed transfer),
 *    what is waiting for confirmation and what is still unpaid.
 *  - Tick whole earnings, then record the amount, bank reference, date paid and an optional note. The ticked earnings
 *    are always paid in full: less is refused; more needs a reason, which the confirmer sees with the difference
 *    (Owner Q1 = B; checked again in the database).
 *  - Waiting for confirmation: Confirm (not by the person who recorded it), or Cancel with a reason (either person).
 *  - A confirmed payment is never edited: a mistake is fixed by recording a reversal, which a different person confirms.
 *
 * Admin and finance only. Every action needs a step-up bound to exactly what the route sends
 * (lib/waaiio-delivery/payouts/manual-step-up.ts), and is checked again inside private.wdmp_*.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { adminApiFetch, adminApiGet } from '@/lib/adminApi';
import { useStepUp } from '@/hooks/useStepUp';
import { StepUpDialog } from '@/components/StepUpDialog';
import {
  manualPayDecideStepUpParams, manualPayRecordStepUpParams, manualPayReverseStepUpParams, type ManualPayDecision,
} from '../../../lib/waaiio-delivery/payouts/manual-step-up';

type Row = Record<string, any>;
const API = '/api/admin/waaiio-delivery/manual-payments';
const naira = (minor: number | null | undefined) => (minor === null || minor === undefined ? '—' : `₦${(Number(minor) / 100).toLocaleString('en-NG')}`);
const day = (d: string | null | undefined) => (d ? new Date(`${String(d).slice(0, 10)}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '—');
/** Today in Lagos as YYYY-MM-DD (the database refuses a date after this). */
export const lagosToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos' }).format(new Date());
/** "3,500" or "3500.50" naira → kobo; null when not a positive amount with at most 2 decimals. */
export function nairaToMinor(text: string): number | null {
  const t = text.replace(/[,\s₦]/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return null;
  const minor = Math.round(Number(t) * 100);
  return minor > 0 && Number.isSafeInteger(minor) ? minor : null;
}

const box = 'rounded-2xl border border-gray-200 bg-white p-4 dark:bg-gray-900 dark:border-gray-700';
const input = 'w-full rounded-lg border border-gray-300 px-3 py-2 text-sm dark:bg-gray-800 dark:border-gray-600 dark:text-white';
const button = 'rounded-lg bg-purple-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-purple-700 disabled:opacity-50';
const secondary = 'rounded-lg border border-gray-300 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800';
const muted = 'text-xs text-gray-500 dark:text-gray-400';

export const MANUAL_STATUS_LABELS: Record<string, string> = {
  awaiting_confirmation: 'Waiting for confirmation', confirmed: 'Confirmed', cancelled: 'Cancelled',
};
export const BLOCKED_LABELS: Record<string, string> = {
  currency: 'Not naira: cannot be recorded here',
  auto_payout_open: 'An automatic payout is sending or its result is unknown: wait for it',
  on_hold: 'On hold by the desk: clear the hold first',
};
export const MANUAL_WORDS: Record<string, string> = {
  over_reason_required: 'The amount is more than the ticked earnings owe. Write why (3 to 300 characters), or record exactly what they owe.',
  under_unpaid: 'The amount is less than the ticked earnings still owe. Tick fewer earnings, or record the full amount.',
  nothing_unpaid: 'Nothing is unpaid on the ticked earnings.',
  auto_payout_open: 'An automatic payout for one of these earnings is sending or its result is unknown. Wait for it.',
  on_hold: 'One of these earnings is on hold by the desk. Clear the hold first.',
  currency: 'One of these earnings is not in naira.',
  not_this_rider: 'One of the ticked earnings belongs to another rider. Reload the page.',
  duplicate_reference: 'That bank reference is already recorded.',
  same_admin: 'You recorded this. A different staff member must confirm it.',
  changed_since_recorded: 'These earnings changed after this was recorded (a correction or another payment). Cancel it and record it again.',
  already_decided: 'This has already been confirmed or cancelled. Reload the page.',
  not_reversible: 'Only a confirmed payment can be reversed.',
  already_reversed: 'This payment already has a reversal recorded or confirmed.',
  note_required: 'Write a reason (3 to 300 characters).',
  not_found: 'Not found. Reload the page.',
  switched_off: 'Waaiio Delivery is switched off.',
  step_up_required: 'Confirmation expired. Please try again.',
  invalid: 'Check what you entered.',
};
/** The typo guard the confirmer sees (Owner Q1 = B). */
export const overWords = (overMinor: number, reason: string | null | undefined) =>
  `It is ${naira(overMinor)} more than earned. Reason: ${reason ?? ''}`;
const say = (code: string | undefined, fallback: string) => MANUAL_WORDS[code ?? ''] ?? (code || fallback);

type Act =
  | { kind: 'record'; riderId: string; earningIds: string[]; amountMinor: number; bankReference: string; paidOn: string; note: string; overReason: string }
  | { kind: 'decide'; decision: ManualPayDecision; paymentId: string; note: string; amountMinor: number; overMinor: number; overReason: string | null }
  | { kind: 'reverse'; paymentId: string; note: string };

function request(a: Act) {
  if (a.kind === 'record') {
    return {
      body: { action: 'record', riderId: a.riderId, earningIds: a.earningIds, amountMinor: a.amountMinor, bankReference: a.bankReference, paidOn: a.paidOn, note: a.note, overReason: a.overReason },
      targetId: a.riderId, params: manualPayRecordStepUpParams(a), description: `Record a bank transfer of ${naira(a.amountMinor)} to this rider`,
    };
  }
  if (a.kind === 'decide') {
    return {
      body: { action: a.decision, paymentId: a.paymentId, note: a.note }, targetId: a.paymentId,
      params: manualPayDecideStepUpParams(a.decision, a.paymentId, a.note, a.overMinor),
      description: a.decision === 'confirm'
        ? `Confirm this rider payment of ${naira(a.amountMinor)}.${a.overMinor > 0 ? ` ${overWords(a.overMinor, a.overReason)}` : ''}`
        : 'Cancel this rider payment',
    };
  }
  return {
    body: { action: 'reverse', paymentId: a.paymentId, note: a.note }, targetId: a.paymentId,
    params: manualPayReverseStepUpParams(a.paymentId, a.note), description: 'Record a reversal of this rider payment',
  };
}

export default function WaaiioDeliveryManualPayments({ members }: { members: Row[] }) {
  const [riderId, setRiderId] = useState('');
  const [rider, setRider] = useState<{ earnings: Row[]; payments: Row[]; you: string } | null>(null);
  const [waiting, setWaiting] = useState<{ payments: Row[]; you: string } | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const stepUp = useStepUp();
  const callbackRef = useRef<((stepUpId: string) => Promise<void>) | null>(null);

  const load = useCallback(async () => {
    try {
      const [all, one] = await Promise.all([
        adminApiGet(API),
        riderId ? adminApiGet(`${API}?riderId=${encodeURIComponent(riderId)}`) : Promise.resolve(null),
      ]);
      const allBody = await all.json();
      if (!all.ok) throw new Error(allBody.error || 'Rider payments could not be loaded.');
      setWaiting(allBody);
      if (one) {
        const oneBody = await one.json();
        if (!one.ok) throw new Error(oneBody.error || 'Rider payments could not be loaded.');
        setRider(oneBody);
      } else {
        setRider(null);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Rider payments could not be loaded.');
    }
  }, [riderId]);
  useEffect(() => { void load(); }, [load]);

  const act = async (a: Act): Promise<boolean> => {
    setError(''); setNotice('');
    const r = request(a);
    let done = false;
    const onAuthorized = async (stepUpId: string) => {
      const res = await adminApiFetch(API, { ...r.body, stepUpId });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) {
        const unpaid = out.detail?.unpaid_minor;
        const words = say(out.code, out.error || 'The payment was not saved.');
        throw new Error(unpaid !== undefined && unpaid !== null ? `${words} Still unpaid on the ticked earnings: ${naira(unpaid)}.` : words);
      }
      done = true;
      setNotice(a.kind === 'record' ? 'Recorded. A different staff member must now confirm it.'
        : a.kind === 'reverse' ? 'Reversal recorded. A different staff member must now confirm it.'
        : a.decision === 'confirm' ? 'Confirmed. The rider now sees it in MY PAY.' : 'Cancelled.');
      await load();
    };
    try {
      callbackRef.current = onAuthorized;
      await stepUp.execute({ actionType: 'delivery_desk_action', targetId: r.targetId, params: r.params, description: r.description, onAuthorized });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The payment was not saved.');
      stepUp.reset();
    }
    return done;
  };

  const shownError = error || (stepUp.state.phase === 'error' ? stepUp.state.error : '');
  const choices = members.filter(m => m.rider_id);

  return (
    <section className={box} aria-label="Rider payments by bank transfer">
      <h2 className="text-lg font-semibold text-gray-900 dark:text-white">Rider payments (by bank transfer)</h2>
      <p className={`mt-1 ${muted}`}>
        Pay the rider from the bank first, then record it here. A different staff member confirms it. Only confirmed payments count as paid. Waaiio sends no money from here.
      </p>
      {shownError && <p role="alert" className="mt-2 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-900/30 dark:text-red-300">{shownError}</p>}
      {notice && <p role="status" className="mt-2 rounded-lg bg-green-50 px-3 py-2 text-sm text-green-700 dark:bg-green-900/30 dark:text-green-300">{notice}</p>}

      <Waiting rows={waiting?.payments ?? []} you={waiting?.you ?? ''} act={act} />

      <label className="mt-4 block text-sm font-medium text-gray-700 dark:text-gray-300">
        Rider
        <select aria-label="Rider to pay" className={`${input} mt-1`} value={riderId} onChange={e => { setRiderId(e.target.value); setNotice(''); setError(''); }}>
          <option value="">Choose a rider</option>
          {choices.map(m => <option key={m.rider_id} value={m.rider_id}>{m.name ?? 'Rider'} · {m.phone ?? '—'}</option>)}
        </select>
      </label>
      {riderId && rider && (
        <>
          <Unpaid key={riderId} riderId={riderId} earnings={rider.earnings} act={act} />
          <History payments={rider.payments} you={rider.you} act={act} />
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
    </section>
  );
}

function Unpaid({ riderId, earnings, act }: { riderId: string; earnings: Row[]; act: (a: Act) => Promise<boolean> }) {
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [amount, setAmount] = useState('');
  const [reference, setReference] = useState('');
  const [paidOn, setPaidOn] = useState(lagosToday());
  const [note, setNote] = useState('');
  const [overReason, setOverReason] = useState('');
  const open = earnings.filter(e => Number(e.unpaid_minor) > 0 || Number(e.pending_minor) > 0 || e.blocked);
  const tickedTotal = earnings.filter(e => ticked.has(e.earning_id)).reduce((s, e) => s + Number(e.unpaid_minor), 0);
  const amountMinor = nairaToMinor(amount);
  const toggle = (id: string) => setTicked(t => { const n = new Set(t); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const over = amountMinor !== null && ticked.size > 0 ? amountMinor - tickedTotal : 0;
  const reasonOk = over <= 0 || (overReason.trim().length >= 3 && overReason.trim().length <= 300);
  const ready = ticked.size > 0 && amountMinor !== null && amountMinor >= tickedTotal && reasonOk
    && /^[A-Za-z0-9/_.:-]{4,80}$/.test(reference.trim()) && /^\d{4}-\d{2}-\d{2}$/.test(paidOn)
    && (note.trim() === '' || (note.trim().length >= 3 && note.trim().length <= 300));

  const record = async () => {
    if (amountMinor === null) return;
    const ok = await act({ kind: 'record', riderId, earningIds: [...ticked], amountMinor, bankReference: reference.trim(), paidOn, note,
      overReason: over > 0 ? overReason : '' });
    if (ok) { setTicked(new Set()); setAmount(''); setReference(''); setNote(''); setOverReason(''); }
  };

  return (
    <div className="mt-4" role="group" aria-label="Unpaid earnings">
      <h3 className="text-sm font-semibold text-gray-900 dark:text-white">Unpaid earnings</h3>
      {open.length === 0 ? <p className={`mt-1 ${muted}`}>Nothing unpaid for this rider.</p> : (
        <table className="mt-2 w-full text-left text-sm">
          <thead className={muted}>
            <tr><th className="py-1" /><th>Order</th><th>Earned</th><th>Owed</th><th>Already paid</th><th>Waiting for confirmation</th><th>Unpaid</th></tr>
          </thead>
          <tbody>
            {open.map(e => {
              const can = !e.blocked && Number(e.unpaid_minor) > 0;
              return (
                <tr key={e.earning_id} className="border-t border-gray-100 dark:border-gray-800">
                  <td className="py-1 pr-2">
                    {can && <input type="checkbox" aria-label={`Pay earning ${e.earning_id}`} checked={ticked.has(e.earning_id)} onChange={() => toggle(e.earning_id)} />}
                  </td>
                  <td>{e.order_ref ?? (e.kind === 'adjustment' ? 'Correction' : '—')}</td>
                  <td>{day(e.earned_at)}</td>
                  <td>{naira(e.net_minor)}</td>
                  <td>{naira(Number(e.auto_paid_minor) + Number(e.confirmed_minor))}</td>
                  <td>{naira(e.pending_minor)}</td>
                  <td>{e.blocked ? <span className="text-amber-700 dark:text-amber-300">{BLOCKED_LABELS[e.blocked] ?? e.blocked}</span> : naira(e.unpaid_minor)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {open.some(e => !e.blocked && Number(e.unpaid_minor) > 0) && (
        <div className="mt-3 grid gap-2 sm:grid-cols-2">
          <p className="text-sm sm:col-span-2">Ticked earnings still owe: <strong>{naira(tickedTotal)}</strong></p>
          <input aria-label="Amount paid in naira" className={input} inputMode="decimal" placeholder="Amount paid (₦)" value={amount} onChange={e => setAmount(e.target.value)} />
          <input aria-label="Bank reference" className={input} placeholder="Bank reference (from the transfer)" value={reference} onChange={e => setReference(e.target.value)} autoComplete="off" />
          <input aria-label="Date paid" type="date" className={input} max={lagosToday()} value={paidOn} onChange={e => setPaidOn(e.target.value)} />
          <input aria-label="Payment note" className={input} placeholder="Note (optional)" value={note} onChange={e => setNote(e.target.value)} />
          {over > 0 && (
            <>
              <p role="alert" className="text-sm text-amber-700 sm:col-span-2 dark:text-amber-300">{naira(over)} more than the ticked earnings owe. Write why.</p>
              <input aria-label="Why more than owed (needed)" className={`${input} sm:col-span-2`} placeholder="Why more than owed (needed)" value={overReason} onChange={e => setOverReason(e.target.value)} />
            </>
          )}
          <div className="sm:col-span-2">
            <button type="button" className={button} disabled={!ready} onClick={() => void record()}>Record payment</button>
          </div>
        </div>
      )}
    </div>
  );
}

function Waiting({ rows, you, act }: { rows: Row[]; you: string; act: (a: Act) => Promise<boolean> }) {
  return (
    <div className="mt-3" role="group" aria-label="Waiting for confirmation">
      <h3 className="text-sm font-semibold text-gray-900 dark:text-white">Waiting for confirmation</h3>
      {rows.length === 0 ? <p className={`mt-1 ${muted}`}>Nothing waiting.</p> : (
        <ul className="mt-1 space-y-2 text-sm">{rows.map(p => <Pending key={p.id} p={p} you={you} act={act} />)}</ul>
      )}
    </div>
  );
}

const overOf = (p: Row) => ({ amountMinor: Number(p.amount_minor), overMinor: Number(p.over_minor ?? 0), overReason: p.over_reason ?? null });

function Pending({ p, you, act }: { p: Row; you: string; act: (a: Act) => Promise<boolean> }) {
  const [note, setNote] = useState('');
  const mine = p.recorded_by === you;
  return (
    <li className="rounded-lg border border-gray-100 p-2 dark:border-gray-800" aria-label={`Rider payment ${p.id}`}>
      <div>
        <strong>{p.kind === 'reversal' ? `Reversal of ${naira(p.amount_minor)}` : naira(p.amount_minor)}</strong>
        {p.rider_name && <> · {p.rider_name}</>}
        {p.kind === 'payment' && <> · Ref {p.bank_reference} · paid {day(p.paid_on)}</>}
      </div>
      <div className={muted}>Recorded by {p.recorded_by_name ?? 'staff'}{p.note ? ` · ${p.note}` : ''}</div>
      {Number(p.over_minor) > 0 && (
        <p className="mt-1 text-sm font-medium text-amber-700 dark:text-amber-300">{naira(p.over_minor)} more than earned. Reason: {p.over_reason}</p>
      )}
      {mine && <p className="mt-1 text-xs text-amber-700 dark:text-amber-300">You recorded this. A different staff member must confirm it.</p>}
      <div className="mt-1 flex flex-wrap gap-2">
        <input aria-label="Confirm or cancel note" className={`${input} max-w-xs`} placeholder="Note (needed to cancel)" value={note} onChange={e => setNote(e.target.value)} />
        {!mine && <button type="button" className={button} onClick={() => void act({ kind: 'decide', decision: 'confirm', paymentId: p.id, note, ...overOf(p) })}>Confirm</button>}
        <button type="button" className={secondary} disabled={note.trim().length < 3} onClick={() => void act({ kind: 'decide', decision: 'cancel', paymentId: p.id, note, ...overOf(p) })}>Cancel it</button>
      </div>
    </li>
  );
}

function History({ payments, you, act }: { payments: Row[]; you: string; act: (a: Act) => Promise<boolean> }) {
  const liveReversal = new Set(payments.filter(p => p.kind === 'reversal' && p.status !== 'cancelled').map(p => p.reverses_payment_id));
  return (
    <div className="mt-4" role="group" aria-label="Payments for this rider">
      <h3 className="text-sm font-semibold text-gray-900 dark:text-white">Payments for this rider</h3>
      {payments.length === 0 ? <p className={`mt-1 ${muted}`}>No bank transfers recorded yet.</p> : (
        <ul className="mt-1 space-y-2 text-sm">
          {payments.map(p => <Past key={p.id} p={p} you={you} canReverse={p.kind === 'payment' && p.status === 'confirmed' && !liveReversal.has(p.id)} act={act} />)}
        </ul>
      )}
    </div>
  );
}

function Past({ p, canReverse, act }: { p: Row; you: string; canReverse: boolean; act: (a: Act) => Promise<boolean> }) {
  const [note, setNote] = useState('');
  return (
    <li className="border-t border-gray-100 pt-1 dark:border-gray-800" aria-label={`Payment record ${p.id}`}>
      <div className="flex flex-wrap gap-x-3">
        <span>{p.kind === 'reversal' ? `Reversal of ${naira(p.amount_minor)}` : naira(p.amount_minor)}</span>
        {p.kind === 'payment' && <span>Ref {p.bank_reference}</span>}
        {p.kind === 'payment' && <span>paid {day(p.paid_on)}</span>}
        <span>{MANUAL_STATUS_LABELS[p.status] ?? p.status}{p.reversed ? ' (reversed)' : ''}</span>
        {Number(p.over_minor) > 0 && <span className="text-amber-700 dark:text-amber-300">includes {naira(p.over_minor)} more than earned</span>}
      </div>
      <div className={muted}>
        Recorded by {p.recorded_by_name ?? 'staff'}
        {p.decided_by_name && ` · ${p.status === 'cancelled' ? 'cancelled' : 'confirmed'} by ${p.decided_by_name}`}
        {p.decide_note && ` · ${p.decide_note}`}
      </div>
      {canReverse && (
        <div className="mt-1 flex flex-wrap gap-2">
          <input aria-label="Reversal reason" className={`${input} max-w-xs`} placeholder="Why it was wrong (needed)" value={note} onChange={e => setNote(e.target.value)} />
          <button type="button" className={secondary} disabled={note.trim().length < 3} onClick={() => void act({ kind: 'reverse', paymentId: p.id, note })}>Record a reversal</button>
        </div>
      )}
    </li>
  );
}
