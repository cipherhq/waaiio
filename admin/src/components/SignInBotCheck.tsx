import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Admin sign-in bot check (#1175 F1–F3), the admin-site twin of the main
 * site's components/auth/SignInBotCheck.tsx (the two apps build separately).
 * Same wording: W1 when a pass fails or expires, W9 with "Try again" when no
 * pass arrives within 10 seconds.
 */

export const W1_CHECK_FAILED = 'Please complete the security check and try again.';
export const W9_CHECK_NOT_LOADED = "The security check didn't load. Check your connection and tap Try again.";
export const ADMIN_CHECK_LOAD_TIMEOUT_MS = 10_000;

const SCRIPT_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';

interface TurnstileApi {
  render(el: HTMLElement, opts: Record<string, unknown>): string;
  reset(widgetId?: string): void;
  remove(widgetId: string): void;
}

function getApi(): TurnstileApi | undefined {
  return (window as unknown as { turnstile?: TurnstileApi }).turnstile;
}

let scriptPromise: Promise<void> | null = null;
function loadScript(): Promise<void> {
  if (getApi()) return Promise.resolve();
  if (!scriptPromise) {
    scriptPromise = new Promise<void>((resolve, reject) => {
      const script = document.createElement('script');
      script.src = SCRIPT_SRC;
      script.async = true;
      script.defer = true;
      script.onload = () => resolve();
      script.onerror = () => { scriptPromise = null; script.remove(); reject(new Error('Turnstile script failed to load')); };
      document.head.appendChild(script);
    });
  }
  return scriptPromise;
}

interface Props {
  siteKey: string;
  onToken: (token: string) => void;
  resetSignal: number;
}

export function SignInBotCheck({ siteKey, onToken, resetSignal }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const widgetIdRef = useRef<string | null>(null);
  const gotToken = useRef(false);
  const onTokenRef = useRef(onToken);
  onTokenRef.current = onToken;
  const [attempt, setAttempt] = useState(0);
  const [notLoaded, setNotLoaded] = useState(false);
  const [failed, setFailed] = useState(false);

  const handleToken = useCallback((token: string) => {
    if (token) { gotToken.current = true; setNotLoaded(false); setFailed(false); }
    else if (gotToken.current) setFailed(true);
    onTokenRef.current(token);
  }, []);

  // The check ran and failed (even before any pass): W1. Turnstile retries on its own.
  const handleFailure = useCallback(() => {
    setFailed(true);
    onTokenRef.current('');
  }, []);

  // Armed on every (re)render and after every reset that follows a submit.
  useEffect(() => {
    gotToken.current = false;
    setNotLoaded(false);
    const timer = setTimeout(() => {
      if (!gotToken.current) { setNotLoaded(true); onTokenRef.current(''); }
    }, ADMIN_CHECK_LOAD_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [attempt, resetSignal]);

  useEffect(() => {
    let cancelled = false;
    loadScript()
      .then(() => {
        const api = getApi();
        if (cancelled || !api || !containerRef.current) return;
        widgetIdRef.current = api.render(containerRef.current, {
          sitekey: siteKey,
          action: 'signin',
          appearance: 'interaction-only',
          callback: (t: string) => handleToken(t),
          'expired-callback': () => handleToken(''),
          'error-callback': () => handleFailure(),
        });
      })
      .catch(() => { /* the 10-second timer shows W9 */ });
    return () => {
      cancelled = true;
      const api = getApi();
      if (api && widgetIdRef.current) api.remove(widgetIdRef.current);
      widgetIdRef.current = null;
    };
  }, [siteKey, attempt, handleToken, handleFailure]);

  useEffect(() => {
    if (resetSignal === 0) return;
    const api = getApi();
    if (api && widgetIdRef.current) api.reset(widgetIdRef.current);
  }, [resetSignal]);

  return (
    <div className="mt-4 space-y-2">
      <div ref={containerRef} data-testid="turnstile-widget" className="flex justify-center" />
      <div aria-live="polite">
        {notLoaded ? (
          <div role="alert" className="rounded-lg bg-amber-50 p-3 text-sm text-amber-800">
            <p>{W9_CHECK_NOT_LOADED}</p>
            <button type="button" onClick={() => setAttempt(a => a + 1)} className="mt-2 font-semibold underline">Try again</button>
          </div>
        ) : failed ? (
          <p role="alert" className="text-sm text-red-700">{W1_CHECK_FAILED}</p>
        ) : null}
      </div>
    </div>
  );
}
