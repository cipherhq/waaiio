'use client';

import { useEffect, useId, useRef, useState } from 'react';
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

/**
 * Own number: the owner asks for a code by email and enters it. Give it a `key` of the target. Once confirmed it
 * does nothing more (a new code would end the confirmed one): remove it, or remount it if the action failed.
 */
export function OwnNumberCodeStep({ businessId, action, targetId, onConfirmed }: Props) {
  const [sent, setSent] = useState<{ id: string; email: string } | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ids = useId();
  const input = useRef<HTMLInputElement>(null);
  const stopped = busy || done;

  useEffect(() => { input.current?.focus(); }, [sent]);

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
    if (!sent || stopped || code.length !== 6) return;
    if (await post({ step: 'confirm', step_up_id: sent.id, code })) {
      setDone(true);
      onConfirmed(sent.id);
    } else {
      input.current?.focus();
    }
  }

  const button = 'w-full rounded-lg bg-purple-600 px-4 py-2.5 text-sm font-medium text-white hover:bg-purple-700 disabled:opacity-50';
  return (
    <div className="rounded-lg border border-gray-200 bg-white p-4 space-y-3 dark:border-gray-700 dark:bg-gray-800">
      {/* Empty while a request runs, so a new code is seen and read out again. */}
      <p role="status" className="break-words text-sm text-gray-600 dark:text-gray-300">
        {sent && !busy && <>We sent a code to <strong className="break-all">{sent.email}</strong>.</>}
      </p>
      {sent && (
        <>
          <label htmlFor={`${ids}-code`} className="block text-sm font-medium text-gray-700 dark:text-gray-300">Code from the email</label>
          <input
            ref={input} id={`${ids}-code`} type="text" inputMode="numeric" autoComplete="one-time-code" maxLength={6}
            value={code} onChange={e => setCode(e.target.value.replace(/\D/g, ''))} disabled={done}
            onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); void confirm(); } }}
            aria-invalid={!!error} aria-describedby={error ? `${ids}-error` : undefined}
            className="w-full rounded-lg border border-gray-300 px-3 py-2 text-center font-mono text-lg tracking-widest dark:border-gray-600 dark:bg-gray-700 dark:text-white"
          />
          <button type="button" onClick={confirm} disabled={stopped || code.length !== 6} className={button}>Confirm</button>
        </>
      )}
      {error && <p id={`${ids}-error`} role="alert" className="break-words text-sm text-red-600 dark:text-red-400">{error}</p>}
      <button type="button" onClick={send} disabled={stopped} className={sent ? 'w-full py-2.5 text-sm text-gray-600 hover:text-gray-800 disabled:opacity-50 dark:text-gray-300 dark:hover:text-gray-100' : button}>
        {sent ? 'Send a new code' : 'Send code'}
      </button>
    </div>
  );
}
