'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import type { NoticeState } from '@/lib/channels/own-number-notice';

const CONNECTABLE: readonly unknown[] = ['confirmed', 'confirm_new', 'waiting'];
/** Owner-approved text for `notice_email_required` (2026-11-30). */
const EMAIL_FIRST = 'Add and confirm an email first, so we can tell you if your number changes.';
const FAILED = 'Something went wrong. Please try again.';

async function post(body: Record<string, string>) {
  try {
    const res = await fetch('/api/account/notice-email', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const data = await res.json();
    return res.ok ? { data, error: null } : { data: null, error: typeof data.error === 'string' ? data.error : FAILED };
  } catch {
    return { data: null, error: FAILED };
  }
}

/** Own number: the owner confirms their account email with a code. Shows nothing once confirmed. */
export function NoticeEmailStep({ onConfirmed }: { onConfirmed: (confirmed: boolean) => void }) {
  const [state, setState] = useState<NoticeState | 'loading' | 'failed'>('loading');
  const [email, setEmail] = useState<string | null>(null);
  const [challengeId, setChallengeId] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const apply = useCallback((next: NoticeState) => {
    setState(next);
    onConfirmed(CONNECTABLE.includes(next));
  }, [onConfirmed]);

  const load = useCallback(async () => {
    setState('loading');
    try {
      const res = await fetch('/api/account/notice-email', { cache: 'no-store' });
      if (!res.ok) throw new Error();
      const data = await res.json();
      setEmail(data.email);
      apply(data.state);
    } catch {
      setState('failed');
      onConfirmed(false);
    }
  }, [apply, onConfirmed]);

  useEffect(() => { void load(); }, [load]);

  async function send() {
    setBusy(true);
    setError(null);
    const { data, error: failure } = await post({ action: 'send' });
    if (data) { setChallengeId(data.challengeId); setEmail(data.email); setCode(''); }
    setError(failure);
    setBusy(false);
  }

  async function verify() {
    setBusy(true);
    setError(null);
    const { data, error: failure } = await post({ action: 'verify', code, challengeId });
    if (data) { setChallengeId(''); apply(data.state); }
    setError(failure);
    setCode('');
    setBusy(false);
  }

  if (state === 'loading' || state === 'confirmed') return null;

  const box = 'rounded-lg border border-gray-200 bg-white p-4 space-y-3 dark:border-gray-700 dark:bg-gray-800';
  const text = 'text-sm text-gray-600 dark:text-gray-300';
  const button = 'w-full rounded-lg bg-purple-600 px-4 py-2.5 text-sm font-medium text-white hover:bg-purple-700 disabled:opacity-50';

  if (state === 'failed') {
    return <div className={box}><p className={text}>{FAILED}</p><button onClick={load} className={button}>Try again</button></div>;
  }
  if (state === 'waiting') {
    return <div className={box}><p className={text}>Your email is confirmed. It replaces your old one for number notices 7 days after we tell the old one.</p></div>;
  }
  if (state === 'no_email') {
    return (
      <div className={box}>
        <p className={text}>{EMAIL_FIRST}</p>
        <Link href="/dashboard/settings?tab=account" className="text-sm font-medium text-purple-600 hover:underline">Add an email in Settings</Link>
      </div>
    );
  }
  return (
    <div className={box}>
      <p className={text}>
        {state === 'confirm_new' ? 'Your account email changed. Confirm the new one so we can use it for number notices.' : EMAIL_FIRST}
      </p>
      <p className={text}>Email: <strong>{email}</strong></p>
      {challengeId && (
        <>
          <label htmlFor="notice-email-code" className="block text-sm font-medium text-gray-700 dark:text-gray-300">Code from the email</label>
          <input
            id="notice-email-code" type="text" inputMode="numeric" autoComplete="one-time-code" maxLength={6}
            value={code} onChange={e => setCode(e.target.value.replace(/\D/g, ''))}
            className="w-full rounded-lg border border-gray-300 px-3 py-2 text-center font-mono text-lg tracking-widest dark:border-gray-600 dark:bg-gray-700 dark:text-white"
          />
          <button onClick={verify} disabled={busy || code.length !== 6} className={button}>Confirm email</button>
        </>
      )}
      {error && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p>}
      <button onClick={send} disabled={busy} className={challengeId ? 'w-full text-sm text-gray-500 hover:text-gray-700 disabled:opacity-50 dark:hover:text-gray-300' : button}>
        {challengeId ? 'Send a new code' : 'Send code'}
      </button>
    </div>
  );
}
