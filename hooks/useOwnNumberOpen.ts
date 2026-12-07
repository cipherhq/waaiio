'use client';

import { useEffect, useState } from 'react';

/** Is connecting an own number open to everyone? For words only; "no" until the server says yes. */
export async function fetchOwnNumberOpen(): Promise<boolean> {
  try {
    const res = await fetch('/api/own-number/open', { cache: 'no-store' });
    return res.ok && (await res.json())?.open === true;
  } catch {
    return false;
  }
}

/** Read again whenever `readAgainOn` changes, for pages that stay open a long time. */
export function useOwnNumberOpen(readAgainOn?: unknown): boolean {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let current = true;
    void fetchOwnNumberOpen().then((value) => { if (current) setOpen(value); });
    return () => { current = false; };
  }, [readAgainOn]);
  return open;
}
