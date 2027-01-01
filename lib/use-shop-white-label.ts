'use client';

import { useEffect, useState } from 'react';

/**
 * Browser pages only: is this shop white-label? Starts false, so a shop that is not white-label
 * looks exactly as before; a white-label shop's "Powered by Waaiio" goes once the answer arrives.
 * Any failure keeps false.
 */
export function useShopWhiteLabel(by: { businessId?: string; propertyId?: string }): boolean {
  const { businessId, propertyId } = by;
  const query = businessId ? `businessId=${encodeURIComponent(businessId)}`
    : propertyId ? `propertyId=${encodeURIComponent(propertyId)}` : '';
  // The answer is kept with the query it belongs to, so a page that moves to another shop
  // never reuses the previous shop's answer (Graphify review of #1759).
  const [answer, setAnswer] = useState<{ query: string; whiteLabel: boolean } | null>(null);
  useEffect(() => {
    if (!query) return;
    let cancelled = false;
    fetch(`/api/public/branding?${query}`, { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : null))
      .then((d: { whiteLabel?: boolean } | null) => { if (!cancelled) setAnswer({ query, whiteLabel: d?.whiteLabel === true }); })
      .catch(() => { /* keep the default */ });
    return () => { cancelled = true; };
  }, [query]);
  return answer !== null && answer.query === query && answer.whiteLabel;
}
