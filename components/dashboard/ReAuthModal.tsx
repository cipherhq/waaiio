'use client';

import { useState } from 'react';
import { createClient } from '@/lib/supabase/client';
import { useSigninRouteMode } from '@/components/auth/useSigninRouteMode';
import { useBotPasses } from '@/components/auth/BotPasses';

interface ReAuthModalProps {
  open: boolean;
  title?: string;
  description?: string;
  onConfirm: () => void | Promise<void>;
  onClose: () => void;
  /**
   * When set, the password (and, in route mode, the bot passes) is sent to
   * this server action, which checks it and makes the change. Return an
   * error message to keep the modal open, or null on success.
   */
  verifyOnServer?: (password: string, passes: { captchaToken?: string; forwardCaptchaToken?: string }) => Promise<string | null>;
}

export function ReAuthModal({ open, title, description, onConfirm, onClose, verifyOnServer }: ReAuthModalProps) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [verifying, setVerifying] = useState(false);
  // #1175 F4: in route mode the re-check goes through Waaiio's sign-in route
  // (bot check, pause, count) and sets no new session, so the current session
  // and its two-step level stay as they are (S9).
  const { routeMode, forwardCaptcha } = useSigninRouteMode();
  const passes = useBotPasses(forwardCaptcha ? 2 : 1, open && routeMode === true);

  if (!open) return null;

  const verifyThroughRoute = async (): Promise<boolean> => {
    const [captchaToken, forwardCaptchaToken] = passes.take();
    const res = await fetch('/api/auth/sign-in', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'recheck', password, captchaToken, forwardCaptchaToken: forwardCaptchaToken || undefined }),
    });
    if (res.ok) return true;
    const data = await res.json().catch(() => ({})) as { message?: string };
    setError(data.message || 'Something went wrong. Please try again.');
    return false;
  };

  const handleVerify = async () => {
    setError('');
    if (!password.trim()) {
      setError('Please enter your password.');
      return;
    }
    setVerifying(true);
    try {
      if (verifyOnServer) {
        const [captchaToken, forwardCaptchaToken] = routeMode ? passes.take() : [];
        const serverError = await verifyOnServer(password, {
          captchaToken: captchaToken || undefined,
          forwardCaptchaToken: forwardCaptchaToken || undefined,
        });
        if (serverError) { setError(serverError); setVerifying(false); return; }
        setPassword('');
        onClose();
        return;
      }
      if (routeMode) {
        if (!(await verifyThroughRoute())) { setVerifying(false); return; }
        await onConfirm();
        setPassword('');
        onClose();
        return;
      }
      const supabase = createClient();
      const { data: { user } } = await supabase.auth.getUser();
      if (!user?.email) {
        setError('Unable to verify your identity. Please try again.');
        setVerifying(false);
        return;
      }
      const { error: signInError } = await supabase.auth.signInWithPassword({
        email: user.email,
        password,
      });
      if (signInError) {
        setError('Incorrect password. Please try again.');
        setVerifying(false);
        return;
      }
      // Password verified — execute the action
      await onConfirm();
      setPassword('');
      onClose();
    } catch {
      setError('Something went wrong. Please try again.');
    } finally {
      setVerifying(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/50 backdrop-blur-sm" role="dialog" aria-modal="true" aria-labelledby="reauth-modal-title" onKeyDown={(e) => { if (e.key === 'Escape') onClose(); }}>
      <div className="mx-4 w-full max-w-md rounded-2xl bg-white p-6 shadow-2xl dark:bg-gray-800">
        <h2 id="reauth-modal-title" className="text-lg font-semibold text-gray-900 dark:text-white">
          {title || 'Confirm Your Identity'}
        </h2>
        <p className="mt-2 text-sm text-gray-600 dark:text-gray-300">
          {description || 'Please enter your password to continue with this action.'}
        </p>

        <div className="mt-4">
          <label className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">
            Current Password
          </label>
          <input
            type="password"
            value={password}
            onChange={(e) => { setPassword(e.target.value); setError(''); }}
            onKeyDown={(e) => { if (e.key === 'Enter' && routeMode !== null && passes.ready) handleVerify(); }}
            placeholder="Enter your password"
            className="w-full rounded-lg border border-gray-200 px-3 py-2 text-sm outline-none focus:border-brand focus:ring-1 focus:ring-brand dark:border-gray-600 dark:bg-gray-700 dark:text-white"
            autoFocus
          />
        </div>

        {routeMode && <div className="mt-4">{passes.checks}</div>}

        {error && (
          <p role="alert" className="mt-3 text-sm text-red-600 dark:text-red-400">{error}</p>
        )}

        <div className="mt-6 flex gap-3">
          <button
            onClick={handleVerify}
            disabled={verifying || !password.trim() || routeMode === null || !passes.ready}
            className="flex-1 rounded-lg bg-brand px-4 py-2.5 text-sm font-semibold text-white hover:bg-brand-600 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            {verifying ? 'Verifying...' : 'Confirm'}
          </button>
          <button
            onClick={() => { setPassword(''); setError(''); onClose(); }}
            disabled={verifying}
            className="flex-1 rounded-lg border border-gray-300 px-4 py-2.5 text-sm font-medium text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-700 transition-colors"
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}
