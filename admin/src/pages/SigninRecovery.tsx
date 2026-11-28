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
  const [checks, setChecks] = useState<Record<string, { called: boolean; activity: boolean }>>({});

  const load = useCallback(async () => {
    setLoadError('');
    try {
      const res = await adminApiGet('/api/admin/signin-recovery');
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setLoadError(data.error || 'Could not load requests.'); return; }
      setRows(data.requests || []);
    } catch (e) {
      setLoadError((e as Error).message);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  async function run(opts: {
    actionType: 'signin_pause_clear' | 'mfa_factor_remove';
    targetId: string;
    params: Record<string, unknown>;
    description: string;
    body: Record<string, unknown>;
    success: string;
    notNotified: string;
  }) {
    setError('');
    setMessage('');
    const onAuthorized = async (stepUpId: string) => {
      const res = await adminApiFetch('/api/admin/signin-recovery', { ...opts.body, stepUpId });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setError(data.error || 'Something went wrong.'); return; }
      setMessage(data.notified === false ? opts.notNotified : opts.success);
      await load();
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

  async function removeFactor(row: RecoveryRow) {
    const c = checks[row.requestId] || { called: false, activity: false };
    await run({
      actionType: 'mfa_factor_remove',
      targetId: row.userId,
      params: { requestId: row.requestId, calledNumber: c.called, activityConfirmed: c.activity },
      description: `Remove two-step sign-in for ${row.email || row.businessName || row.userId}`,
      body: { action: 'remove_factor', requestId: row.requestId, calledNumber: c.called, activityConfirmed: c.activity },
      success: 'Two-step sign-in removed. The merchant has been told.',
      notNotified: 'Two-step sign-in removed. We could not send the notice, so please tell the merchant yourself.',
    });
  }

  const canRemove = (row: RecoveryRow) => {
    const c = checks[row.requestId] || { called: false, activity: false };
    return row.codeConfirmed && (row.hasEmail ? row.emailConfirmed : c.called && c.activity);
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
                const c = checks[row.requestId] || { called: false, activity: false };
                const set = (patch: Partial<typeof c>) => setChecks(prev => ({ ...prev, [row.requestId]: { ...c, ...patch } }));
                return (
                  <tr key={row.requestId} className="border-t border-gray-100 align-top">
                    <td className="py-2">{row.email || 'No email'}</td>
                    <td>{row.businessName || '—'} (•••• {row.phoneLast4})</td>
                    <td>{row.codeConfirmed ? 'Confirmed' : 'Waiting'}</td>
                    <td>{row.hasEmail ? (row.emailConfirmed ? 'Confirmed' : 'Waiting') : 'No email'}</td>
                    <td>
                      {!row.hasEmail && (
                        <div className="space-y-1">
                          <label className="flex items-center gap-2"><input type="checkbox" checked={c.called} onChange={e => set({ called: e.target.checked })} />Called the registered number</label>
                          <label className="flex items-center gap-2"><input type="checkbox" checked={c.activity} onChange={e => set({ activity: e.target.checked })} />Confirmed recent account activity</label>
                        </div>
                      )}
                    </td>
                    <td>
                      <button type="button" disabled={!canRemove(row)} onClick={() => removeFactor(row)} className="rounded-lg bg-red-600 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-40">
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
