'use client';
import { useEffect, useId, useState, type ReactNode } from 'react';
import type { AceSkillId } from '@/lib/ace/settings';
import type { BroadcastKind } from '@/lib/ace/registry';

/**
 * Shared "Draft with Ace" panel (#1641 F1–F9). The merchant types what they
 * want, Ace drafts it, and the draft is handed back to the screen it was
 * opened from. Nothing is saved here. Hidden when Ace is off for this shop.
 */
export const ACE_COPY = {
  heading: 'Tell Ace what you want',
  make: 'Make draft',
  cancel: 'Cancel',
  drafting: 'Ace is drafting…',
  startAgain: 'Start again',
  failed: "Ace couldn't make a draft this time. Try saying it another way, or fill the form yourself.",
  off: 'Ace drafts are switched off right now.',
  atLimit: "You've used this month's Ace drafts. They come back on the 1st, or upgrade for more.",
  upgrade: 'Upgrade',
  suggested: 'Suggested by Ace — check before saving',
  left: (left: number, limit: number) => `${left} of ${limit} Ace drafts left this month`,
} as const;

interface Allowance { used: number | null; limit: number }
type Status = { kind: 'idle' } | { kind: 'drafting' } | { kind: 'error'; message: string; atLimit?: boolean };

export function DraftWithAce({ businessId, skill, kind, buttonLabel, example, onDraft, frame }: {
  businessId: string;
  skill: AceSkillId;
  kind?: BroadcastKind;
  buttonLabel: string;
  example: string;
  onDraft: (draft: unknown) => void;
  /** Wraps the button or panel (e.g. a gallery card), so the wrapper is hidden too when Ace is off. */
  frame?: (content: ReactNode) => ReactNode;
}) {
  const [enabled, setEnabled] = useState(false);
  const [allowance, setAllowance] = useState<Allowance | null>(null);
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [status, setStatus] = useState<Status>({ kind: 'idle' });
  const fieldId = useId();
  const statusId = useId();

  useEffect(() => {
    let live = true;
    fetch(`/api/ace/draft?business_id=${encodeURIComponent(businessId)}&skill=${skill}`, { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : { enabled: false }))
      .then(body => { if (live) { setEnabled(body.enabled === true); setAllowance(body.allowance ?? null); } })
      .catch(() => { if (live) setEnabled(false); });
    return () => { live = false; };
  }, [businessId, skill]);

  if (!enabled) return null;
  const left = allowance && allowance.used !== null ? Math.max(allowance.limit - allowance.used, 0) : null;

  async function make() {
    if (!text.trim() || status.kind === 'drafting') return;
    setStatus({ kind: 'drafting' });
    try {
      const response = await fetch('/api/ace/draft', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ business_id: businessId, skill, text: text.trim(), ...(kind ? { kind } : {}) }),
      });
      const body = await response.json().catch(() => ({}));
      if (response.ok && body.draft) {
        if (body.allowance) setAllowance(body.allowance);
        setStatus({ kind: 'idle' });
        setOpen(false);
        setText('');
        onDraft(body.draft);
        return;
      }
      if (body.error === 'limit') { setStatus({ kind: 'error', message: ACE_COPY.atLimit, atLimit: true }); return; }
      if (body.error === 'ace_off') { setEnabled(false); return; }
      // The rate limiter's own message, as on every other screen.
      if (response.status === 429 && typeof body.error === 'string') { setStatus({ kind: 'error', message: body.error }); return; }
      setStatus({ kind: 'error', message: ACE_COPY.failed });
    } catch {
      setStatus({ kind: 'error', message: ACE_COPY.failed });
    }
  }

  const framed = (content: ReactNode) => <>{frame ? frame(content) : content}</>;
  if (!open) {
    return framed(<button type="button" onClick={() => setOpen(true)}
      className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-brand-200 bg-brand-50 px-4 py-2 text-sm font-semibold text-brand-700 hover:bg-brand-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand dark:border-brand-700 dark:bg-brand-900/30 dark:text-brand-200">
      <span aria-hidden="true">✨</span>{buttonLabel}
    </button>);
  }

  const drafting = status.kind === 'drafting';
  return framed(<div className="space-y-3 rounded-xl border border-brand-200 bg-brand-50/60 p-4 dark:border-brand-700 dark:bg-brand-900/20" aria-busy={drafting}>
    <label htmlFor={fieldId} className="block text-sm font-semibold text-gray-900 dark:text-gray-100">{ACE_COPY.heading}</label>
    <textarea id={fieldId} value={text} onChange={e => setText(e.target.value)} maxLength={1000} rows={3} disabled={drafting}
      placeholder={example} aria-describedby={statusId}
      className="w-full resize-none rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm text-gray-900 outline-none focus:border-brand dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100" />
    <div id={statusId} aria-live="polite" className="space-y-1 text-sm">
      {left !== null && allowance && <p className="text-gray-600 dark:text-gray-400">{ACE_COPY.left(left, allowance.limit)}</p>}
      {drafting && <p className="text-gray-700 dark:text-gray-300">{ACE_COPY.drafting}</p>}
      {status.kind === 'error' && <p role="alert" className="text-red-700 dark:text-red-300">{status.message}</p>}
    </div>
    <div className="flex flex-wrap gap-2">
      {status.kind === 'error' && status.atLimit
        ? <a href="/dashboard/billing" className="inline-flex min-h-11 items-center rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white hover:bg-brand-600">{ACE_COPY.upgrade}</a>
        : <button type="button" onClick={() => void make()} disabled={drafting || !text.trim()}
            className="min-h-11 rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white hover:bg-brand-600 disabled:opacity-40">{status.kind === 'error' ? ACE_COPY.startAgain : ACE_COPY.make}</button>}
      <button type="button" disabled={drafting} onClick={() => { setOpen(false); setStatus({ kind: 'idle' }); }}
        className="min-h-11 rounded-lg border border-gray-200 bg-white px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-200">{ACE_COPY.cancel}</button>
    </div>
  </div>);
}

/** The note shown above text Ace wrote. */
export function AceSuggestedNote() {
  return <p className="text-xs font-medium text-brand-700 dark:text-brand-300"><span aria-hidden="true">✨ </span>{ACE_COPY.suggested}</p>;
}
