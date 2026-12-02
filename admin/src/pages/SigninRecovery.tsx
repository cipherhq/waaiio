import { useCallback, useEffect, useRef, useState } from 'react';
import { adminApiFetch, adminApiGet } from '@/lib/adminApi';
import { useStepUp } from '@/hooks/useStepUp';
import { StepUpDialog } from '@/components/StepUpDialog';

/**
 * Sign-in help (#1175 F16, F17). Admin role only.
 * - Clear a sign-in pause: email + reason, fresh step-up, audited, owner told (W14).
 * - Lost authenticators: requests the merchant started from "Lost your phone?".
 *   Remove is possible only when the identity checks are done: WhatsApp code
 *   plus email link, or for no email the code plus the admin's call and
 *   recent-activity confirmation (Q16). Fresh step-up (authenticator code),
 *   audited, merchant told (W13).
 * - Two-step rollout (S21): send W12 to merchants with an authenticator and
 *   set the start date 7 days later, or clear the start date. Fresh step-up.
 *
 * All labels here are NEW wording, listed in the PR for the Owner.
 */

interface RecoveryRow {
  requestId: string;
  userId: string;
  email: string | null;
  businessName: string | null;
  phoneLast4: string;
  hasEmail: boolean;
  codeConfirmed: boolean;
  emailConfirmed: boolean;
  createdAt: string;
  /** When the business phone last changed (M561); null = not known. */
  phoneChangedAt?: string | null;
  phoneChangedRecently?: boolean;
}

export default function SigninRecovery() {
  const stepUp = useStepUp();
  const callbackRef = useRef<((stepUpId: string) => Promise<void>) | null>(null);
  const [rows, setRows] = useState<RecoveryRow[]>([]);
  const [loadError, setLoadError] = useState('');
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [pauseEmail, setPauseEmail] = useState('');
  const [pauseReason, setPauseReason] = useState('');
  const [checks, setChecks] = useState<Record<string, { called: boolean; activity: boolean; fresh: boolean }>>({});
  const [warningDays, setWarningDays] = useState(7);
  const [rollout, setRollout] = useState<{ startDate: string | null; notified: number } | null>(null);

  const load = useCallback(async () => {
    setLoadError('');
    try {
      const res = await adminApiGet('/api/admin/signin-recovery');
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setLoadError(data.error || 'Could not load requests.'); return; }
      setRows(data.requests || []);
      if (typeof data.phoneChangeWarningDays === 'number') setWarningDays(data.phoneChangeWarningDays);
    } catch (e) {
      setLoadError((e as Error).message);
    }
  }, []);

  const loadRollout = useCallback(async () => {
    try {
      const res = await adminApiGet('/api/admin/two-step-rollout');
      const data = await res.json().catch(() => ({}));
      if (res.ok) setRollout({ startDate: data.startDate ?? null, notified: data.notified ?? 0 });
    } catch { /* the section shows nothing until it loads */ }
  }, []);

  useEffect(() => { load(); loadRollout(); }, [load, loadRollout]);

  async function run(opts: {
    actionType: 'signin_pause_clear' | 'mfa_factor_remove' | 'two_step_rollout';
    targetId: string;
    params: Record<string, unknown>;
    description: string;
    body: Record<string, unknown>;
    success: string | ((data: Record<string, unknown>) => string);
    notNotified?: string;
    endpoint?: string;
  }) {
    setError('');
    setMessage('');
    const onAuthorized = async (stepUpId: string) => {
      const res = await adminApiFetch(opts.endpoint ?? '/api/admin/signin-recovery', { ...opts.body, stepUpId });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setError(data.error || 'Something went wrong.'); return; }
      const success = typeof opts.success === 'function' ? opts.success(data) : opts.success;
      setMessage(data.notified === false && opts.notNotified ? opts.notNotified : success);
      await Promise.all([load(), loadRollout()]);
    };
    callbackRef.current = onAuthorized;
    try {
      await stepUp.execute({ actionType: opts.actionType, targetId: opts.targetId, params: opts.params, description: opts.description, onAuthorized });
    } catch {
      setError('Something went wrong.');
      stepUp.reset();
    }
  }

  async function clearPause(e: React.FormEvent) {
    e.preventDefault();
    const email = pauseEmail.trim().toLowerCase();
    const reason = pauseReason.trim();
    if (!email || !reason) { setError('Enter the account email and a reason.'); return; }
    await run({
      actionType: 'signin_pause_clear',
      targetId: email,
      params: { email, reason },
      description: `Clear the sign-in pause for ${email}`,
      body: { action: 'clear_pause', email, reason },
      success: `Sign-in pause cleared for ${email}. The owner has been told.`,
      notNotified: `Sign-in pause cleared for ${email}. We could not send the notice, so please tell the owner yourself.`,
    });
  }

  const noChecks = { called: false, activity: false, fresh: false };
  /** A recent phone change on a no-email request needs a fresh identity check (Owner 2026-11-28). */
  const needsFresh = (row: RecoveryRow) => !row.hasEmail && row.phoneChangedRecently === true;

  async function removeFactor(row: RecoveryRow) {
    const c = checks[row.requestId] || noChecks;
    const fresh = needsFresh(row) && c.fresh;
    await run({
      actionType: 'mfa_factor_remove',
      targetId: row.userId,
      params: { requestId: row.requestId, calledNumber: c.called, activityConfirmed: c.activity, freshIdentityCheck: fresh },
      description: `Remove two-step sign-in for ${row.email || row.businessName || row.userId}`,
      body: { action: 'remove_factor', requestId: row.requestId, calledNumber: c.called, activityConfirmed: c.activity, freshIdentityCheck: fresh },
      success: 'Two-step sign-in removed. The merchant has been told.',
      notNotified: 'Two-step sign-in removed. We could not send the notice, so please tell the merchant yourself.',
    });
  }

  const startText = (iso: string) =>
    new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });

  async function startRollout() {
    await run({
      actionType: 'two_step_rollout', targetId: 'platform', params: { action: 'start' },
      description: 'Send the two-step notice and set the start date',
      endpoint: '/api/admin/two-step-rollout', body: { action: 'start' },
      success: (d) => `Notice sent to ${d.notified ?? 0} merchant(s) (${d.alreadyNotified ?? 0} already told, ${d.failed ?? 0} could not be reached). The code step starts on ${startText(String(d.startDate))}.`
        + (Number(d.unrecorded) > 0 ? ` ${d.unrecorded} were told but not recorded, so running it again would tell them again.` : '')
        + (Number(d.unreadable) > 0 ? ` ${d.unreadable} owner account(s) could not be read.` : ''),
    });
  }

  async function clearRollout() {
    await run({
      actionType: 'two_step_rollout', targetId: 'platform', params: { action: 'clear' },
      description: 'Clear the two-step start date',
      endpoint: '/api/admin/two-step-rollout', body: { action: 'clear' },
      success: 'Start date cleared. Merchants are not asked for the code.',
    });
  }

  const canRemove = (row: RecoveryRow) => {
    const c = checks[row.requestId] || noChecks;
    if (!row.codeConfirmed) return false;
    if (row.hasEmail) return row.emailConfirmed;
    return c.called && c.activity && (!needsFresh(row) || c.fresh);
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-bold text-gray-900">Sign-in help</h1>
        <p className="mt-1 text-sm text-gray-500">Clear a sign-in pause, or remove a lost authenticator after the merchant has confirmed it is them.</p>
      </div>

      {message && <div role="status" className="rounded-lg border border-green-200 bg-green-50 px-4 py-3 text-sm text-green-800">{message}</div>}
      {error && <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div>}

      <section className="rounded-2xl border border-gray-200 bg-white p-5">
        <h2 className="text-sm font-bold text-gray-900">Clear a sign-in pause</h2>
        <form onSubmit={clearPause} className="mt-3 grid gap-3 sm:grid-cols-[1fr_1fr_auto]">
          <label className="text-sm text-gray-700">Account email
            <input type="email" value={pauseEmail} onChange={e => setPauseEmail(e.target.value)} className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm" />
          </label>
          <label className="text-sm text-gray-700">Reason
            <input type="text" maxLength={500} value={pauseReason} onChange={e => setPauseReason(e.target.value)} className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2 text-sm" />
          </label>
          <button type="submit" className="self-end rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white">Clear pause</button>
        </form>
      </section>

      <section className="rounded-2xl border border-gray-200 bg-white p-5">
        <h2 className="text-sm font-bold text-gray-900">Lost authenticators</h2>
        {loadError && <p role="alert" className="mt-2 text-sm text-red-700">{loadError}</p>}
        {rows.length === 0 && !loadError ? (
          <p className="mt-2 text-sm text-gray-500">No requests waiting.</p>
        ) : (
          <table className="mt-3 w-full text-left text-sm">
            <thead><tr className="text-gray-500">
              <th className="py-2">Account</th><th>Business</th><th>WhatsApp code</th><th>Email link</th><th>Checks</th><th />
            </tr></thead>
            <tbody>
              {rows.map(row => {
                const c = checks[row.requestId] || noChecks;
                const set = (patch: Partial<typeof c>) => setChecks(prev => ({ ...prev, [row.requestId]: { ...c, ...patch } }));
                return (
                  <tr key={row.requestId} className="border-t border-gray-100 align-top">
                    <td id={`signin-account-${row.requestId}`} className="py-2">{row.email || 'No email'}</td>
                    <td id={`signin-business-${row.requestId}`}>
                      {row.businessName || '—'} (•••• {row.phoneLast4})
                      <div className="text-xs text-gray-500">
                        {row.phoneChangedAt ? `Phone last changed ${startText(row.phoneChangedAt)}` : 'Phone change date not known'}
                      </div>
                      {row.phoneChangedRecently && (
                        <p role="note" className="mt-1 rounded bg-amber-50 px-2 py-1 text-xs font-semibold text-amber-800">
                          {`The business phone changed in the last ${warningDays} days. The code went to the new number, so make sure it is really the owner.`}
                        </p>
                      )}
                    </td>
                    <td>{row.codeConfirmed ? 'Confirmed' : 'Waiting'}</td>
                    <td>{row.hasEmail ? (row.emailConfirmed ? 'Confirmed' : 'Waiting') : 'No email'}</td>
                    <td>
                      {!row.hasEmail && (
                        <div className="space-y-1">
                          <label className="flex items-center gap-2"><input type="checkbox" checked={c.called} onChange={e => set({ called: e.target.checked })} />Called the registered number</label>
                          <label className="flex items-center gap-2"><input type="checkbox" checked={c.activity} onChange={e => set({ activity: e.target.checked })} />Confirmed recent account activity</label>
                          {needsFresh(row) && (
                            <label className="flex items-center gap-2"><input type="checkbox" checked={c.fresh} onChange={e => set({ fresh: e.target.checked })} />Did a fresh identity check after the phone change</label>
                          )}
                        </div>
                      )}
                    </td>
                    <td>
                      <button type="button" aria-describedby={`signin-account-${row.requestId} signin-business-${row.requestId}`} disabled={!canRemove(row)} onClick={() => removeFactor(row)} className="rounded-lg bg-red-600 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-40">
                        Remove two-step
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>

      <section className="rounded-2xl border border-gray-200 bg-white p-5">
        <h2 className="text-sm font-bold text-gray-900">Two-step rollout</h2>
        {rollout && (
          <>
            <p className="mt-2 text-sm text-gray-600">
              {rollout.startDate
                ? `Merchants with an authenticator are asked for the code from ${startText(rollout.startDate)}. ${rollout.notified} merchant(s) were told.`
                : 'Not started. Merchants are not asked for the code.'}
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <button type="button" onClick={startRollout} className="rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white">
                {rollout.startDate ? 'Send the notice to anyone not yet told' : 'Send notice and set start date'}
              </button>
              {rollout.startDate && (
                <button type="button" onClick={clearRollout} className="rounded-lg border border-gray-300 px-4 py-2 text-sm font-semibold text-gray-700">Clear start date</button>
              )}
            </div>
          </>
        )}
      </section>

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
