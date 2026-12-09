'use client';

/**
 * Rider dispatch step 1 (F31, F43, F81, F90–F93, F99, S-W6, S-W6c): the delivery part of the order panel.
 * Renders nothing while rider dispatch is switched off (GET returns enabled:false) or the order has no job and
 * no riders. Every button calls /api/delivery/orders/[orderId]; the database re-checks each action.
 */
import { useCallback, useEffect, useState } from 'react';
import { RIDER_COPY as C, shopTime } from '@/lib/rider-dispatch/copy';
import { HandoverBox } from './HandoverBox';

type Row = Record<string, unknown>;
interface Job {
  id: string; status: string; rider_staff_id: string | null; rider_name: string | null;
  ready_at: string | null; release_at: string | null; accepted_at: string | null; delivered_at: string | null;
  wait_minutes: number | null; needs_attention: string | null; running_late: boolean; version: number;
  pickupLocked: boolean; pickupTriesLeft: number; deliveryCode: string | null;
}
interface Data {
  enabled: boolean; orderStatus?: string; referenceCode?: string | null; job?: Job | null;
  events?: Row[]; riders?: { id: string; name: string }[];
}

const LIVE = new Set(['scheduled', 'searching', 'offered', 'accepted', 'picked_up', 'awaiting_code']);
const OPEN_ORDER = new Set(['confirmed', 'processing', 'ready']);

function shopReason(reason: unknown, action: string): string {
  // F64: one message for every Give to refusal, so a shop never learns its rider is busy for another shop.
  if (reason === 'limit') return C.giveLimit;
  if (action === 'give_to' && (reason === 'rider_unavailable' || reason === 'rider_busy' || reason === 'no_channel' || reason === 'not_eligible')) return C.giveRefused;
  if (reason === 'job_changed' || reason === 'job_live' || reason === 'closed' || reason === 'order_status' || reason === 'not_found') return C.jobChanged;
  if (reason === 'shop_unavailable') return C.messagingPaused;
  return C.failed;
}

export function OrderDeliveryPanel({ businessId, orderId, timeZone, onChanged }: {
  businessId: string; orderId: string; timeZone?: string | null; onChanged?: () => void;
}) {
  const [data, setData] = useState<Data | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [giveOpen, setGiveOpen] = useState(false);
  const [giveTo, setGiveTo] = useState('');

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/delivery/orders/${orderId}?businessId=${encodeURIComponent(businessId)}`);
      if (!res.ok) { setData({ enabled: false }); return; }
      setData(await res.json());
    } catch {
      setData({ enabled: false });
    }
  }, [businessId, orderId]);

  useEffect(() => { setData(null); setError(''); setGiveOpen(false); load(); }, [load]);

  async function act(action: string, extra: Row = {}) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await fetch(`/api/delivery/orders/${orderId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // The job version this panel loaded: a stale panel gets "This order changed" instead of acting on a
        // job that moved on (e.g. a rider accepted it since).
        body: JSON.stringify({ businessId, action, jobId: data?.job?.id ?? null, version: data?.job?.version ?? null, ...extra }),
      });
      const r = await res.json().catch(() => ({}));
      if (!r.ok) setError(shopReason(r.reason, action));
      setGiveOpen(false);
      await load();
      onChanged?.();
    } catch {
      setError(C.failed);
    } finally {
      setBusy(false);
    }
  }

  if (!data || !data.enabled) return null;
  const job = data.job ?? null;
  const riders = data.riders ?? [];
  // No job yet (pickup, unpaid, or not marked Ready): nothing to show or do here.
  if (!job) return null;

  const t = (iso: string | null | undefined) => shopTime(iso, timeZone);
  const status = job?.status ?? null;
  const live = !!status && LIVE.has(status);
  const orderOpen = OPEN_ORDER.has(data.orderStatus ?? '');
  const handover = (data.events ?? []).filter(e => e.kind === 'handover_ok').at(-1);
  // S-W20c: the rider was paused, removed or left while carrying the order.
  const needsYou = job.needs_attention === 'rider_paused' ? 'paused' as const
    : job.needs_attention === 'rider_removed' ? 'removed' as const
    : job.needs_attention === 'rider_left' ? 'left' as const : null;

  let line = '';
  if (status === 'scheduled') line = C.readyAt(t(job?.ready_at));
  else if (status === 'searching') line = C.searching;
  else if (status === 'offered') line = C.sent;
  else if (status === 'accepted') line = C.accepted(job?.rider_name ?? '', t(job?.accepted_at));
  else if (status === 'picked_up' || status === 'awaiting_code') line = C.outForDelivery(job?.rider_name ?? '');
  else if (status === 'delivered') line = C.deliveredBy(job?.rider_name ?? '', t(job?.delivered_at));
  else if (status === 'no_rider') line = C.noRider;
  else if (job?.needs_attention === 'shop_unavailable') line = C.messagingPaused;

  const btn = 'rounded-lg border border-gray-200 px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50';
  const canGive = !!job && orderOpen && ['scheduled', 'searching', 'offered', 'no_rider', 'manual', 'accepted'].includes(status ?? '');
  // Only after a job ended without a rider (S-W6 "send it again"); the first send happens when the order is marked Ready.
  const canResend = orderOpen && !!job && !live;

  return (
    <section className="rounded-xl border border-gray-200 bg-white p-6" aria-label={C.panelHeading}>
      <h2 className="text-sm font-semibold text-gray-900">{C.panelHeading}</h2>
      <div className="mt-3 space-y-2 text-sm text-gray-700">
        {line && <p>{line}</p>}
        {status === 'scheduled' && job?.release_at && <p>{C.ridersCalledAt(t(job.release_at))}</p>}
        {job?.running_late && <p className="text-amber-700">{C.runningLate}</p>}
        {job?.wait_minutes != null && job.wait_minutes > 0 && <p>{C.riderWaited(job.wait_minutes)}</p>}
        {job?.needs_attention === 'code_locked' && <p className="text-red-600">{C.codeLocked(data.referenceCode ?? '')}</p>}
        {/* F91: the pickup lock banner shows whenever the panel loads, not only after a wrong try in this tab. */}
        {status === 'accepted' && (job.pickupLocked || job.needs_attention === 'pickup_locked') && (
          <p className="text-red-600">{C.pickupLocked(data.referenceCode ?? '', job.rider_name ?? '')}</p>
        )}
        {needsYou && (
          <p className="text-red-600"><strong>{C.needsYou}</strong> {C.needsYouDetail(data.referenceCode ?? '', job.rider_name ?? '', needsYou)}</p>
        )}
        {job?.deliveryCode && <p className="font-medium">{C.deliveryCode(job.deliveryCode)}</p>}
        {handover && (
          <p className="text-gray-500">
            {handover.actor_role === 'owner'
              ? C.handedByYou(t(handover.created_at as string))
              : C.handedBy(String(handover.actor_label ?? ''), String(handover.actor_role ?? ''), t(handover.created_at as string))}
          </p>
        )}
      </div>

      {status === 'accepted' && job?.rider_staff_id && (
        <div className="mt-4">
          <HandoverBox
            key={`${job.id}:${job.version}:${job.pickupLocked}`}
            businessId={businessId}
            isOwner
            job={{
              jobId: job.id, referenceCode: data.referenceCode ?? '', riderStaffId: job.rider_staff_id,
              riderName: job.rider_name ?? '', version: job.version, pickupLocked: job.pickupLocked, triesLeft: job.pickupTriesLeft,
            }}
            onDone={() => { load(); onChanged?.(); }}
            onWrongPerson={() => act('wrong_person')}
          />
        </div>
      )}

      <div className="mt-4 flex flex-wrap gap-2">
        {status === 'scheduled' && <button type="button" className={btn} disabled={busy} onClick={() => act('ready')}>{C.readyForPickup}</button>}
        {(status === 'scheduled' || status === 'searching' || status === 'offered' || status === 'accepted') && (
          <span className="flex items-center gap-1" role="group" aria-label={C.needMoreTime}>
            <span className="text-xs text-gray-500">{C.needMoreTime}</span>
            {[10, 20, 30].map(n => (
              <button key={n} type="button" className={btn} disabled={busy} onClick={() => act('extend', { minutes: n })}>{C.plusMinutes(n)}</button>
            ))}
          </span>
        )}
        {canResend && riders.length > 0 && <button type="button" className={btn} disabled={busy} onClick={() => act('resend')}>{C.sendAgain}</button>}
        {canGive && riders.length > 0 && <button type="button" className={btn} disabled={busy} onClick={() => setGiveOpen(o => !o)}>{C.giveTo}</button>}
        {(status === 'picked_up' || status === 'awaiting_code') && (
          <button type="button" className={btn} disabled={busy} onClick={() => act('new_code')}>{C.newCode}</button>
        )}
        {/* The database marks delivered only a shipped order; on an open order it would close the rider's job. */}
        {job && data.orderStatus === 'shipped' && ['picked_up', 'awaiting_code', 'manual', 'no_rider'].includes(status ?? '') && (
          <button type="button" className={btn} disabled={busy} onClick={() => act('mark_delivered')}>{C.markDelivered}</button>
        )}
        {job && (live || status === 'no_rider' || status === 'manual') && (
          <button type="button" className={btn} disabled={busy} onClick={() => act('stop')}>{C.stopDispatch}</button>
        )}
      </div>

      {giveOpen && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <select aria-label={C.giveTo} value={giveTo} onChange={e => setGiveTo(e.target.value)}
            className="rounded-lg border border-gray-200 px-3 py-1.5 text-sm">
            <option value="">—</option>
            {riders.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
          </select>
          <button type="button" className={btn} disabled={busy || !giveTo} onClick={() => act('give_to', { staffId: giveTo })}>{C.giveTo}</button>
        </div>
      )}

      <p role="status" aria-live="polite" className="mt-2 text-sm text-red-600">{error}</p>
    </section>
  );
}
