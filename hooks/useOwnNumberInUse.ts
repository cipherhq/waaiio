'use client';

import { useEffect, useState } from 'react';

/**
 * Does this shop send from its own number? null until the server answers; a failed read is "no".
 * For words and for hiding pages; never for access.
 */
export function useOwnNumberInUseState(businessId: string, readAgainOn?: unknown): boolean | null {
  const [answer, setAnswer] = useState<{ businessId: string; inUse: boolean } | null>(null);
  useEffect(() => {
    let current = true;
    void fetch(`/api/own-number/in-use?business_id=${encodeURIComponent(businessId)}`, { cache: 'no-store' })
      .then(async (res) => res.ok && (await res.json())?.in_use === true)
      .catch(() => false)
      .then((inUse) => { if (current) setAnswer({ businessId, inUse }); });
    return () => { current = false; };
  }, [businessId, readAgainOn]);
  // Kept per shop, so switching shop never shows the last shop's answer.
  return answer?.businessId === businessId ? answer.inUse : null;
}

/** Does this shop send from its own number? For words only; "no" until the server says yes. */
export function useOwnNumberInUse(businessId: string): boolean {
  return useOwnNumberInUseState(businessId) === true;
}
