'use client';

import { Suspense, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import {
  NEW_CONFIRM_DONE, NEW_CONFIRM_INVALID, NEW_CONFIRM_PAGE_TITLE, W16_BODY, W16_BUTTON,
} from '@/lib/auth/recovery-messages';

/**
 * The W16 email link (#1175 F17). Opening the page only shows the button, so
 * email scanners that open links cannot confirm; confirming needs the press.
 * The link works once, within 30 minutes, for that one request.
 */
function ConfirmForm() {
  const params = useSearchParams();
  const requestId = params.get('r') || '';
  const token = params.get('t') || '';
  const [state, setState] = useState<'idle' | 'busy' | 'done' | 'invalid'>('idle');

  async function confirm() {
    setState('busy');
    const res = await fetch('/api/auth/two-step-recovery', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'email', requestId, token }),
    }).catch(() => null);
    setState(res?.ok ? 'done' : 'invalid');
  }

  return (
    <div className="rounded-xl bg-white p-6 shadow-sm border border-gray-100">
      <h2 className="text-xl font-semibold text-gray-900">{NEW_CONFIRM_PAGE_TITLE}</h2>
      {state === 'done' ? (
        <p role="status" className="mt-4 rounded-lg bg-green-50 p-3 text-sm text-green-800">{NEW_CONFIRM_DONE}</p>
      ) : state === 'invalid' || !requestId || !token ? (
        <p role="alert" className="mt-4 rounded-lg bg-red-50 p-3 text-sm text-red-700">{NEW_CONFIRM_INVALID}</p>
      ) : (
        <>
          <p className="mt-3 text-sm text-gray-600">{W16_BODY}</p>
          <button
            type="button"
            disabled={state === 'busy'}
            onClick={confirm}
            className="mt-6 w-full rounded-lg bg-brand py-3 text-sm font-semibold text-white transition hover:bg-brand-600 disabled:opacity-50"
          >
            {W16_BUTTON}
          </button>
        </>
      )}
    </div>
  );
}

export default function ConfirmRemovalPage() {
  return <Suspense fallback={null}><ConfirmForm /></Suspense>;
}
