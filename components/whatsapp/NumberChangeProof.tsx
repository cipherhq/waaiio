'use client';

import { useEffect, useRef, useState } from 'react';
import type { NumberChange } from '@/lib/channels/number-change-proof';

const FAILED = 'Something went wrong. Please try again.';
const EVERY_MS = 10_000;

interface Props {
  businessId: string;
  /** The new number works here: next, the code for this attempt. */
  onReady: (attemptId: string) => void;
  /** Nothing is waiting (any more), for example because the number was already changed. */
  onGone: () => void;
  onStartAgain: () => void;
  /** Gives the change up on the server; true when it did. */
  onCancel: () => Promise<boolean>;
}

/** Own number: waits until a message reaches the new number. Opening it again carries on. Give it a `key` of the shop. */
export function NumberChangeProof({ businessId, onReady, onGone, onStartAgain, onCancel }: Props) {
  const [change, setChange] = useState<NumberChange | null>(null);
  const [cancelled, setCancelled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The number this page saw waiting. If the shop then has it, the change was made and only the answer was lost. */
  const awaited = useRef<string | null>(null);
  const callbacks = useRef({ onReady, onGone });
  callbacks.current = { onReady, onGone };

  useEffect(() => {
    if (cancelled) return;
    let over = false;
    let timer: ReturnType<typeof setTimeout>;
    async function look() {
      let again = true;
      try {
        const res = await fetch('/api/whatsapp/number-change', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ business_id: businessId }),
        });
        const data = await res.json();
        if (over) return;
        setError(res.ok ? null : typeof data.error === 'string' ? data.error : FAILED);
        if (res.ok) {
          const now = data as NumberChange;
          setChange(now);
          if (now.state !== 'none') awaited.current = now.number;
          again = now.state === 'waiting' || now.state === 'preparing';
          if (now.state === 'ready') callbacks.current.onReady(now.attemptId);
          if (now.state === 'none' && !awaited.current) callbacks.current.onGone();
        }
      } catch {
        if (!over) setError(FAILED);
      }
      if (again && !over) timer = setTimeout(look, EVERY_MS);
    }
    look();
    return () => { over = true; clearTimeout(timer); };
  }, [businessId, cancelled]);

  async function cancel() {
    setBusy(true);
    setError(null);
    try {
      if (await onCancel()) setCancelled(true);
      else setError(FAILED);
    } catch {
      setError(FAILED);
    } finally {
      setBusy(false);
    }
  }

  const waiting = change?.state === 'waiting' || change?.state === 'preparing';
  const connected = change?.state === 'none' && change.connected === awaited.current ? awaited.current : null;
  const ended = change?.state === 'ended' || (change?.state === 'none' && awaited.current && !connected);
  const small = 'text-sm text-gray-600 dark:text-gray-300';
  return (
    <div className="rounded-lg border border-gray-200 bg-white p-4 space-y-3 dark:border-gray-700 dark:bg-gray-800">
      <div role="status" className="space-y-2">
        {cancelled ? <p className={small}>You cancelled the change. Your number stays the same.</p>
          : change?.state === 'preparing' ? <p className={small}>Getting the new number ready.</p>
          : change?.state === 'waiting' ? (
            <>
              <p className="text-sm font-medium text-gray-900 dark:text-white">Message +{change.number} from another phone.</p>
              {change.returning === false && <p className={small}>The person who sent it won’t get a reply.</p>}
              <p className={small}>Waiting for the message. You have until {new Date(change.endsAt).toLocaleString()}.</p>
            </>
          )
          : change?.state === 'ready' ? <p className={small}>We got the message on +{change.number}.</p>
          : connected ? <p className={small}>+{connected} is connected.</p>
          : ended ? <p className={small}>This change ended before it was finished.</p>
          : null}
      </div>
      {error && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{error}</p>}
      {!cancelled && waiting && (
        <button onClick={cancel} disabled={busy} className="w-full text-sm text-gray-500 hover:text-gray-700 disabled:opacity-50 dark:hover:text-gray-300">Cancel the change</button>
      )}
      {(cancelled || ended) && (
        <button onClick={onStartAgain} className="w-full rounded-lg bg-purple-600 px-4 py-2.5 text-sm font-medium text-white hover:bg-purple-700">Start again</button>
      )}
    </div>
  );
}
