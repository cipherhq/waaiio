'use client';

import { Suspense, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { createClient } from '@/lib/supabase/client';
import {
  CODE_STEP_WRONG, NEW_CODE_STEP_BUTTON, NEW_CODE_STEP_LABEL, NEW_CODE_STEP_TITLE, SIGN_OUT,
  W10_CODE_STEP, W10_LOST_PHONE,
} from '@/lib/auth/two-step-messages';

/**
 * Two-step code step (#1175 F11, W10). Middleware sends a signed-in merchant
 * here from the start date when their authenticator is set up and the session
 * is below aal2. A right code raises the session to aal2; then the dashboard
 * (or the page they asked for) opens. "Lost your phone?" leads to F17.
 */

function safeRedirect(raw: string | null): string {
  return raw && raw.startsWith('/') && !raw.startsWith('//') ? raw : '/dashboard';
}

function CodeStep() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const redirect = safeRedirect(searchParams.get('redirect'));
  const [factorId, setFactorId] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    (async () => {
      const supabase = createClient();
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) { router.replace('/login'); return; }
      const { data } = await supabase.auth.mfa.listFactors();
      const factor = data?.totp?.find(f => f.status === 'verified');
      // Nothing to ask for: carry on.
      if (!factor) { router.replace(redirect); return; }
      if (active) setFactorId(factor.id);
    })().catch(() => { if (active) setError('Something went wrong. Please try again.'); });
    return () => { active = false; };
  }, [redirect, router]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!factorId || code.length !== 6) return;
    setBusy(true);
    setError('');
    try {
      const { error: verifyError } = await createClient().auth.mfa.challengeAndVerify({ factorId, code });
      if (verifyError) { setError(CODE_STEP_WRONG); setCode(''); return; }
      router.replace(redirect);
      router.refresh();
    } catch {
      setError('Something went wrong. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  async function signOut() {
    await createClient().auth.signOut().catch(() => {});
    router.replace('/login');
    router.refresh();
  }

  return (
    <div className="rounded-xl bg-white p-6 shadow-sm border border-gray-100">
      <h2 className="text-xl font-semibold text-gray-900">{NEW_CODE_STEP_TITLE}</h2>
      <p className="mt-2 text-sm text-gray-600">{W10_CODE_STEP}</p>

      {error && <div role="alert" className="mt-4 rounded-lg bg-red-50 p-3 text-sm text-red-700">{error}</div>}

      <form onSubmit={submit} className="mt-6 space-y-4">
        <div>
          <label htmlFor="two-step-code" className="mb-1 block text-sm font-medium text-gray-700">{NEW_CODE_STEP_LABEL}</label>
          <input
            id="two-step-code"
            inputMode="numeric"
            autoComplete="one-time-code"
            autoFocus
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
            className="w-full rounded-lg border border-gray-300 px-3 py-2.5 text-center text-lg tracking-[0.3em] outline-none focus:border-brand focus:ring-1 focus:ring-brand"
          />
        </div>
        <button
          type="submit"
          disabled={busy || !factorId || code.length !== 6}
          className="w-full rounded-lg bg-brand py-3 text-sm font-semibold text-white transition hover:bg-brand-600 disabled:opacity-50"
        >
          {NEW_CODE_STEP_BUTTON}
        </button>
      </form>

      <div className="mt-6 flex items-center justify-between text-sm">
        <Link href="/login/lost-phone" className="font-medium text-brand hover:underline">{W10_LOST_PHONE}</Link>
        <button type="button" onClick={signOut} className="text-gray-500 hover:text-gray-700">{SIGN_OUT}</button>
      </div>
    </div>
  );
}

export default function TwoStepPage() {
  return (
    <Suspense fallback={null}>
      <CodeStep />
    </Suspense>
  );
}
