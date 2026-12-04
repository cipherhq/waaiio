import { useEffect, useRef } from 'react';
import { SEARCH_OPEN_EVENT, takeOpen, type SearchOpen, type SearchPage } from '@/lib/searchHandoff';

/**
 * Opens a quick-search pick on this page (admin redesign F10): once the page's
 * data is ready, and again whenever a new pick arrives while the page is on
 * screen. `onOpen` receives the record id (and kind on Bookings).
 */
export function useSearchOpen(page: SearchPage, ready: boolean, onOpen: (open: SearchOpen) => void) {
  const handler = useRef(onOpen);
  handler.current = onOpen;
  useEffect(() => {
    if (!ready) return;
    const consume = () => { const open = takeOpen(page); if (open) handler.current(open); };
    consume();
    window.addEventListener(SEARCH_OPEN_EVENT, consume);
    return () => window.removeEventListener(SEARCH_OPEN_EVENT, consume);
  }, [page, ready]);
}
