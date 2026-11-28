'use client';

import { useCallback, useState, type ReactNode } from 'react';
import { SignInBotCheck, signinSiteKey } from './SignInBotCheck';

/**
 * Several sign-in bot checks for one button (#1175 F1, S5). A pass works
 * once, so a press that makes more than one checked call (sign-up: the
 * existing-account check, then the new account) needs one pass per call.
 * Each is a separate Turnstile check; most people see none of them.
 *
 * - `ready`: every pass is present.
 * - `take()`: returns the passes in order and asks for fresh ones.
 */
export function useBotPasses(count: number, enabled: boolean): {
  ready: boolean;
  take: () => string[];
  checks: ReactNode;
} {
  const [tokens, setTokens] = useState<string[]>([]);
  const [reset, setReset] = useState(0);
  const n = enabled ? count : 0;

  const setAt = useCallback((i: number, t: string) => {
    setTokens(prev => { const next = [...prev]; next[i] = t; return next; });
  }, []);

  const take = useCallback(() => {
    const out = Array.from({ length: n }, (_, i) => tokens[i] || '');
    setTokens([]);
    setReset(r => r + 1);
    return out;
  }, [n, tokens]);

  const ready = n === 0 || Array.from({ length: n }, (_, i) => !!tokens[i]).every(Boolean);
  const checks = n === 0 ? null : (
    <div className="space-y-2">
      {Array.from({ length: n }, (_, i) => (
        <SignInBotCheck key={i} siteKey={signinSiteKey()} onToken={t => setAt(i, t)} resetSignal={reset} />
      ))}
    </div>
  );
  return { ready, take, checks };
}
