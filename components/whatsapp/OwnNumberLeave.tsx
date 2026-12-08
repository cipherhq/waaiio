'use client';

import { useState } from 'react';
import { LEAVE_WORDS } from '@/lib/own-number-setup-words';
import { OwnNumberCodeStep } from '@/components/whatsapp/OwnNumberCodeStep';

const FAILED = 'Something went wrong. Please try again.';

interface Summary { channel_id: string; number: string; recipients: number; shared_available: boolean }
type Stage =
  | { at: 'closed' }
  | { at: 'loading' }
  | { at: 'screen'; summary: Summary }
  | { at: 'code'; summary: Summary; tries: number }
  | { at: 'leaving'; summary: Summary }
  /** Refused for a reason a new code cannot fix: the message stays, with no way on. */
  | { at: 'refused'; summary: Summary }
  | { at: 'done'; transfers: number };

/** Only these refusals can be fixed with another code; 'failed' may also hide a leave whose answer was lost. */
const NEW_CODE = new Set(['step_up_invalid', 'session_ended', 'failed']);

const errorText = (data: unknown) => (typeof (data as { error?: unknown })?.error === 'string' ? (data as { error: string }).error : FAILED);

/**
 * S7: the owner leaves their own number (words W1–W8, Owner-approved 2026-12-08). Leave → what changes → the emailed
 * code → done. The server decides everything again; this only shows its answers.
 * `onLeft(transfers)`: it left. `onUnsure()`: the answer was lost or unknown, so the card reads its state again.
 */
export function OwnNumberLeave({ businessId, onLeft, onUnsure }: {
  businessId: string; onLeft?: (transfers: number) => void; onUnsure?: () => void;
}) {
  const [stage, setStage] = useState<Stage>({ at: 'closed' });
  const [error, setError] = useState<string | null>(null);

  async function open() {
    setError(null);
    setStage({ at: 'loading' });
    try {
      const res = await fetch(`/api/whatsapp/own-number-leave?business_id=${encodeURIComponent(businessId)}`, { cache: 'no-store' });
      const data = await res.json();
      if (!res.ok) { setError(errorText(data)); setStage({ at: 'closed' }); return; }
      setStage({ at: 'screen', summary: data });
    } catch {
      setError(FAILED);
      setStage({ at: 'closed' });
    }
  }

  async function leave(summary: Summary, stepUpId: string, tries: number) {
    setError(null);
    setStage({ at: 'leaving', summary });
    try {
      const res = await fetch('/api/whatsapp/own-number-leave', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ business_id: businessId, channel_id: summary.channel_id, step_up_id: stepUpId }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok) {
        const transfers = Number(data?.transfers) || 0;
        setStage({ at: 'done', transfers });
        onLeft?.(transfers);
        return;
      }
      setError(errorText(data));
      const code = typeof data?.code === 'string' ? data.code : 'failed';
      if (code === 'failed') onUnsure?.();
      if (!NEW_CODE.has(code)) { setStage({ at: 'refused', summary }); return; }
    } catch {
      setError(FAILED);
      onUnsure?.();
    }
    // A used or refused code cannot be used again: a new code step.
    setStage({ at: 'code', summary, tries: tries + 1 });
  }

  const alert = error && <p role="alert" className="mt-3 break-words text-sm text-red-600 dark:text-red-400">{error}</p>;

  if (stage.at === 'done') {
    return (
      <div role="status" className="mt-3 space-y-2 text-sm text-gray-700 dark:text-gray-300">
        <p>{LEAVE_WORDS.done}</p>
        {stage.transfers > 0 && <p>{LEAVE_WORDS.transfers(stage.transfers)}</p>}
      </div>
    );
  }
  if (stage.at === 'closed' || stage.at === 'loading') {
    return (
      <>
        <button type="button" onClick={open} disabled={stage.at === 'loading'}
          className="mt-3 ml-2 inline-block rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50">
          {LEAVE_WORDS.button}
        </button>
        {alert}
      </>
    );
  }

  const { summary } = stage;
  return (
    <section aria-labelledby="own-number-leave-title" className="mt-4 space-y-3 rounded-lg border border-gray-200 p-4 dark:border-gray-700">
      <h3 id="own-number-leave-title" className="text-sm font-semibold text-gray-900 dark:text-white">{LEAVE_WORDS.title}</h3>
      <p className="text-sm text-gray-600 dark:text-gray-300">{LEAVE_WORDS.what(summary.number)}</p>
      {summary.recipients > 0 && <p className="text-sm text-gray-600 dark:text-gray-300">{LEAVE_WORDS.broadcast(summary.recipients)}</p>}
      <p className="text-sm text-gray-600 dark:text-gray-300">{LEAVE_WORDS.meta(summary.number)}</p>
      {!summary.shared_available ? (
        <p role="alert" className="text-sm text-red-600 dark:text-red-400">{LEAVE_WORDS.noShared}</p>
      ) : stage.at === 'screen' ? (
        <button type="button" onClick={() => setStage({ at: 'code', summary, tries: 0 })}
          className="w-full rounded-lg bg-red-600 px-4 py-2.5 text-sm font-medium text-white hover:bg-red-700">
          {LEAVE_WORDS.confirm}
        </button>
      ) : stage.at === 'code' ? (
        <OwnNumberCodeStep
          key={`${summary.channel_id}-${stage.tries}`}
          businessId={businessId} action="leave" targetId={summary.channel_id}
          onConfirmed={stepUpId => { void leave(summary, stepUpId, stage.tries); }}
        />
      ) : null}
      {alert}
    </section>
  );
}
