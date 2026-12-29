'use client';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { AceSkillId } from '@/lib/ace/settings';
import type { BroadcastKind } from '@/lib/ace/registry';

/**
 * Shared "Draft with Ace" panel (#1641 F1–F9). The merchant types what they
 * want, Ace drafts it, and the draft is handed back to the screen it was
 * opened from. Nothing is saved here. Hidden when Ace is off for this shop on
 * page load; a draft refused as switched off says so (F10).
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
type Status =
  | { kind: 'idle' }
  | { kind: 'drafting' }
  | { kind: 'error'; message: string }
  | { kind: 'limit' }
  | { kind: 'off' };

export function DraftWithAce({ businessId, skill, kind, buttonLabel, example, onDraft, onStartAgain, frame }: {
  businessId: string;
  skill: AceSkillId;
  kind?: BroadcastKind;
  buttonLabel: string;
  example: string;
  onDraft: (draft: unknown) => void;
  /** F6: clears the fields Ace filled on the page. When given, "Start again" shows after a draft. */
  onStartAgain?: () => void;
  /** Wraps the button or panel (e.g. a gallery card), so the wrapper is hidden too when Ace is off. */
  frame?: (content: ReactNode) => ReactNode;
}) {
  const [enabled, setEnabled] = useState(false);
  const [allowance, setAllowance] = useState<Allowance | null>(null);
  const [open, setOpen] = useState(false);
  const [drafted, setDrafted] = useState(false);
  const [text, setText] = useState('');
  const [status, setStatus] = useState<Status>({ kind: 'idle' });
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const openerRef = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  const fieldId = useId();
  const exampleId = useId();
  const statusId = useId();

  useEffect(() => {
    let live = true;
    fetch(`/api/ace/draft?business_id=${encodeURIComponent(businessId)}&skill=${skill}`, { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : { enabled: false }))
      .then(body => { if (live) { setEnabled(body.enabled === true); setAllowance(body.allowance ?? null); } })
      .catch(() => { if (live) setEnabled(false); });
    return () => { live = false; };
  }, [businessId, skill]);

  // Focus moves into the box when it opens, and back to the button when it closes.
  useEffect(() => {
    if (open) fieldRef.current?.focus();
    else if (returnFocus.current) { returnFocus.current = false; openerRef.current?.focus(); }
  }, [open]);

  if (!enabled) return null;
  const left = allowance && allowance.used !== null ? Math.max(allowance.limit - allowance.used, 0) : null;
  // F5 / Q4-C: at 0 the Make draft button is replaced by the at-limit message and Upgrade.
  const atLimit = status.kind === 'limit' || left === 0;

  async function make() {
    if (!text.trim() || status.kind === 'drafting' || atLimit) return;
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
        returnFocus.current = true;
        setOpen(false);
        setText('');
        setDrafted(true);
        onDraft(body.draft);
        return;
      }
      if (body.error === 'limit') { setStatus({ kind: 'limit' }); return; }
      if (body.error === 'ace_off') { setStatus({ kind: 'off' }); return; }
      // The rate limiter's own message, as on every other screen.
      if (response.status === 429 && typeof body.error === 'string') { setStatus({ kind: 'error', message: body.error }); return; }
      setStatus({ kind: 'error', message: ACE_COPY.failed });
    } catch {
      setStatus({ kind: 'error', message: ACE_COPY.failed });
    }
  }

  function close() {
    returnFocus.current = true;
    setOpen(false);
    if (status.kind !== 'off' && status.kind !== 'limit') setStatus({ kind: 'idle' });
  }

  const framed = (content: ReactNode) => <>{frame ? frame(content) : content}</>;
  const secondary = 'min-h-11 rounded-lg border border-gray-200 bg-white px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-200';
  if (!open) {
    return framed(<div className="flex flex-wrap items-center gap-2">
      <button ref={openerRef} type="button" onClick={() => setOpen(true)}
        className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-brand-200 bg-brand-50 px-4 py-2 text-sm font-semibold text-brand-700 hover:bg-brand-100 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand dark:border-brand-700 dark:bg-brand-900/30 dark:text-brand-200">
        <span aria-hidden="true">✨</span>{buttonLabel}
      </button>
      {drafted && onStartAgain && <button type="button" className={secondary}
        onClick={() => { setDrafted(false); onStartAgain(); }}>{ACE_COPY.startAgain}</button>}
    </div>);
  }

  const drafting = status.kind === 'drafting';
  const off = status.kind === 'off';
  return framed(<div className="space-y-3 rounded-xl border border-brand-200 bg-brand-50/60 p-4 dark:border-brand-700 dark:bg-brand-900/20" aria-busy={drafting}>
    <label htmlFor={fieldId} className="block text-sm font-semibold text-gray-900 dark:text-gray-100">{ACE_COPY.heading}</label>
    <textarea ref={fieldRef} id={fieldId} value={text} onChange={e => setText(e.target.value)} maxLength={1000} rows={3}
      disabled={drafting || off || atLimit} aria-describedby={`${exampleId} ${statusId}`}
      className="w-full resize-none rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm text-gray-900 outline-none focus:border-brand dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100" />
    <p id={exampleId} className="text-xs italic text-gray-500 dark:text-gray-400">“{example}”</p>
    <div id={statusId} aria-live="polite" className="space-y-1 text-sm">
      {left !== null && allowance && !off && <p className="text-gray-600 dark:text-gray-400">{ACE_COPY.left(left, allowance.limit)}</p>}
      {drafting && <p className="text-gray-700 dark:text-gray-300">{ACE_COPY.drafting}</p>}
      {off && <p role="alert" className="text-red-700 dark:text-red-300">{ACE_COPY.off}</p>}
      {!off && atLimit && <p role="alert" className="text-red-700 dark:text-red-300">{ACE_COPY.atLimit}</p>}
      {status.kind === 'error' && <p role="alert" className="text-red-700 dark:text-red-300">{status.message}</p>}
    </div>
    <div className="flex flex-wrap gap-2">
      {off ? null : atLimit
        ? <a href="/dashboard/billing" className="inline-flex min-h-11 items-center rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white hover:bg-brand-600">{ACE_COPY.upgrade}</a>
        : <button type="button" onClick={() => void make()} disabled={drafting || !text.trim()}
            className="min-h-11 rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white hover:bg-brand-600 disabled:opacity-40">{ACE_COPY.make}</button>}
      <button type="button" disabled={drafting} onClick={close} className={secondary}>{ACE_COPY.cancel}</button>
    </div>
  </div>);
}

/** The note shown above text Ace wrote. */
export function AceSuggestedNote() {
  return <p className="text-xs font-medium text-brand-700 dark:text-brand-300"><span aria-hidden="true">✨ </span>{ACE_COPY.suggested}</p>;
}
