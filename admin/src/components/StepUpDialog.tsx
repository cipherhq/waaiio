/**
 * Step-up MFA verification dialog for sensitive admin operations.
 *
 * Shows what operation is being authorized and prompts for a TOTP code,
 * or (method="passkey") for a passkey tap.
 * Used by admin pages for payouts, provider config, team, impersonation,
 * and refunds.
 */

import { useEffect, useId, useRef, useState } from 'react';

interface StepUpDialogProps {
  open: boolean;
  description: string;
  error: string;
  loading: boolean;
  onSubmit: (code: string) => void;
  onCancel: () => void;
  /** From useStepUp state: the server chose a passkey tap for this operation. */
  method?: 'totp' | 'passkey';
}

export function StepUpDialog(props: StepUpDialogProps) {
  // Unmounting the form on close discards the authenticator code.
  return props.open ? <StepUpDialogForm {...props} /> : null;
}

function StepUpDialogForm({ description, error, loading, onSubmit, onCancel, method = 'totp' }: StepUpDialogProps) {
  const [code, setCode] = useState('');
  const titleId = useId();
  const descriptionId = useId();
  const codeId = useId();
  const dialog = useRef<HTMLDivElement>(null);
  const codeInput = useRef<HTMLInputElement>(null);
  const authorize = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const previous = document.activeElement;
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected && !previous.matches(':disabled')) previous.focus();
    };
  }, []);

  useEffect(() => {
    if (loading) dialog.current?.focus();
    else (method === 'passkey' ? authorize.current : codeInput.current)?.focus();
  }, [loading, method]);

  function handleKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape' && !loading) {
      event.preventDefault();
      onCancel();
    }
    if (event.key !== 'Tab') return;
    const controls = Array.from(dialog.current?.querySelectorAll<HTMLElement>('input:not(:disabled), button:not(:disabled)') ?? []);
    const first = controls[0];
    const last = controls[controls.length - 1];
    if (!first) { event.preventDefault(); dialog.current?.focus(); return; }
    if (document.activeElement === dialog.current) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
    } else if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (method === 'passkey') {
      onSubmit('');
      return;
    }
    if (code.length === 6) {
      onSubmit(code);
      setCode('');
    }
  }

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40">
      <div ref={dialog} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby={titleId} aria-describedby={descriptionId} onKeyDown={handleKeyDown} className="w-full max-w-sm rounded-2xl border border-gray-200 bg-white p-6 shadow-xl dark:bg-gray-900 dark:border-gray-700">
        <div className="text-center mb-4">
          <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-purple-100 dark:bg-purple-900">
            <svg className="h-6 w-6 text-purple-600 dark:text-purple-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z" />
            </svg>
          </div>
          <h3 id={titleId} className="text-lg font-semibold text-gray-900 dark:text-white">Confirm operation</h3>
          <p id={descriptionId} className="mt-1 text-sm text-gray-500 dark:text-gray-400">{description}</p>
        </div>

        {error && (
          <div role="alert" className="mb-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700 dark:bg-red-900/20 dark:border-red-800 dark:text-red-400">
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit}>
          {method === 'passkey' ? (
            <p className="text-sm text-gray-700 dark:text-gray-300">
              Tap your passkey to confirm this operation.
            </p>
          ) : (<>
          <label htmlFor={codeId} className="block text-sm font-medium text-gray-700 dark:text-gray-300">
            Enter your authenticator code
          </label>
          <input
            ref={codeInput}
            id={codeId}
            type="text"
            inputMode="numeric"
            maxLength={6}
            value={code}
            onChange={e => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
            required
            disabled={loading}
            className="mt-1 w-full rounded-lg border border-gray-300 px-3 py-2.5 text-center text-lg tracking-[0.3em] font-mono text-gray-900 focus:border-purple-500 focus:outline-none focus:ring-1 focus:ring-purple-500 disabled:opacity-50 dark:bg-gray-800 dark:border-gray-600 dark:text-white"
            placeholder="000000"
          />
          </>)}

          <div className="mt-4 flex gap-3">
            <button
              type="button"
              onClick={onCancel}
              disabled={loading}
              className="flex-1 rounded-xl border border-gray-300 px-4 py-2.5 text-sm font-medium text-gray-700 transition hover:bg-gray-50 disabled:opacity-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-800"
            >
              Cancel
            </button>
            <button
              ref={authorize}
              type="submit"
              disabled={loading || (method !== 'passkey' && code.length !== 6)}
              className="flex-1 rounded-xl bg-purple-600 px-4 py-2.5 text-sm font-bold text-white transition hover:bg-purple-700 disabled:opacity-50"
            >
              {loading ? 'Verifying...' : method === 'passkey' ? 'Use passkey' : 'Authorize'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
