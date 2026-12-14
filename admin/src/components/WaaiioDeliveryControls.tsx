/**
 * Waaiio Delivery desk controls (M618, PR-5b): the stop banner and the desk switch, the live alert list, your alert
 * number (one-time code from Waaiio's number), and where the Owner report goes. Every change is checked again on the
 * server and in the database; restart and report settings need a step-up (lib/waaiio-delivery/stops.ts).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { adminApiFetch, adminApiGet } from '@/lib/adminApi';
import { useStepUp } from '@/hooks/useStepUp';
import { StepUpDialog } from '@/components/StepUpDialog';
import { useAdminSession } from '@/components/AdminLayout';
import {
  DESK_STOP_CODES, REPORT_SETTINGS_TARGET, clockToMinute, minuteToClock, reportSettingsStepUpParams, stopClearStepUpParams,
} from '../../../lib/waaiio-delivery/stops';

type Row = Record<string, any>;
const API = '/api/admin/waaiio-delivery/control';
const when = (t: string | null | undefined) => (t ? new Date(t).toLocaleString() : '—');
const box = 'rounded-2xl border border-gray-200 bg-white p-4 dark:bg-gray-900 dark:border-gray-700';
const input = 'w-full rounded-lg border border-gray-300 px-3 py-2 text-sm dark:bg-gray-800 dark:border-gray-600 dark:text-white';
const button = 'rounded-lg bg-purple-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-purple-700 disabled:opacity-50';
const danger = 'rounded-lg bg-red-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-700 disabled:opacity-50';
const muted = 'text-xs text-gray-500 dark:text-gray-400';

export const STOP_LABELS: Record<string, string> = {
  SC1: 'Money check mismatch', SC2: 'Stopped by the desk', SC4: 'Lost or damaged goods claims', SC5: 'Too many fee refunds',
  SC6: 'Too many orders with no rider', SC7: 'Rider safety', SC8: 'Other serious problem',
};
export const ALERT_LABELS: Record<string, string> = {
  new_job: 'New job', released: 'Released', no_rider: 'No rider', rider_lost: 'Rider lost', code_locked: 'Code locked',
  problem_reported: 'Problem reported', pilot_paused: 'Pilot paused',
};
const WORDS: Record<string, string> = {
  invalid: 'Check what you entered.', already_stopped: 'That stop is already on.', not_open: 'That stop is already off.',
  owner_ok_required: "Enter where the Owner's OK is recorded and a reason.", still_mismatched: 'The money check still does not match.',
  too_soon: 'Wait a minute before asking for a new code.', code_wrong: 'That code is wrong.', expired: 'That code has expired. Ask for a new one.',
  locked: 'Too many wrong codes. Ask for a new one.', not_verified: 'Confirm the number with its code first.', not_admin: 'Only an admin can change this.',
  send_failed: 'The code could not be sent to that number.', step_up_required: 'Confirmation expired. Please try again.',
};
const say = (code: string | undefined, fallback: string) => WORDS[code ?? ''] ?? (code || fallback);

export default function WaaiioDeliveryControls() {
  const role = useAdminSession()?.role;
  const [data, setData] = useState<Row | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const stepUp = useStepUp();
  const callbackRef = useRef<((stepUpId: string) => Promise<void>) | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await adminApiGet(API);
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || 'Could not load the desk controls');
      setData(body); setError('');
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not load the desk controls'); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function post(payload: Row, done: string): Promise<boolean> {
    setError(''); setNotice('');
    const res = await adminApiFetch(API, payload);
    const out = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(say(out.code, out.error || 'The change was not saved.'));
    setNotice(done);
    await load();
    return true;
  }
  async function act(payload: Row, done: string) {
    try { await post(payload, done); } catch (e) { setError(e instanceof Error ? e.message : 'The change was not saved.'); }
  }
  async function withStepUp(actionType: 'delivery_stop_clear' | 'delivery_report_settings', targetId: string, params: Row,
    description: string, payload: Row, done: string) {
    setError(''); setNotice('');
    try {
      const onAuthorized = async (stepUpId: string) => { await post({ ...payload, stepUpId }, done); };
      callbackRef.current = onAuthorized;
      await stepUp.execute({ actionType, targetId, params, description, onAuthorized });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The change was not saved.');
      stepUp.reset();
    }
  }

  const shownError = error || (stepUp.state.phase === 'error' ? stepUp.state.error : '');
  const open = (data?.stops ?? []).filter((s: Row) => !s.cleared_at);

  return (
    <div className="space-y-4">
      {shownError && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-900/30 dark:text-red-300">{shownError}</p>}
      {notice && <p role="status" className="rounded-lg bg-green-50 px-3 py-2 text-sm text-green-700 dark:bg-green-900/30 dark:text-green-300">{notice}</p>}
      {data && open.length > 0 && (
        <section role="alert" aria-label="Waaiio Delivery is stopped" className="rounded-2xl border border-red-300 bg-red-50 p-4 text-sm dark:border-red-800 dark:bg-red-900/30">
          <h2 className="font-semibold text-red-800 dark:text-red-200">Waaiio Delivery is stopped: no new orders take it. Live jobs carry on.</h2>
          {open.map((s: Row) => <StopRow key={s.id} stop={s} canClear={role === 'admin'} onClear={(ok, reason) => void withStepUp('delivery_stop_clear', s.id,
            stopClearStepUpParams(s.id, ok, reason), `Restart Waaiio Delivery (${s.code})`,
            { action: 'clear', stopId: s.id, ownerOkRef: ok, reason }, 'Restarted.')} />)}
        </section>
      )}
      {data && (role === 'admin' || role === 'operations') && <StopSwitch onStop={(code, reason) => act({ action: 'stop', code, reason }, 'Stopped.')} />}
      {data && (
        <section className={box} aria-label="Desk alerts">
          <h2 className="text-lg font-semibold text-gray-900 dark:text-white">Alerts</h2>
          {(data.alerts ?? []).length === 0 ? <p className={`mt-2 ${muted}`}>No alerts yet.</p> : (
            <ul className="mt-2 space-y-1 text-sm">
              {data.alerts.map((a: Row) => <li key={a.id}>{ALERT_LABELS[a.event] ?? a.event} · {when(a.created_at)}</li>)}
            </ul>
          )}
        </section>
      )}
      {data && <AlertNumber state={data.myNumber} act={act} />}
      {data && role === 'admin' && <ReportSettings settings={data.report ?? {}} onSave={(email, sendMinute, timezone) => void withStepUp(
        'delivery_report_settings', REPORT_SETTINGS_TARGET, reportSettingsStepUpParams({ email, sendMinute, timezone }),
        'Change where the Waaiio Delivery report goes', { action: 'report_settings', email, sendMinute, timezone }, 'Saved.')} />}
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

function StopRow({ stop, canClear, onClear }: { stop: Row; canClear: boolean; onClear: (ok: string, reason: string) => void }) {
  const [ok, setOk] = useState('');
  const [reason, setReason] = useState('');
  return (
    <div className="mt-2 border-t border-red-200 pt-2 dark:border-red-800">
      <p><strong>{STOP_LABELS[stop.code] ?? stop.code}</strong> · {stop.reason} · since {when(stop.started_at)}</p>
      {canClear && (
        <div className="mt-2 flex flex-wrap gap-2">
          <input aria-label="Owner's OK" className={input} style={{ maxWidth: 260 }} placeholder="Where the Owner's OK is recorded" value={ok} onChange={e => setOk(e.target.value)} />
          <input aria-label="Restart reason" className={input} style={{ maxWidth: 260 }} placeholder="Reason" value={reason} onChange={e => setReason(e.target.value)} />
          <button type="button" className={button} disabled={ok.trim().length < 3 || reason.trim().length < 3} onClick={() => onClear(ok, reason)}>Restart</button>
        </div>
      )}
    </div>
  );
}

function StopSwitch({ onStop }: { onStop: (code: string, reason: string) => Promise<void> }) {
  const [code, setCode] = useState<string>('SC2');
  const [reason, setReason] = useState('');
  return (
    <section className={box} aria-label="Stop Waaiio Delivery">
      <h2 className="text-lg font-semibold text-gray-900 dark:text-white">Stop Waaiio Delivery</h2>
      <p className={muted}>Stops new orders at once. Restarting needs an admin, a confirmation code and the Owner's OK.</p>
      <div className="mt-2 flex flex-wrap gap-2">
        <select aria-label="Stop reason type" className={input} style={{ maxWidth: 220 }} value={code} onChange={e => setCode(e.target.value)}>
          {DESK_STOP_CODES.map(c => <option key={c} value={c}>{STOP_LABELS[c]}</option>)}
        </select>
        <input aria-label="Why" className={input} style={{ maxWidth: 360 }} placeholder="Why (at least 10 characters)" value={reason} onChange={e => setReason(e.target.value)} />
        <button type="button" className={danger} disabled={reason.trim().length < 10} onClick={() => void onStop(code, reason).then(() => setReason(''))}>Stop</button>
      </div>
    </section>
  );
}

function AlertNumber({ state, act }: { state: Row | null; act: (payload: Row, done: string) => Promise<void> }) {
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  return (
    <section className={box} aria-label="My alert number">
      <h2 className="text-lg font-semibold text-gray-900 dark:text-white">My WhatsApp alerts</h2>
      <p className={muted}>
        {state ? `Number ending ${state.phone_last4}: ${state.verified ? 'confirmed' : 'not confirmed'}, alerts ${state.opted_in ? 'on' : 'off'}.` : 'No number yet.'}
        {' '}Alerts go to you only on the days you are on call.
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        <input aria-label="WhatsApp number" className={input} style={{ maxWidth: 220 }} placeholder="234…" inputMode="tel" value={phone} onChange={e => setPhone(e.target.value)} />
        <button type="button" className={button} disabled={phone.replace(/\D/g, '').length < 8} onClick={() => void act({ action: 'number_start', phone }, 'Code sent on WhatsApp.')}>Send code</button>
        {state?.code_pending && (
          <>
            <input aria-label="Code" className={input} style={{ maxWidth: 120 }} inputMode="numeric" value={code} onChange={e => setCode(e.target.value)} />
            <button type="button" className={button} disabled={!/^\d{6}$/.test(code)} onClick={() => void act({ action: 'number_confirm', code }, 'Number confirmed.')}>Confirm</button>
          </>
        )}
        {state?.verified && (
          <button type="button" className={button} onClick={() => void act({ action: 'number_opt', optedIn: !state.opted_in }, state.opted_in ? 'Alerts off.' : 'Alerts on.')}>
            {state.opted_in ? 'Turn alerts off' : 'Turn alerts on'}
          </button>
        )}
      </div>
    </section>
  );
}

function ReportSettings({ settings, onSave }: { settings: Row; onSave: (email: string | null, sendMinute: number | null, timezone: string | null) => void }) {
  const [email, setEmail] = useState<string>(settings.email ?? '');
  const [clock, setClock] = useState<string>(settings.send_minute === null || settings.send_minute === undefined ? '' : minuteToClock(settings.send_minute));
  const [tz, setTz] = useState<string>(settings.timezone ?? 'Africa/Lagos');
  const minute = clock ? clockToMinute(clock) : null;
  const bad = clock !== '' && minute === null;
  return (
    <section className={box} aria-label="Owner report">
      <h2 className="text-lg font-semibold text-gray-900 dark:text-white">Owner report and alert email</h2>
      <p className={muted}>No email is sent until an address is set. The daily report also needs a time.</p>
      <div className="mt-2 flex flex-wrap gap-2">
        <input aria-label="Email address" className={input} style={{ maxWidth: 280 }} type="email" placeholder="Email address" value={email} onChange={e => setEmail(e.target.value)} />
        <input aria-label="Report time" className={input} style={{ maxWidth: 120 }} placeholder="HH:MM" value={clock} onChange={e => setClock(e.target.value)} />
        <input aria-label="Time zone" className={input} style={{ maxWidth: 180 }} value={tz} onChange={e => setTz(e.target.value)} />
        <button type="button" className={button} disabled={bad}
          onClick={() => onSave(email.trim() || null, minute, minute === null ? null : (tz.trim() || null))}>Save</button>
      </div>
    </section>
  );
}
