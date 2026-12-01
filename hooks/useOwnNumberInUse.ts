'use client';

import { useEffect, useState } from 'react';

/** Does this shop send from its own number? For words only; "no" until the server says yes. */
export function useOwnNumberInUse(businessId: string): boolean {
  const [inUseBy, setInUseBy] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    void fetch(`/api/own-number/in-use?business_id=${encodeURIComponent(businessId)}`, { cache: 'no-store' })
      .then(async (res) => { if (current && res.ok && (await res.json())?.in_use === true) setInUseBy(businessId); })
      .catch(() => {});
    return () => { current = false; };
  }, [businessId]);
  // Kept per shop, so switching shop never shows the last shop's words.
  return inUseBy === businessId;
}
