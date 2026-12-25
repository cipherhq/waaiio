/**
 * Waaiio Delivery dispatch desk (requirements r3.1 PR-5a, WD-F25–F45; M617). Switched off until the Owner turns the
 * platform switch on at G-PILOT. The desk hands pool jobs out by hand: no pool offers or On duty until PR-7.
 *
 *  - Tasks: what the rules hand to a person (late release, shop requests, code locks, goods refunds, claims…).
 *  - Jobs: every live pool job and those closed in the last 3 days, with the actions their stage allows. Actions that
 *    decide an outcome, move money or close a person's task need a note and a step-up bound to { action, job_id, note }
 *    and what they act on (DESK_STEP_UP_ACTIONS). Offer and re-offer need a note. Showing phones or a courier's pickup
 *    code is audited; the delivery code is never shown.
 *  - Holds (admin, finance) and open claims, each with its own control.
 *
 * Every change is checked again on the server and inside the database (private.wdj_desk); this page only shapes it.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { adminApiFetch, adminApiGet } from '@/lib/adminApi';
import { useStepUp } from '@/hooks/useStepUp';
import { StepUpDialog } from '@/components/StepUpDialog';
import { useAdminSession } from '@/components/AdminLayout';
import { deskNeedsNote, deskNeedsStepUp, deskStepUpParams, type DeskAction } from '../../../lib/waaiio-delivery/desk-step-up';
import WaaiioDeliveryControls from '@/components/WaaiioDeliveryControls';

type Row = Record<string, any>;
const API = '/api/admin/waaiio-delivery/desk';
const naira = (minor: number | null | undefined) => (minor === null || minor === undefined ? '—' : `₦${(Number(minor) / 100).toLocaleString('en-NG')}`);
const when = (t: string | null | undefined) => (t ? new Date(t).toLocaleString() : '—');

const box = 'rounded-2xl border border-gray-200 bg-white p-4 dark:bg-gray-900 dark:border-gray-700';
const input = 'w-full rounded-lg border border-gray-300 px-3 py-2 text-sm dark:bg-gray-800 dark:border-gray-600 dark:text-white';
const button = 'rounded-lg bg-purple-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-purple-700 disabled:opacity-50';
const secondary = 'rounded-lg border border-gray-300 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800';
const muted = 'text-xs text-gray-500 dark:text-gray-400';

export const TASK_LABELS: Record<string, string> = {
  goods_refund: 'Refund the goods (shop refund)', release_late: 'Shop has not released the order', rider_no_show: 'Rider did not come',
  shop_request: 'Shop asked the desk', pickup_locked: 'Pickup code locked', code_locked: 'Delivery code locked',
  goods_back_overdue: 'Goods not back at the shop', goods_back_decide: 'Decide on returned goods', claim: 'Lost or damaged claim',
  refund_blocked: 'Fee refund could not start', customer_unreachable: 'Customer could not be asked', proof_gone: 'Proof missing',
  cancelled_after_pickup: 'Cancelled after pickup', shop_compensation: 'Shop compensation (waits for the Owner)',
  rider_not_told: 'Rider did not get the pickup message (call them)',
};

/** Plain words for the server's refusal codes. An unknown code shows as it is. */
const WORDS: Record<string, string> = {
  wrong_stage: 'This job is not at a stage where that can be done.', note_required: 'Write a note (3 to 300 characters).',
  rider_busy: 'That rider already has as many jobs as they can carry.', rider_not_approved: 'That rider is not an approved pool rider.',
  same_admin: 'Another admin must clear this hold.', not_waiting: 'The job is not waiting for that.', invalid: 'Check what you entered.',
  damage_window_passed: 'Damage must be reported within 2 hours of delivery.', not_pool_job: 'Not a Waaiio Delivery job.',
  step_up_required: 'Confirmation expired. Please try again.',
  platform_off: 'Waaiio Delivery is switched off: no new rider work can start.',
  order_cancelled: 'The order was cancelled.', order_status: 'The order is not at a stage where it can be picked up.',
  invalid_code: 'Type the 4-digit code.', code_wrong: 'That code is not right.', code_locked: 'Too many wrong codes: the code is locked.',
  job_live: 'A claim is for a job that has ended (delivered or closed).', shop_enters_code: 'The shop enters the rider\'s pickup code.',
  reason_required: 'Write a note (3 to 300 characters).', not_held: 'This hold is already cleared.',
};
const say = (code: string | undefined, fallback: string) => WORDS[code ?? ''] ?? (code || fallback);

/**
 * The actions offered for a job (the database decides; this only hides what can't apply). A courier's pickup is
 * confirmed here (the shop tells the desk by phone); a pool rider's is the shop's pickup code on /handover.
 */
export function actionsFor(status: string, w: Row = {}): DeskAction[] {
  switch (status) {
    case 'scheduled': return ['cancel', 'reveal'];
    case 'searching': case 'offered': return ['offer', 'confirm_by_phone', 'courier_booked', 'no_rider', 'extend_wait', 'cancel', 'reveal'];
    case 'no_rider': return ['offer', 'confirm_by_phone', 'courier_booked', 'customer_choice', 'cancel', 'reveal'];
    case 'accepted': return ['reoffer', 'cancel', 'reveal'];
    case 'courier_booked': return ['picked_up', 'cancel', 'reveal'];
    case 'picked_up': case 'awaiting_code': return ['delivered_code', 'delivered_phone', 'cancel', 'reveal'];
    case 'delivered': return ['claim_open'];
    case 'cancelled': return [...(w.goods_back_due_from && !w.goods_back_at ? ['goods_back' as const] : []), 'claim_open'];
    default: return [];
  }
}

const LABELS: Record<DeskAction, string> = {
  offer: 'Offer to a rider', confirm_by_phone: 'Rider confirmed by phone', courier_booked: 'Courier booked', picked_up: 'Picked up',
  delivered_code: 'Enter delivery code', delivered_phone: 'Delivered (confirmed by phone)', no_rider: 'No rider', customer_choice: "Customer's choice",
  cancel: 'Cancel', goods_back: 'Goods back at the shop', reoffer: 'Take back and re-offer', extend_wait: 'Give the customer more time',
  claim_open: 'Open a claim', claim_decide: 'Decide a claim', clear_hold: 'Clear a hold', task_done: 'Mark task done', reveal: 'Show phones or codes',
};

type Send = (jobId: string, action: DeskAction, args: Row, note: string) => Promise<Row | null>;

export default function WaaiioDeliveryDesk() {
  const role = useAdminSession()?.role;
  const [data, setData] = useState<{ tasks: Row[]; jobs: Row[]; holds?: Row[]; claims?: Row[] } | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const stepUp = useStepUp();
  const callbackRef = useRef<((stepUpId: string) => Promise<void>) | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await adminApiGet(API);
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || 'Could not load the desk');
      setData(body);
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load the desk');
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const send: Send = async (jobId, action, args, note) => {
    setError(''); setNotice('');
    let result: Row | null = null;
    const run = async (stepUpId?: string) => {
      const res = await adminApiFetch(API, { action, jobId, args, note, ...(stepUpId ? { stepUpId } : {}) });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(say(out.code, out.error || 'The action was not saved.'));
      result = out.result;
      setNotice(`${LABELS[action]}: done.`);
      await load();
    };
    try {
      if (!deskNeedsStepUp(action)) { await run(); return result; }
      const onAuthorized = async (stepUpId: string) => { await run(stepUpId); };
      callbackRef.current = onAuthorized;
      await stepUp.execute({ actionType: 'delivery_desk_action', targetId: jobId, params: deskStepUpParams(action, jobId, note, args),
        description: `${LABELS[action]} for this delivery`, onAuthorized });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The action was not saved.');
      stepUp.reset();
    }
    return result;
  };

  const shownError = error || (stepUp.state.phase === 'error' ? stepUp.state.error : '');
  const canAct = role === 'admin' || role === 'operations';
  const canClear = role === 'admin' || role === 'finance';

  return (
    <div className="max-w-5xl space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Delivery desk</h1>
        <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
          Waaiio Delivery jobs and what needs a person. Riders are given jobs by hand from here.
        </p>
      </div>
      <WaaiioDeliveryControls />
      {shownError && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-900/30 dark:text-red-300">{shownError}</p>}
      {notice && <p role="status" className="rounded-lg bg-green-50 px-3 py-2 text-sm text-green-700 dark:bg-green-900/30 dark:text-green-300">{notice}</p>}
      {!data && !error && <p className={muted}>Loading…</p>}
      {data && (
        <>
          <section className={box} aria-label="Desk tasks">
            <h2 className="text-lg font-semibold text-gray-900 dark:text-white">Tasks</h2>
            {data.tasks.length === 0 ? <p className={`mt-2 ${muted}`}>Nothing waiting.</p> : (
              <ul className="mt-2 space-y-2 text-sm">
                {data.tasks.map(t => (
                  <li key={t.id} className="flex items-center justify-between border-t border-gray-100 pt-2 dark:border-gray-800">
                    <span>{TASK_LABELS[t.kind] ?? t.kind} · {when(t.created_at)}</span>
                    {canAct && <TaskDone task={t} send={send} />}
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section className={box} aria-label="Live jobs">
            <h2 className="text-lg font-semibold text-gray-900 dark:text-white">Jobs</h2>
            {data.jobs.length === 0 ? <p className={`mt-2 ${muted}`}>No live jobs.</p> : data.jobs.map(j => (
              <Job key={j.id} job={j} send={send} canAct={canAct} />
            ))}
          </section>
          <section className={box} aria-label="Open claims">
            <h2 className="text-lg font-semibold text-gray-900 dark:text-white">Claims</h2>
            {(data.claims ?? []).length === 0 ? <p className={`mt-2 ${muted}`}>No open claims.</p> : (
              <ul className="mt-2 space-y-2 text-sm">
                {(data.claims ?? []).map(c => <Claim key={c.id} claim={c} send={send} canAct={canAct} />)}
              </ul>
            )}
          </section>
          <section className={box} aria-label="Holds">
            <h2 className="text-lg font-semibold text-gray-900 dark:text-white">Held pay and courier costs</h2>
            <p className={muted}>Another admin (not one who assigned, confirmed or delivered) clears a hold.</p>
            {(data.holds ?? []).length === 0 ? <p className={`mt-2 ${muted}`}>Nothing held.</p> : (
              <ul className="mt-2 space-y-2 text-sm">
                {(data.holds ?? []).map(h => <Hold key={h.id} hold={h} send={send} canClear={canClear} />)}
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

function TaskDone({ task, send }: { task: Row; send: Send }) {
  const [note, setNote] = useState('');
  return (
    <span className="flex gap-2">
      <input aria-label="Task note" className={input} placeholder="What was done" value={note} onChange={e => setNote(e.target.value)} />
      <button type="button" className={secondary} disabled={note.trim().length < 3}
        onClick={() => void send(task.job_id, 'task_done', { task_id: task.id }, note)}>Done</button>
    </span>
  );
}

const CLAIM_KINDS: Record<string, string> = { damaged: 'Damaged', lost: 'Lost', not_delivered: 'Not delivered', wrong_item: 'Wrong item', other: 'Other' };

function Claim({ claim, send, canAct }: { claim: Row; send: Send; canAct: boolean }) {
  const [decision, setDecision] = useState('');
  const [note, setNote] = useState('');
  return (
    <li className="flex flex-wrap items-center gap-2 border-t border-gray-100 pt-2 dark:border-gray-800" aria-label={`Claim ${claim.id}`}>
      <span>{CLAIM_KINDS[claim.kind] ?? claim.kind} · from the {claim.reported_by} · goods {naira(claim.goods_value_minor)} · {when(claim.created_at)}</span>
      {canAct && (
        <>
          <select aria-label="Decision" className={input} style={{ maxWidth: 160 }} value={decision} onChange={e => setDecision(e.target.value)}>
            <option value="">Decide</option><option value="accepted">Accept</option><option value="rejected">Reject</option>
          </select>
          <input aria-label="Decision note" className={input} style={{ maxWidth: 260 }} placeholder="Note (why)" value={note} onChange={e => setNote(e.target.value)} />
          <button type="button" className={secondary} disabled={!decision || note.trim().length < 3}
            onClick={() => void send(claim.job_id, 'claim_decide', { claim_id: claim.id, decision }, note)}>Save decision</button>
        </>
      )}
    </li>
  );
}

function Hold({ hold, send, canClear }: { hold: Row; send: Send; canClear: boolean }) {
  const [note, setNote] = useState('');
  return (
    <li className="flex flex-wrap items-center gap-2 border-t border-gray-100 pt-2 dark:border-gray-800" aria-label={`Hold ${hold.id}`}>
      <span>{hold.kind === 'courier_cost' ? 'Courier cost' : 'Rider pay'} · {String(hold.reason).replace(/_/g, ' ')} · {when(hold.created_at)}</span>
      {canClear && (
        <>
          <input aria-label="Clear note" className={input} style={{ maxWidth: 260 }} placeholder="Note (checked what)" value={note} onChange={e => setNote(e.target.value)} />
          <button type="button" className={secondary} disabled={note.trim().length < 3}
            onClick={() => void send(hold.job_id, 'clear_hold', { hold_id: hold.id }, note)}>
            {hold.reason === 'claim_not_delivered' ? 'Release pay' : 'Clear hold'}</button>
          {/* An accepted "not delivered" claim: the desk decides who was at fault (Owner decided 2026-12-14). */}
          {hold.reason === 'claim_not_delivered' && (
            <button type="button" className={secondary} disabled={note.trim().length < 3}
              onClick={() => void send(hold.job_id, 'clear_hold', { hold_id: hold.id, decision: 'cancel_pay' }, note)}>Cancel pay</button>
          )}
        </>
      )}
    </li>
  );
}

function Job({ job, send, canAct }: { job: Row; send: Send; canAct: boolean }) {
  const [action, setAction] = useState<DeskAction | ''>('');
  const [note, setNote] = useState('');
  const [field, setField] = useState<Row>({});
  const [codes, setCodes] = useState<Row | null>(null);
  const w = job.waaiio ?? {};
  const set = (k: string, v: unknown) => setField(f => ({ ...f, [k]: v }));
  const actions = actionsFor(job.status, w);

  async function go() {
    if (!action) return;
    const args: Row = { ...field };
    if (action === 'courier_booked' && args.cost_naira) { args.cost_minor = Math.round(Number(args.cost_naira) * 100); delete args.cost_naira; }
    if (action === 'claim_open') {
      if (args.goods_naira) args.goods_value_minor = Math.round(Number(args.goods_naira) * 100);
      delete args.goods_naira;
    }
    if (action === 'extend_wait') args.minutes = Number(args.minutes ?? 0);
    const r = await send(job.id, action, args, note);
    if (action === 'reveal' && r) setCodes(r);
    if (r) { setAction(''); setNote(''); setField({}); }
  }

  return (
    <div className="mt-3 border-t border-gray-100 pt-3 text-sm dark:border-gray-800" role="region" aria-label={`Job ${job.id}`}>
      <div className="flex flex-wrap gap-x-4">
        <strong>{job.status.replace('_', ' ')}</strong>
        <span>Rider: {job.rider_name ?? '—'}</span>
        <span>Fee {naira(w.fee_minor)} · rider pay {naira(w.rider_pay_minor)}</span>
        <span className={muted}>Ready {when(job.ready_at)} · updated {when(job.updated_at)}</span>
        {w.no_rider_reason && <span className={muted}>No rider: {w.no_rider_reason.replace(/_/g, ' ')}</span>}
        {w.outcome && <span className={muted}>Outcome: {String(w.outcome).replace(/_/g, ' ')}</span>}
      </div>
      {codes && (
        <p className="mt-1">
          {codes.customer_phone !== undefined && codes.customer_phone !== null && <>Customer +{codes.customer_phone} · </>}
          {codes.rider_phone && <>Rider +{codes.rider_phone} · </>}
          {codes.pickup_phone && <>Shop {codes.pickup_phone} · </>}
          Courier pickup code <strong>{codes.pickup_code ?? '—'}</strong>
        </p>
      )}
      {canAct && actions.length > 0 && (
        <div className="mt-2 flex flex-wrap items-end gap-2">
          <select aria-label="Action" className={input} style={{ maxWidth: 260 }} value={action} onChange={e => { setAction(e.target.value as DeskAction); setField({}); }}>
            <option value="">Choose an action</option>
            {actions.map(a => <option key={a} value={a}>{LABELS[a]}</option>)}
          </select>
          {(action === 'offer' || action === 'confirm_by_phone') && (
            <input aria-label="Rider id" className={input} style={{ maxWidth: 320 }} placeholder="Pool rider id" value={field.rider_id ?? ''} onChange={e => set('rider_id', e.target.value)} />
          )}
          {action === 'reveal' && (
            <select aria-label="Show" className={input} style={{ maxWidth: 200 }} value={field.what ?? ''} onChange={e => set('what', e.target.value)}>
              <option value="">Show what</option><option value="phones">Phone numbers</option><option value="codes">Courier pickup code</option>
            </select>
          )}
          {action === 'delivered_code' && (
            <input aria-label="Delivery code" className={input} style={{ maxWidth: 120 }} inputMode="numeric" maxLength={4} value={field.code ?? ''} onChange={e => set('code', e.target.value)} />
          )}
          {action === 'extend_wait' && (
            <input aria-label="Minutes" className={input} style={{ maxWidth: 120 }} inputMode="numeric" placeholder="5 to 60" value={field.minutes ?? ''} onChange={e => set('minutes', e.target.value)} />
          )}
          {action === 'customer_choice' && (
            <select aria-label="Choice" className={input} style={{ maxWidth: 200 }} value={field.choice ?? ''} onChange={e => set('choice', e.target.value)}>
              <option value="">Choose</option><option value="pickup">Pick up myself</option><option value="fee_back">Get my fee back</option>
            </select>
          )}
          {action === 'cancel' && (
            <select aria-label="Cancel reason" className={input} style={{ maxWidth: 260 }} value={field.kind ?? ''} onChange={e => set('kind', e.target.value)}>
              <option value="">Why</option>
              <option value="customer_before_accept">Customer, before a rider accepted</option>
              <option value="customer_after_accept">Customer, after a rider accepted</option>
              <option value="customer_after_pickup">Customer, after pickup</option>
              <option value="door_refused">Refused at the door</option>
              <option value="rider_never_came">Rider never came</option>
              <option value="lost_goods">Goods lost</option>
            </select>
          )}
          {action === 'claim_open' && (
            <>
              <select aria-label="Claim kind" className={input} style={{ maxWidth: 180 }} value={field.kind ?? ''} onChange={e => set('kind', e.target.value)}>
                <option value="">What happened</option>
                {Object.entries(CLAIM_KINDS).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
              </select>
              <select aria-label="Reported by" className={input} style={{ maxWidth: 180 }} value={field.reported_by ?? ''} onChange={e => set('reported_by', e.target.value)}>
                <option value="">Reported by</option><option value="customer">Customer</option><option value="shop">Shop</option>
                <option value="rider">Rider</option><option value="desk">Desk</option>
              </select>
              <input aria-label="Goods value" className={input} style={{ maxWidth: 160 }} inputMode="decimal" placeholder="Goods value ₦ (optional)"
                value={field.goods_naira ?? ''} onChange={e => set('goods_naira', e.target.value)} />
            </>
          )}
          {action === 'courier_booked' && (
            <>
              {(['company', 'booking_ref', 'courier_phone', 'cost_naira', 'receipt_path', 'paid_by'] as const).map(k => (
                <input key={k} aria-label={k.replace('_', ' ')} className={input} style={{ maxWidth: 180 }} placeholder={k.replace('_', ' ')}
                  value={field[k] ?? ''} onChange={e => set(k, e.target.value)} />
              ))}
            </>
          )}
          {action && deskNeedsNote(action) && (
            <input aria-label="Note" className={input} style={{ maxWidth: 320 }}
              placeholder={action === 'claim_open' ? 'What happened (10 to 1000 characters)' : 'Note (why)'} value={note} onChange={e => setNote(e.target.value)} />
          )}
          <button type="button" className={button} disabled={!action} onClick={() => void go()}>Do it</button>
        </div>
      )}
    </div>
  );
}
