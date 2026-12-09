'use client';

/**
 * Rider dispatch step 1 (F97, S-W78, Team note): the owner's "Can hand over orders to riders" switch on the
 * Team page. The grant route is owner-only and returns enabled:false while rider dispatch is off, so admins,
 * managers and every shop before launch see nothing.
 */
import { useCallback, useEffect, useState } from 'react';
import { RIDER_COPY as C } from '@/lib/rider-dispatch/copy';

export interface HandoverGrantState { enabled: boolean; grants: string[]; notJoined: string[] }

export function useHandoverGrants(businessId: string) {
  const [state, setState] = useState<HandoverGrantState>({ enabled: false, grants: [], notJoined: [] });
  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/team/handover-grant?businessId=${encodeURIComponent(businessId)}`);
      if (!res.ok) { setState({ enabled: false, grants: [], notJoined: [] }); return; }
      const d = await res.json();
      setState({ enabled: !!d.enabled, grants: d.grants || [], notJoined: d.notJoined || [] });
    } catch {
      setState({ enabled: false, grants: [], notJoined: [] });
    }
  }, [businessId]);
  useEffect(() => { load(); }, [load]);
  return { state, reload: load };
}

export function HandoverGrantHelp() {
  const [copied, setCopied] = useState(false);
  return (
    <div className="rounded-lg border border-gray-200 bg-white p-5 text-sm dark:border-gray-700 dark:bg-gray-800">
      <h3 className="mb-1 font-semibold text-gray-900 dark:text-gray-100">{C.grantSwitch}</h3>
      <p className="text-xs text-gray-500">{C.grantHelp}</p>
      <div className="mt-2 flex items-center gap-2 text-xs text-gray-600">
        <span>{C.handoverLink}</span>
        <button type="button" className="rounded border border-gray-200 px-2 py-0.5"
          onClick={() => {
            navigator.clipboard?.writeText(`${window.location.origin}/handover`).then(() => setCopied(true)).catch(() => {});
          }}>
          {copied ? C.saved : C.copyLink}
        </button>
      </div>
    </div>
  );
}

export function HandoverGrantSwitch({ businessId, memberId, name, email, state, onChanged }: {
  businessId: string; memberId: string; name: string; email: string; state: HandoverGrantState; onChanged: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const on = state.grants.includes(memberId);

  async function toggle() {
    setBusy(true);
    setFailed(false);
    try {
      const res = await fetch('/api/team/handover-grant', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ businessId, memberId, on: !on }),
      });
      const r = await res.json().catch(() => ({}));
      if (!r.ok) setFailed(true);
      onChanged();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="text-left">
      <label className="inline-flex items-center gap-2 text-xs text-gray-700 dark:text-gray-300">
        <input type="checkbox" role="switch" aria-checked={on} checked={on} disabled={busy} onChange={toggle} />
        {C.grantSwitch}
      </label>
      {on && state.notJoined.includes(memberId) && (
        <p className="mt-1 text-xs text-amber-700">{C.grantNotActive(name || email, email)}</p>
      )}
      {failed && <p role="status" className="mt-1 text-xs text-red-600">{C.failed}</p>}
    </div>
  );
}
