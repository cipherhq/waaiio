import { useEffect, useRef, useState } from 'react';
import { adminApiFetch } from '@/lib/adminApi';
import type { PaidKind, PaidSummary } from '@/lib/paidStatus';

/** What a row can show for its paid amount. */
export type PaidState = { state: 'loading' } | { state: 'error' } | { state: 'ready'; summary: PaidSummary };

const BODY_KEY: Record<PaidKind, string> = { bookings: 'bookingIds', reservations: 'reservationIds', orders: 'orderIds' };
const MAX_IDS = 100;

/**
 * Loads paid summaries for the rows on screen only (S5), from the read-only
 * server route, and keeps them while the page stays open. A failed read is
 * kept as 'error' so the row says "Couldn't load", never 0 or Unpaid (F21).
 */
export function usePaidSummaries(wanted: Partial<Record<PaidKind, string[]>>, refreshKey = 0) {
  const [store, setStore] = useState<Record<string, PaidState>>({});
  const storeRef = useRef(store);
  storeRef.current = store;
  const lastRefresh = useRef(refreshKey);
  // The ids as one string, so a new `wanted` object with the same ids does not reload.
  const signature = (['bookings', 'reservations', 'orders'] as PaidKind[]).map(k => `${k}:${(wanted[k] || []).join(',')}`).join('|');

  useEffect(() => {
    const refreshing = lastRefresh.current !== refreshKey;
    lastRefresh.current = refreshKey;
    const need: Array<[PaidKind, string]> = [];
    for (const kind of ['bookings', 'reservations', 'orders'] as PaidKind[]) {
      for (const id of wanted[kind] || []) {
        const current = storeRef.current[`${kind}:${id}`];
        if (refreshing || !current || current.state === 'error') need.push([kind, id]);
      }
    }
    if (need.length === 0) return;

    const mark = (state: PaidState, items: Array<[PaidKind, string]>) =>
      setStore(prev => ({ ...prev, ...Object.fromEntries(items.map(([k, id]) => [`${k}:${id}`, state])) }));
    if (!refreshing) mark({ state: 'loading' }, need);

    // Results are written even if the screen moved on: they are keyed by id,
    // so a row that comes back on screen shows them instead of staying on
    // "Loading…" (nothing would ask for it again).
    void (async () => {
      for (let i = 0; i < need.length; i += MAX_IDS) {
        const part = need.slice(i, i + MAX_IDS);
        const body: Record<string, string[]> = {};
        for (const [kind, id] of part) (body[BODY_KEY[kind]] ||= []).push(id);
        try {
          const response = await adminApiFetch('/api/admin/paid-summaries', body);
          const json = await response.json().catch(() => null);
          if (!response.ok || !json?.data) throw new Error('paid summaries unavailable');
          setStore(prev => {
            const next = { ...prev };
            for (const [kind, id] of part) {
              const summary = json.data[kind]?.[id] as PaidSummary | undefined;
              next[`${kind}:${id}`] = summary ? { state: 'ready', summary } : { state: 'error' };
            }
            return next;
          });
        } catch {
          mark({ state: 'error' }, part);
        }
      }
    })();
    // signature captures the ids; wanted itself is a new object each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature, refreshKey]);

  return (kind: PaidKind, id: string): PaidState => store[`${kind}:${id}`] ?? { state: 'loading' };
}
