'use client';

import { useEffect, useState } from 'react';
import { createClient } from '@/lib/supabase/client';
import { useSigninRouteMode } from '@/components/auth/useSigninRouteMode';
import { useBotPasses } from '@/components/auth/BotPasses';
import { noticeEmailFor } from '@/lib/security/notice-address';

/** What the owner gave to confirm it is them; sent to /api/dashboard/bank-account. */
export type BankChangeConfirmation =
  | { otpCode: string; challengeId: string }
  | { password: string; captchaToken?: string; forwardCaptchaToken?: string };

interface BankChangeConfirmModalProps {
  open: boolean;
  title: string;
  onClose: () => void;
  /** Makes the change on the server. Return an error message to keep the box open, or null when done. */
  submit: (confirmation: BankChangeConfirmation) => Promise<string | null>;
}

/**
 * Confirm a bank-transfer account change (Owner 2026-12-02): a WhatsApp code
 * to the account's confirmed phone is the main way, the current password the
 * alternative. Wording is reused from Settings > change password.
 */
export function BankChangeConfirmModal({ open, title, onClose, submit }: BankChangeConfirmModalProps) {
  const [confirmedPhone, setConfirmedPhone] = useState('');
  // The change email goes only to a real, confirmed address (same rule as the server).
  const [hasNoticeEmail, setHasNoticeEmail] = useState(false);
  const [usePassword, setUsePassword] = useState(false);
  const [password, setPassword] = useState('');
  const [otpCode, setOtpCode] = useState('');
  const [challengeId, setChallengeId] = useState('');
  const [codeSentNote, setCodeSentNote] = useState('');
  const [sendingCode, setSendingCode] = useState(false);
  const [error, setError] = useState('');
  const [verifying, setVerifying] = useState(false);
  // #1175: in route mode the code request and the password check each need a bot pass.
  const { routeMode, forwardCaptcha } = useSigninRouteMode();
  const passes = useBotPasses(forwardCaptcha ? 2 : 1, open && routeMode === true);

  useEffect(() => {
    if (!open) return;
    let active = true;
    // If the lookup fails, the box simply offers the password.
    Promise.resolve().then(() => createClient().auth.getUser()).then(({ data }) => {
      const digits = (data?.user?.phone || '').replace(/\D/g, '');
      if (!active) return;
      setConfirmedPhone(digits && data?.user?.phone_confirmed_at ? `+${digits}` : '');
      setHasNoticeEmail(!!noticeEmailFor(data?.user));
    }).catch(() => {});
    return () => { active = false; };
  }, [open]);

  if (!open) return null;

  const usingCode = !!confirmedPhone && !usePassword;

  const reset = () => {
    setPassword(''); setOtpCode(''); setChallengeId(''); setCodeSentNote(''); setError(''); setUsePassword(false);
  };
  const close = () => { reset(); onClose(); };

  const sendCode = async () => {
    setError(''); setCodeSentNote('');
    setSendingCode(true);
    try {
      const [captchaToken] = routeMode ? passes.take() : [];
      const res = await fetch('/api/auth/otp/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(captchaToken ? { phone: confirmedPhone, captchaToken } : { phone: confirmedPhone }),
      });
      const result = await res.json().catch(() => ({}));
      if (!res.ok || !result.pin_id) {
        setError(result.message || result.error || "We couldn't send a code. Please try again.");
      } else {
        setChallengeId(result.pin_id);
        setCodeSentNote(`Code sent to WhatsApp •••• ${confirmedPhone.slice(-4)}.`);
      }
    } catch {
      setError("We couldn't send a code. Please try again.");
    } finally {
      setSendingCode(false);
    }
  };

  const confirm = async () => {
    setError('');
    let confirmation: BankChangeConfirmation;
    if (usingCode) {
      if (!challengeId) { setError('Tap "Send code" first.'); return; }
      if (otpCode.length !== 6) { setError('Enter the 6-digit code from WhatsApp.'); return; }
      confirmation = { otpCode, challengeId };
    } else {
      if (!password.trim()) { setError('Please enter your password.'); return; }
      const [captchaToken, forwardCaptchaToken] = routeMode ? passes.take() : [];
      confirmation = {
        password,
        ...(captchaToken ? { captchaToken } : {}),
        ...(forwardCaptchaToken ? { forwardCaptchaToken } : {}),
      };
    }
    setVerifying(true);
    try {
      const serverError = await submit(confirmation);
      if (serverError) { setError(serverError); return; }
      close();
    } finally {
      setVerifying(false);
    }
  };

  const confirmDisabled = verifying || (usingCode
    ? otpCode.length !== 6
    : !password.trim() || routeMode === null || !passes.ready);

  return (
    <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/50 backdrop-blur-sm" role="dialog" aria-modal="true" aria-labelledby="bank-confirm-title" onKeyDown={(e) => { if (e.key === 'Escape') close(); }}>
      <div className="mx-4 w-full max-w-md rounded-2xl bg-white p-6 shadow-2xl dark:bg-gray-800">
        <h2 id="bank-confirm-title" className="text-lg font-semibold text-gray-900 dark:text-white">{title}</h2>
        <p className="mt-2 text-sm text-gray-600 dark:text-gray-300">
          {confirmedPhone
            ? "Customers pay into this account. To confirm it's you, use a WhatsApp code or your current password."
            : 'Customers pay into this account. Enter your password to confirm.'}
          {/* Owner 2026-12-02: only promise the email when one will be sent. */}
          {hasNoticeEmail && " We'll email you about this change."}
        </p>

        <div className="mt-4">
          {usingCode ? (
            <>
              <label htmlFor="bank-confirm-code" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">WhatsApp code</label>
              <div className="flex gap-2">
                <input
                  id="bank-confirm-code"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  value={otpCode}
                  onChange={(e) => { setOtpCode(e.target.value.replace(/\D/g, '').slice(0, 6)); setError(''); }}
                  placeholder="Enter the 6-digit code"
                  className="w-full rounded-lg border border-gray-200 px-3 py-2 text-sm outline-none focus:border-brand focus:ring-1 focus:ring-brand dark:border-gray-600 dark:bg-gray-700 dark:text-white"
                />
                <button
                  type="button"
                  onClick={sendCode}
                  disabled={sendingCode || routeMode === null || !passes.ready}
                  className="shrink-0 rounded-lg border border-gray-300 px-3 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50 dark:border-gray-600 dark:text-gray-300"
                >
                  {sendingCode ? 'Sending...' : challengeId ? 'Send again' : 'Send code'}
                </button>
              </div>
              {codeSentNote && <p className="mt-1 text-xs text-gray-500">{codeSentNote}</p>}
              <button
                type="button"
                onClick={() => { setUsePassword(true); setOtpCode(''); setError(''); }}
                className="mt-1 text-xs font-medium text-brand hover:underline"
              >
                Use my current password instead
              </button>
            </>
          ) : (
            <>
              <label htmlFor="bank-confirm-password" className="mb-1 block text-sm font-medium text-gray-700 dark:text-gray-300">Current Password</label>
              <input
                id="bank-confirm-password"
                type="password"
                value={password}
                onChange={(e) => { setPassword(e.target.value); setError(''); }}
                onKeyDown={(e) => { if (e.key === 'Enter' && !confirmDisabled) confirm(); }}
                placeholder="Enter your password"
                className="w-full rounded-lg border border-gray-200 px-3 py-2 text-sm outline-none focus:border-brand focus:ring-1 focus:ring-brand dark:border-gray-600 dark:bg-gray-700 dark:text-white"
                autoFocus
              />
              {confirmedPhone && (
                <button
                  type="button"
                  onClick={() => { setUsePassword(false); setPassword(''); setError(''); }}
                  className="mt-1 text-xs font-medium text-brand hover:underline"
                >
                  Use a WhatsApp code instead
                </button>
              )}
            </>
          )}
        </div>

        {routeMode && <div className="mt-4">{passes.checks}</div>}

        {error && <p role="alert" className="mt-3 text-sm text-red-600 dark:text-red-400">{error}</p>}

        <div className="mt-6 flex gap-3">
          <button
            onClick={confirm}
            disabled={confirmDisabled}
            className="flex-1 rounded-lg bg-brand px-4 py-2.5 text-sm font-semibold text-white hover:bg-brand-600 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            {verifying ? 'Verifying...' : 'Confirm'}
          </button>
          <button
            onClick={close}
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
