'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import {
  NEW_CODE_BUTTON, NEW_CODE_CONFIRMED, NEW_CODE_LABEL, NEW_CODE_SENT, NEW_EMAIL_CONFIRMED_STATUS, NEW_EMAIL_SENT,
  NEW_LOST_PHONE_TITLE, NEW_NO_EMAIL, NEW_REQUEST_READY, NEW_RESEND_BUTTON, NEW_RESEND_BUTTON_NO_EMAIL, NEW_SIGN_IN_FIRST, W17_BUTTON, W17_TEXT,
} from '@/lib/auth/recovery-messages';

/**
 * "Lost your phone?" (#1175 F17, W17; D2 A). The merchant is signed in but
 * cannot give the authenticator code. They send a request; Waaiio sends a
 * WhatsApp code to the business's number and, with a real email, a link.
 * They type the code here and tap the link; a Waaiio admin then removes the
 * authenticator. Nothing on this page removes it.
 */

interface Status {
  requestId: string | null;
  phoneLast4?: string;
  hasEmail?: boolean;
  codeConfirmed?: boolean;
  emailConfirmed?: boolean;
}

export default function LostPhonePage() {
  const [status, setStatus] = useState<Status | null>(null);
  const [signedOut, setSignedOut] = useState(false);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    const res = await fetch('/api/auth/two-step-recovery', { cache: 'no-store' });
    if (res.status === 401) { setSignedOut(true); return; }
    const data = await res.json().catch(() => ({})) as Status & { error?: string };
    if (!res.ok) { setError(data.error || 'Something went wrong. Please try again.'); return; }
    setStatus(data);
  }, []);

  useEffect(() => { load(); }, [load]);

  // While the email link is still to be tapped, look again now and then.
  useEffect(() => {
    if (!status?.requestId || !status.hasEmail || status.emailConfirmed) return;
    const timer = setInterval(load, 15_000);
    return () => clearInterval(timer);
  }, [status, load]);

  async function post(body: Record<string, unknown>) {
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/auth/two-step-recovery', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({})) as Status & { error?: string };
      if (!res.ok) { setError(data.error || 'Something went wrong. Please try again.'); return; }
      setStatus(data);
    } finally {
      setBusy(false);
    }
  }

  const ready = !!status?.requestId && status.codeConfirmed && (status.emailConfirmed || !status.hasEmail);

  return (
    <div className="rounded-xl bg-white p-6 shadow-sm border border-gray-100">
      <h2 className="text-xl font-semibold text-gray-900">{NEW_LOST_PHONE_TITLE}</h2>

      {error && <div role="alert" className="mt-4 rounded-lg bg-red-50 p-3 text-sm text-red-700">{error}</div>}

      {signedOut ? (
        <p className="mt-4 text-sm text-gray-600">
          {NEW_SIGN_IN_FIRST} <Link href="/login" className="font-medium text-brand hover:underline">Sign in</Link>
        </p>
      ) : !status ? null : !status.requestId ? (
        <>
          <p className="mt-3 text-sm text-gray-600">{W17_TEXT}</p>
          <button
            type="button"
            disabled={busy}
            onClick={() => post({ action: 'request' })}
            className="mt-6 w-full rounded-lg bg-brand py-3 text-sm font-semibold text-white transition hover:bg-brand-600 disabled:opacity-50"
          >
            {W17_BUTTON}
          </button>
        </>
      ) : ready ? (
        <p role="status" className="mt-4 rounded-lg bg-green-50 p-3 text-sm text-green-800">{NEW_REQUEST_READY}</p>
      ) : (
        <div className="mt-4 space-y-4" aria-live="polite">
          <p className="text-sm text-gray-600">{NEW_CODE_SENT(status.phoneLast4 || '')}</p>
          <p className="text-sm text-gray-600">{status.hasEmail ? NEW_EMAIL_SENT : NEW_NO_EMAIL}</p>
          {status.codeConfirmed ? (
            <p role="status" className="text-sm text-green-700">{NEW_CODE_CONFIRMED}</p>
          ) : (
            <form
              onSubmit={(e) => { e.preventDefault(); if (code.length === 6) post({ action: 'code', requestId: status.requestId, code }); }}
              className="space-y-3"
            >
              <label htmlFor="recovery-code" className="block text-sm font-medium text-gray-700">{NEW_CODE_LABEL}</label>
              <input
                id="recovery-code"
                inputMode="numeric"
                autoComplete="one-time-code"
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                className="w-full rounded-lg border border-gray-300 px-3 py-2.5 text-center text-lg tracking-[0.3em] outline-none focus:border-brand focus:ring-1 focus:ring-brand"
              />
              <button
                type="submit"
                disabled={busy || code.length !== 6}
                className="w-full rounded-lg bg-brand py-3 text-sm font-semibold text-white transition hover:bg-brand-600 disabled:opacity-50"
              >
                {NEW_CODE_BUTTON}
              </button>
            </form>
          )}
          {status.hasEmail && status.emailConfirmed && (
            <p role="status" className="text-sm text-green-700">{NEW_EMAIL_CONFIRMED_STATUS}</p>
          )}
          {/* The code lasts 5 minutes and the link 30: a new request replaces both. */}
          <button
            type="button"
            disabled={busy}
            onClick={() => { setCode(''); post({ action: 'request' }); }}
            className="w-full rounded-lg border border-gray-300 py-2.5 text-sm font-medium text-gray-700 transition hover:bg-gray-50 disabled:opacity-50"
          >
            {status.hasEmail ? NEW_RESEND_BUTTON : NEW_RESEND_BUTTON_NO_EMAIL}
          </button>
        </div>
      )}
    </div>
  );
}
