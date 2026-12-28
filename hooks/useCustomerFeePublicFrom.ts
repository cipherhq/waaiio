'use client';

import { useEffect, useState } from 'react';

/**
 * The date the payment fee words went live on the public pages, or null while they are off
 * (fee pass-on F40). For words only; null until the server says otherwise.
 */
export async function fetchCustomerFeePublicFrom(): Promise<string | null> {
  try {
    const res = await fetch('/api/customer-fee/public-words', { cache: 'no-store' });
    if (!res.ok) return null;
    const from = (await res.json())?.from;
    return typeof from === 'string' ? from : null;
  } catch {
    return null;
  }
}

export function useCustomerFeePublicFrom(): string | null {
  const [from, setFrom] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    void fetchCustomerFeePublicFrom().then((value) => { if (current) setFrom(value); });
    return () => { current = false; };
  }, []);
  return from;
}
