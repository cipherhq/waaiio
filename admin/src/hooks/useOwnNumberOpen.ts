import { useEffect, useState } from 'react';
import { getAdminApiBase } from '@/lib/adminApi';

/** Is connecting an own number open to everyone? For words only; "no" until the server says yes. */
export function useOwnNumberOpen(): boolean {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let current = true;
    void (async () => {
      try {
        // Public answer: no sign-in is sent.
        const res = await fetch(`${getAdminApiBase()}/api/own-number/open`, { cache: 'no-store' });
        const body = res.ok ? await res.json() : null;
        if (current) setOpen(body?.open === true);
      } catch { /* stays "no" */ }
    })();
    return () => { current = false; };
  }, []);
  return open;
}
