import { useEffect, useRef, useState } from 'react';
import { adminApiFetch } from '@/lib/adminApi';
import type { PaidKind, PaidSummary } from '@/lib/paidStatus';

/** What a row can show for its paid amount. */
export type PaidState = { state: 'loading' } | { state: 'error' } | { state: 'ready'; summary: PaidSummary };

/** A stored answer and the refresh round it belongs to. */
type Entry = PaidState & { round: number };

const BODY_KEY: Record<PaidKind, string> = { bookings: 'bookingIds', reservations: 'reservationIds', orders: 'orderIds' };
const MAX_IDS = 100;
const KINDS: PaidKind[] = ['bookings', 'reservations', 'orders'];

/**
 * Loads paid summaries for the rows on screen only (S5), from the read-only
 * server route. A failed read is kept as 'error' so the row says
 * "Couldn't load", never 0 or Unpaid (F21).
 *
 * `refreshKey` is the refresh round: when it goes up (the list or a detail
 * reloaded), every stored answer from an earlier round is out of date. Rows on
 * screen are read again at once; rows off screen are read again when they come
 * back, showing their earlier answer meanwhile. Answers are written even if the
 * screen moved on (keyed by id), and only the newest request's answer for a
 * row is ever written.
 */
export function usePaidSummaries(wanted: Partial<Record<PaidKind, string[]>>, refreshKey = 0) {
  const [store, setStore] = useState<Record<string, Entry>>({});
  const storeRef = useRef(store);
  storeRef.current = store;
  // The newest request number per row: only its answer may be written, so an
  // earlier request's late answer (same round or not) never replaces a newer one.
  const latestRequest = useRef<Record<string, number>>({});
  const requestCounter = useRef(0);
  // The ids as one string, so a new `wanted` object with the same ids does not reload.
  const signature = KINDS.map(k => `${k}:${(wanted[k] || []).join(',')}`).join('|');

  useEffect(() => {
    const round = refreshKey;
    const need: Array<[PaidKind, string]> = [];
    for (const kind of KINDS) {
      for (const id of wanted[kind] || []) {
        const current = storeRef.current[`${kind}:${id}`];
        if (!current || current.state === 'error' || current.round < round) need.push([kind, id]);
      }
    }
    if (need.length === 0) return;

    const write = (items: Array<[PaidKind, string]>, valueFor: (kind: PaidKind, id: string) => PaidState, request?: number) =>
      setStore(prev => {
        const next = { ...prev };
        for (const [kind, id] of items) {
          const key = `${kind}:${id}`;
          if (request !== undefined && latestRequest.current[key] !== request) continue; // superseded
          const existing = prev[key];
          if (existing && existing.round > round && existing.state !== 'loading') continue;
          next[key] = { ...valueFor(kind, id), round };
        }
        return next;
      });

    // Rows with nothing to show yet say "Loading…"; rows with an earlier answer keep it until the new one arrives.
    const fresh = need.filter(([kind, id]) => !storeRef.current[`${kind}:${id}`]);
    if (fresh.length) write(fresh, () => ({ state: 'loading' }));

    // Reserve every batch's request number now, before awaiting any of them, so
    // a newer round's request always outranks a batch this round sends later.
    const batches: Array<{ part: Array<[PaidKind, string]>; request: number }> = [];
    for (let i = 0; i < need.length; i += MAX_IDS) {
      const part = need.slice(i, i + MAX_IDS);
      const request = ++requestCounter.current;
      for (const [kind, id] of part) latestRequest.current[`${kind}:${id}`] = request;
      batches.push({ part, request });
    }

    void (async () => {
      for (const { part, request } of batches) {
        // Every row of this batch was claimed by a newer request: do not send it.
        if (part.every(([kind, id]) => latestRequest.current[`${kind}:${id}`] !== request)) continue;
        const body: Record<string, string[]> = {};
        for (const [kind, id] of part) (body[BODY_KEY[kind]] ||= []).push(id);
        try {
          const response = await adminApiFetch('/api/admin/paid-summaries', body);
          const json = await response.json().catch(() => null);
          if (!response.ok || !json?.data) throw new Error('paid summaries unavailable');
          write(part, (kind, id) => {
            const summary = json.data[kind]?.[id] as PaidSummary | undefined;
            return summary ? { state: 'ready', summary } : { state: 'error' };
          }, request);
        } catch {
          write(part, () => ({ state: 'error' }), request);
        }
      }
    })();
    // signature captures the ids; wanted itself is a new object each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature, refreshKey]);

  return (kind: PaidKind, id: string): PaidState => {
    const entry = store[`${kind}:${id}`];
    if (!entry) return { state: 'loading' };
    const { round: _round, ...state } = entry;
    return state as PaidState;
  };
}
