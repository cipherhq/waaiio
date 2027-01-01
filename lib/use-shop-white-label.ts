'use client';

import { useEffect, useState } from 'react';

/**
 * Browser pages only: is this shop white-label? Starts false, so a shop that is not white-label
 * looks exactly as before; a white-label shop's "Powered by Waaiio" goes once the answer arrives.
 * Any failure keeps false.
 */
export function useShopWhiteLabel(by: { businessId?: string; propertyId?: string }): boolean {
  const [whiteLabel, setWhiteLabel] = useState(false);
  const { businessId, propertyId } = by;
  useEffect(() => {
    const query = businessId ? `businessId=${encodeURIComponent(businessId)}`
      : propertyId ? `propertyId=${encodeURIComponent(propertyId)}` : '';
    if (!query) return;
    let cancelled = false;
    fetch(`/api/public/branding?${query}`, { cache: 'no-store' })
      .then(r => (r.ok ? r.json() : null))
      .then((d: { whiteLabel?: boolean } | null) => { if (!cancelled && d?.whiteLabel === true) setWhiteLabel(true); })
      .catch(() => { /* keep the default */ });
    return () => { cancelled = true; };
  }, [businessId, propertyId]);
  return whiteLabel;
}
