'use client';

/**
 * Rider dispatch step 1 (F90, F91, S-W76, S-W77): the pickup code box. The shop checks the rider's name, types
 * the 4 digits the rider shows and taps Hand over. Used by the order panel (owner) and /handover (owner or an
 * allowed team member). The code goes only to /api/handover and is cleared after every try.
 */
import { useState } from 'react';
import { RIDER_COPY as C } from '@/lib/rider-dispatch/copy';

export interface HandoverJob {
  jobId: string;
  referenceCode: string;
  /** The shop's own rider; null for a Waaiio Delivery (pool) job, whose rider is not shop staff. */
  riderStaffId: string | null;
  riderName: string;
  version: number;
  pickupLocked: boolean;
  triesLeft: number;
}

export function HandoverBox({ businessId, job, isOwner, onDone, onWrongPerson }: {
  businessId: string;
  job: HandoverJob;
  isOwner: boolean;
  onDone: () => void;
  onWrongPerson?: () => void;
}) {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [locked, setLocked] = useState(job.pickupLocked);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!/^[0-9]{4}$/.test(code) || busy) return;
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch('/api/handover', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ businessId, jobId: job.jobId, riderStaffId: job.riderStaffId, version: job.version, code }),
      });
      const r = await res.json().catch(() => ({}));
      if (r.ok) {
        setMessage({ ok: true, text: C.handedTo(job.riderName) });
        onDone();
      } else if (r.reason === 'wrong_code') {
        setMessage({ ok: false, text: C.wrongCode(Number(r.tries_left ?? 0)) });
      } else if (r.reason === 'locked') {
        setLocked(true);
        setMessage({ ok: false, text: isOwner ? C.pickupLocked(job.referenceCode, job.riderName) : C.memberLocked });
      } else if (r.reason === 'job_changed' || r.reason === 'not_found') {
        setMessage({ ok: false, text: C.jobChanged });
      } else {
        setMessage({ ok: false, text: C.failed });
      }
    } catch {
      setMessage({ ok: false, text: C.failed });
    } finally {
      setCode('');
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-2" aria-label={C.handOver}>
      <p className="text-sm text-gray-700">{C.riderLine(job.riderName)}</p>
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col text-xs font-medium text-gray-600">
          {C.pickupCodeLabel}
          <input
            inputMode="numeric"
            pattern="[0-9]{4}"
            maxLength={4}
            autoComplete="off"
            value={code}
            disabled={locked || busy}
            onChange={e => setCode(e.target.value.replace(/\D/g, '').slice(0, 4))}
            className="mt-1 w-28 rounded-lg border border-gray-200 px-3 py-2 text-lg tracking-widest disabled:bg-gray-100"
          />
        </label>
        <button type="submit" disabled={locked || busy || code.length !== 4}
          className="rounded-lg bg-brand px-4 py-2 text-sm font-medium text-white disabled:opacity-50">
          {C.handOver}
        </button>
        {isOwner && onWrongPerson && (
          <button type="button" onClick={onWrongPerson} disabled={busy}
            className="rounded-lg border border-gray-200 px-4 py-2 text-sm font-medium text-gray-700 disabled:opacity-50">
            {C.wrongPerson}
          </button>
        )}
      </div>
      <p role="status" aria-live="polite" className={`text-sm ${message?.ok ? 'text-green-700' : 'text-red-600'}`}>
        {message?.text ?? ''}
      </p>
    </form>
  );
}
