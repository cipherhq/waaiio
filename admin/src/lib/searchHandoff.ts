/**
 * Quick search → page hand-over (admin redesign F10, S4): when staff pick a
 * search result, the record to open is kept in memory here and the page takes
 * it once its data is loaded; "See all" hands the search text to the page's
 * own search box the same way. The search text and the record id are not put
 * in the address bar or browser history (only the page's own path is).
 */
export type SearchPage = 'businesses' | 'customers' | 'bookings' | 'orders' | 'payments';

export interface SearchOpen {
  page: SearchPage;
  id: string;
  /** Bookings page only: a booking or a property stay. */
  kind?: 'booking' | 'stay';
}

let pending: SearchOpen | null = null;

export const SEARCH_OPEN_EVENT = 'admin-search-open';

/** Remember a record for its page to open next, and tell a page already on screen. */
export function requestOpen(open: SearchOpen): void {
  pending = open;
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(SEARCH_OPEN_EVENT));
}

/** Take the record waiting for this page, if any (it is handed over once). */
export function takeOpen(page: SearchPage): SearchOpen | null {
  if (!pending || pending.page !== page) return null;
  const open = pending;
  pending = null;
  return open;
}

let pendingText: { page: SearchPage; text: string } | null = null;

/** "See all": remember the text for this page's search box, and tell a page already on screen. */
export function requestSeeAll(page: SearchPage, text: string): void {
  pendingText = { page, text };
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(SEARCH_OPEN_EVENT));
}

/** Take the "See all" text waiting for this page, if any (it is handed over once). */
export function takeSeeAll(page: SearchPage): string | null {
  if (!pendingText || pendingText.page !== page) return null;
  const { text } = pendingText;
  pendingText = null;
  return text;
}
