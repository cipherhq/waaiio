'use client';

import { useState } from 'react';
import type { StepUpAction } from '@/lib/channels/own-number-step-up';

const FAILED = 'Something went wrong. Please try again.';

interface Props {
  businessId: string;
  action: StepUpAction;
  /** The number to leave, or the ready attempt to connect again or change to. */
  targetId: string;
  /** The code was right. The action must use this id within the same 5 minutes. */
  onConfirmed: (stepUpId: string) => void;
}

/** Own number: the owner asks for a code by email and enters it. Give it a `key` of the target. */
export function OwnNumberCodeStep({ businessId, action, targetId, onConfirmed }: Props) {
  const [sent, setSent] = useState<{ id: string; email: string } | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function post(body: Record<string, string>) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/whatsapp/own-number-code', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ business_id: businessId, ...body }),
      });
      const data = await res.json();
      if (res.ok) return data;
      setError(typeof data.error === 'string' ? data.error : FAILED);
    } catch {
      setError(FAILED);
    } finally {
      setCode('');
      setBusy(false);
    }
    return null;
  }

  async function send() {
    const data = await post({ step: 'send', action, target_id: targetId });
    if (data) setSent({ id: data.step_up_id, email: data.email });
  }

  async function confirm() {
    if (!sent) return;
    if (await post({ step: 'confirm', step_up_id: sent.id, code })) onConfirmed(sent.id);
  }

  const button = 'w-full rounded-lg bg-purple-600 px-4 py-2.5 text-sm font-medium text-white hover:bg-purple-700 disabled:opacity-50';
  return (
    <div className="rounded-lg border border-gray-200 bg-white p-4 space-y-3 dark:border-gray-700 dark:bg-gray-800">
      {sent && (
        <>
          <p role="status" className="text-sm text-gray-600 dark:text-gray-300">We sent a code to <strong>{sent.email}</strong>.</p>
          <label htmlFor="own-number-code" className="block text-sm font-medium text-gray-700 dark:text-gray-300">Code from the email</label>
          <input
            id="own-number-code" type="text" inputMode="numeric" autoComplete="one-time-code" maxLength={6}
            value={code} onChange={e => setCode(e.target.value.replace(/\D/g, ''))}
            className="w-full rounded-lg border border-gray-300 px-3 py-2 text-center font-mono text-lg tracking-widest dark:border-gray-600 dark:bg-gray-700 dark:text-white"
          />
          <button onClick={confirm} disabled={busy || code.length !== 6} className={button}>Confirm</button>
        </>
      )}
      {error && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p>}
      <button onClick={send} disabled={busy} className={sent ? 'w-full text-sm text-gray-500 hover:text-gray-700 disabled:opacity-50 dark:hover:text-gray-300' : button}>
        {sent ? 'Send a new code' : 'Send code'}
      </button>
    </div>
  );
}
