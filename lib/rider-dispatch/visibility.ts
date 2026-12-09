'use client';

/**
 * Rider dispatch step 1 (coordinator decision 2026-12-08, "A"): while `rider_dispatch_enabled` is off, nothing
 * about delivery riders shows anywhere a shop or visitor looks. Pages ask /api/rider-dispatch/status once per load;
 * until it answers, and on any failure, the answer is "off".
 */
import { useEffect, useState } from 'react';
import type { CapabilityId } from '@/lib/capabilities/types';

/** Capabilities that exist only for rider dispatch. */
export const RIDER_DISPATCH_CAPABILITIES: ReadonlySet<CapabilityId> = new Set<CapabilityId>(['delivery']);

let pending: Promise<boolean> | null = null;
function fetchOn(): Promise<boolean> {
  pending ??= fetch('/api/rider-dispatch/status')
    .then(res => (res.ok ? res.json() : { enabled: false }))
    .then((d: { enabled?: unknown }) => d.enabled === true)
    .catch(() => false);
  return pending;
}
/** Tests only: forget the cached answer. */
export function resetRiderDispatchStatus() { pending = null; }

export function useRiderDispatchOn(): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    let live = true;
    fetchOn().then(v => { if (live) setOn(v); });
    return () => { live = false; };
  }, []);
  return on;
}

/** Drops rider-dispatch capabilities from a list while the switch is off. */
export function visibleCapabilities<T extends { id: CapabilityId }>(list: readonly T[], dispatchOn: boolean): T[] {
  return dispatchOn ? [...list] : list.filter(c => !RIDER_DISPATCH_CAPABILITIES.has(c.id));
}
