'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { TurnstileWidget } from '@/app/form/[token]/TurnstileWidget';
import { W1_CHECK_FAILED, W9_CHECK_NOT_LOADED } from '@/lib/auth/signin-messages';

/**
 * The sign-in bot check (#1175 F1–F3). Cloudflare Turnstile with the sign-in
 * widget's site key; most people never see it.
 *
 * - The page's button stays disabled until onToken gives a non-empty pass.
 * - A failed or expired check shows W1 and a fresh check; the page keeps
 *   what was typed.
 * - If no pass arrives within 10 seconds (blocked script, slow network), W9
 *   and a "Try again" button are shown. Sign-in without a pass is not
 *   possible (fail closed, Q12 A).
 */

export const SIGNIN_CHECK_LOAD_TIMEOUT_MS = 10_000;

export function signinSiteKey(): string {
  // Literal reference so Next.js inlines it into the browser bundle.
  return (process.env.NEXT_PUBLIC_SIGNIN_TURNSTILE_SITE_KEY || '').trim();
}

interface Props {
  siteKey: string;
  /** A fresh pass, or '' when it expired, failed or was used. */
  onToken: (token: string) => void;
  /** Bump to get a new pass after one was sent (passes are single-use). */
  resetSignal: number;
}

export function SignInBotCheck({ siteKey, onToken, resetSignal }: Props) {
  const [attempt, setAttempt] = useState(0);
  const [notLoaded, setNotLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const gotToken = useRef(false);
  const onTokenRef = useRef(onToken);
  onTokenRef.current = onToken;

  // Armed on every (re)render of the check and after every reset that follows
  // a submit, so a fresh pass that never arrives still shows W9.
  useEffect(() => {
    gotToken.current = false;
    setNotLoaded(false);
    const timer = setTimeout(() => {
      if (!gotToken.current) {
        setNotLoaded(true);
        onTokenRef.current('');
      }
    }, SIGNIN_CHECK_LOAD_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [attempt, resetSignal]);

  const handleToken = useCallback((token: string) => {
    if (token) {
      gotToken.current = true;
      setNotLoaded(false);
      setFailed(false);
    } else if (gotToken.current) {
      // An earlier pass expired or the check failed: say so; a fresh check follows.
      setFailed(true);
    }
    onTokenRef.current(token);
  }, []);

  // The check ran and failed (even before any pass): W1, and Turnstile retries
  // on its own, which is the fresh check F2 asks for. If the script itself did
  // not load, there is no check to retry: W9 at once.
  const handleError = useCallback(() => {
    const scriptLoaded = typeof window !== 'undefined' && !!(window as unknown as { turnstile?: unknown }).turnstile;
    if (scriptLoaded) setFailed(true);
    else setNotLoaded(true);
  }, []);

  return (
    <div className="space-y-2">
      <TurnstileWidget
        key={attempt}
        siteKey={siteKey}
        action="signin"
        onToken={handleToken}
        onError={handleError}
        resetSignal={resetSignal}
      />
      <div aria-live="polite">
        {notLoaded ? (
          <div role="alert" className="rounded-lg bg-amber-50 p-3 text-sm text-amber-800">
            <p>{W9_CHECK_NOT_LOADED}</p>
            <button
              type="button"
              onClick={() => setAttempt(a => a + 1)}
              className="mt-2 font-semibold underline"
            >
              Try again
            </button>
          </div>
        ) : failed ? (
          <p role="alert" className="text-sm text-red-700">{W1_CHECK_FAILED}</p>
        ) : null}
      </div>
    </div>
  );
}
