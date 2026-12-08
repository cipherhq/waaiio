'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { CHANGE_WORDS } from '@/lib/own-number-setup-words';
import { NumberChangeProof } from '@/components/whatsapp/NumberChangeProof';
import { OwnNumberCodeStep } from '@/components/whatsapp/OwnNumberCodeStep';

const FAILED = 'Something went wrong. Please try again.';
const CONNECT_CHANGE = '/dashboard/whatsapp/connect?change=1';
/** Only these refusals can be fixed with another code; 'failed' may also hide a change whose answer was lost. */
const NEW_CODE = new Set(['step_up_invalid', 'session_ended', 'failed']);

type Stage =
  | { at: 'reading' }
  /** No change is open: the button that starts one. */
  | { at: 'none' }
  /** A change is open: wait for its message (S8 words). */
  | { at: 'proof' }
  | { at: 'code'; attemptId: string; tries: number }
  | { at: 'changing'; attemptId: string; tries: number }
  /** Refused for a reason a new code cannot fix: the message stays, with no way on. */
  | { at: 'refused' }
  | { at: 'done'; number: string };

const errorText = (data: unknown) => (typeof (data as { error?: unknown })?.error === 'string' ? (data as { error: string }).error : FAILED);

/**
 * S7c: the owner changes the shop's own number. "Use a different number" opens the Facebook sign-in in change mode
 * (connect page); the new number then waits for a message to it (NumberChangeProof, S8 words), then the emailed
 * code makes the change, and "+{number} is connected." (S8 text 6). The server decides everything again.
 * `canStart`: the shop may change to another own number (the status answer `change`). `onChanged`: read the card again.
 */
export function OwnNumberChange({ businessId, canStart, onChanged }: { businessId: string; canStart: boolean; onChanged: () => void }) {
  const [stage, setStage] = useState<Stage>({ at: 'reading' });
  const [error, setError] = useState<string | null>(null);

  // Is a change open? The proof screen reads it again every 10 seconds by itself.
  useEffect(() => {
    let current = true;
    void fetch('/api/whatsapp/number-change', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ business_id: businessId }),
    })
      .then(async res => (res.ok ? (await res.json())?.state : null))
      .catch(() => null)
      .then(state => { if (current) setStage(typeof state === 'string' && state !== 'none' ? { at: 'proof' } : { at: 'none' }); });
    return () => { current = false; };
  }, [businessId]);

  async function change(attemptId: string, stepUpId: string, tries: number) {
    setError(null);
    setStage({ at: 'changing', attemptId, tries });
    try {
      const res = await fetch('/api/whatsapp/own-number-change', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ step: 'finish', business_id: businessId, attempt_id: attemptId, step_up_id: stepUpId }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && typeof data?.number === 'string') { setStage({ at: 'done', number: data.number }); onChanged(); return; }
      setError(errorText(data));
      const code = typeof data?.code === 'string' ? data.code : 'failed';
      if (code === 'failed') onChanged();
      if (!NEW_CODE.has(code)) { setStage({ at: 'refused' }); return; }
    } catch {
      setError(FAILED);
      onChanged();
    }
    // A used or refused code cannot be used again: a new code step.
    setStage({ at: 'code', attemptId, tries: tries + 1 });
  }

  async function cancel(attemptId?: string): Promise<boolean> {
    // The proof screen does not know the attempt until it is ready; the server finds the open one.
    const id = attemptId ?? await openAttempt(businessId);
    if (!id) return false;
    const res = await fetch('/api/whatsapp/own-number-change', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ step: 'cancel', business_id: businessId, attempt_id: id }),
    });
    return res.ok && (await res.json())?.cancelled === true;
  }

  const alert = error && <p role="alert" className="mt-3 break-words text-sm text-red-600 dark:text-red-400">{error}</p>;

  if (stage.at === 'reading') return null;
  if (stage.at === 'none') {
    return canStart ? (
      <Link href={CONNECT_CHANGE} className="mt-3 ml-2 inline-block rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50">
        {CHANGE_WORDS.button}
      </Link>
    ) : null;
  }
  if (stage.at === 'done') {
    return <p role="status" className="mt-3 text-sm text-gray-700 dark:text-gray-300">{stage.number} is connected.</p>;
  }
  return (
    <div className="mt-4 space-y-3">
      {stage.at === 'proof' && (
        <NumberChangeProof
          key={businessId}
          businessId={businessId}
          onReady={attemptId => setStage({ at: 'code', attemptId, tries: 0 })}
          onGone={() => setStage({ at: 'none' })}
          onStartAgain={() => { window.location.href = CONNECT_CHANGE; }}
          onCancel={() => cancel()}
        />
      )}
      {stage.at === 'code' && (
        <OwnNumberCodeStep
          key={`${stage.attemptId}-${stage.tries}`}
          businessId={businessId} action="change" targetId={stage.attemptId}
          onConfirmed={stepUpId => { void change(stage.attemptId, stepUpId, stage.tries); }}
        />
      )}
      {alert}
    </div>
  );
}

/** The open change's attempt id, read from the change route. Null when there is none. */
async function openAttempt(businessId: string): Promise<string | null> {
  const res = await fetch('/api/whatsapp/number-change', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ business_id: businessId }),
  });
  const data = await res.json().catch(() => null);
  return res.ok && typeof data?.attemptId === 'string' ? data.attemptId : null;
}
