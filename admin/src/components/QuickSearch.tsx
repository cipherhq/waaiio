import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { Search } from 'lucide-react';
import { adminApiFetch } from '@/lib/adminApi';
import { useAdminSession } from '@/components/AdminLayout';
import { requestOpen, requestSeeAll, type SearchPage } from '@/lib/searchHandoff';

type Group = 'shops' | 'customers' | 'records' | 'payments';
interface Result { group: Group; id: string; kind?: 'booking' | 'stay' | 'order'; title: string; detail: string | null }

const GROUP_LABEL: Record<Group, string> = { shops: 'Shops', customers: 'Customers', records: 'Bookings & orders', payments: 'Payments' };
/**
 * "See all" opens a page with the text in that page's search box (F10). A link
 * shows only when a result it covers was found; bookings and stays both live
 * on the Bookings page, orders on the Orders page.
 */
const SEE_ALL: Array<{ label: string; path: string; page: SearchPage; covers: (r: Result) => boolean }> = [
  { label: 'See all in Accounts', path: '/businesses', page: 'businesses', covers: r => r.group === 'shops' },
  { label: 'See all in Customers', path: '/customers', page: 'customers', covers: r => r.group === 'customers' },
  { label: 'See all in Bookings', path: '/bookings', page: 'bookings', covers: r => r.group === 'records' && r.kind !== 'order' },
  { label: 'See all in Orders', path: '/orders', page: 'orders', covers: r => r.group === 'records' && r.kind === 'order' },
  { label: 'See all in Payments', path: '/payments', page: 'payments', covers: r => r.group === 'payments' },
];
const DEBOUNCE_MS = 250;
const MIN_CHARS = 2;
const MAX_CHARS = 64;

/** Where a result opens: the record's page, at its existing address (F10). */
function target(result: Result): { path: string; page: SearchPage; kind?: 'booking' | 'stay' } {
  switch (result.group) {
    case 'shops': return { path: '/businesses', page: 'businesses' };
    case 'customers': return { path: '/customers', page: 'customers' };
    case 'payments': return { path: '/payments', page: 'payments' };
    case 'records':
      return result.kind === 'order'
        ? { path: '/orders', page: 'orders' }
        : { path: '/bookings', page: 'bookings', kind: result.kind === 'stay' ? 'stay' : 'booking' };
  }
}

/**
 * Admin redesign step 4 (F7–F10, S4): a search box in the top bar on every
 * page. "/" focuses it. Results come from the read-only POST /api/admin/search,
 * which decides on the server which groups the signed-in role may search; this
 * box only shows what comes back. The text is sent after a short pause, an
 * earlier request is cancelled when the text changes, and nothing is written to
 * the address bar, storage or the console.
 */
export function QuickSearch() {
  const navigate = useNavigate();
  const location = useLocation();
  const inputRef = useRef<HTMLInputElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const [text, setText] = useState('');
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<{ status: 'idle' | 'loading' | 'error' | 'ready'; results: Result[]; groups: Group[] }>({ status: 'idle', results: [], groups: [] });
  const [active, setActive] = useState(-1);
  // Finance finds payments by the customer's name or email, which the Payments
  // list does not carry, so "See all" there would hide the very matches found.
  // Finance opens each result instead.
  const role = useAdminSession()?.role;
  const seeAllLinks = SEE_ALL.filter(link => !(role === 'finance' && link.page === 'payments'));

  // "/" focuses the search box, unless staff are already typing somewhere.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return;
      const el = event.target as HTMLElement | null;
      if (el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName))) return;
      event.preventDefault();
      inputRef.current?.focus();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  // Close the results when clicking elsewhere.
  useEffect(() => {
    if (!open) return;
    const onClick = (event: MouseEvent) => { if (!boxRef.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', onClick);
    return () => document.removeEventListener('mousedown', onClick);
  }, [open]);

  // Debounced search; the previous request is aborted when the text changes.
  useEffect(() => {
    const q = text.trim();
    if (q.length < MIN_CHARS) { setState({ status: 'idle', results: [], groups: [] }); return; }
    // Results belong to the text they were found for: clear them at once, so
    // Enter during the pause can never open a record from the earlier text.
    setState({ status: 'loading', results: [], groups: [] });
    setActive(-1);
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const response = await adminApiFetch('/api/admin/search', { q }, 'POST', controller.signal);
        const body = await response.json().catch(() => null);
        if (controller.signal.aborted) return;
        if (!response.ok || !body?.results) throw new Error('search failed');
        const groups = (body.groups || []) as Group[];
        const results = groups.flatMap(g => (body.results[g] || []) as Result[]);
        setState({ status: 'ready', results, groups });
        setActive(results.length ? 0 : -1);
      } catch {
        if (!controller.signal.aborted) setState({ status: 'error', results: [], groups: [] });
      }
    }, DEBOUNCE_MS);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [text]);

  function pick(result: Result) {
    const to = target(result);
    requestOpen({ page: to.page, id: result.id, ...(to.kind ? { kind: to.kind } : {}) });
    setOpen(false);
    setText('');
    // Already on that page: the page takes the pick from the hand-over event,
    // so the history gets no duplicate entry.
    navigate(to.path, { replace: location.pathname === to.path });
  }

  function seeAll(link: { path: string; page: SearchPage }) {
    requestSeeAll(link.page, text.trim());
    setOpen(false);
    setText('');
    navigate(link.path, { replace: location.pathname === link.path });
  }

  function onKeyDown(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Escape') { setOpen(false); return; }
    if (!state.results.length) return;
    if (event.key === 'ArrowDown') { event.preventDefault(); setOpen(true); setActive(i => (i + 1) % state.results.length); }
    if (event.key === 'ArrowUp') { event.preventDefault(); setActive(i => (i - 1 + state.results.length) % state.results.length); }
    if (event.key === 'Enter' && active >= 0) { event.preventDefault(); pick(state.results[active]); }
  }

  const showPanel = open && text.trim().length >= MIN_CHARS;
  const optionId = (i: number) => `${listId}-opt-${i}`;
  let index = -1;

  return (
    <div
      className="relative w-full max-w-md"
      ref={boxRef}
      // Close when keyboard focus leaves the search box and its results.
      onBlur={e => { if (!boxRef.current?.contains(e.relatedTarget as Node | null)) setOpen(false); }}
      // Escape closes the results from anywhere inside, including the "See all" buttons.
      onKeyDown={e => { if (e.key === 'Escape') { inputRef.current?.focus(); setOpen(false); } }}
    >
      <label htmlFor={`${listId}-input`} className="sr-only">Search shops, customers, bookings and payments</label>
      <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" aria-hidden="true" />
      <input
        ref={inputRef}
        id={`${listId}-input`}
        type="search"
        role="combobox"
        aria-expanded={showPanel}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={showPanel && active >= 0 ? optionId(active) : undefined}
        autoComplete="off"
        maxLength={MAX_CHARS}
        value={text}
        onChange={e => { setText(e.target.value); setOpen(true); }}
        onFocus={() => setOpen(true)}
        onKeyDown={onKeyDown}
        placeholder="Search…  (press / )"
        className="w-full rounded-lg border border-gray-300 bg-white py-1.5 pl-9 pr-3 text-sm text-gray-800 placeholder-gray-400 focus:border-brand focus:outline-none dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100"
      />
      {showPanel && (
        <div className="absolute left-0 right-0 top-full z-40 mt-1 max-h-96 overflow-y-auto rounded-lg border border-gray-200 bg-white py-1 shadow-lg dark:border-gray-700 dark:bg-gray-800">
          {state.status === 'loading' && state.results.length === 0 && <p className="px-3 py-2 text-sm text-gray-500">Searching…</p>}
          {state.status === 'error' && <p role="alert" className="px-3 py-2 text-sm text-red-600">Search is unavailable. Please retry.</p>}
          {state.status === 'ready' && state.groups.length === 0 && <p className="px-3 py-2 text-sm text-gray-500">Search isn't available for your role yet.</p>}
          {state.status === 'ready' && state.groups.length > 0 && state.results.length === 0 && <p className="px-3 py-2 text-sm text-gray-500">No matches.</p>}
          <ul id={listId} role="listbox" aria-label="Search results">
            {state.groups.map(group => {
              const items = state.results.filter(r => r.group === group);
              if (!items.length) return null;
              return (
                <li key={group} role="presentation">
                  <p className="px-3 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-wider text-gray-500" aria-hidden="true">{GROUP_LABEL[group]}</p>
                  <ul role="group" aria-label={GROUP_LABEL[group]}>
                    {items.map(result => {
                      index += 1;
                      const i = index;
                      return (
                        <li
                          key={`${result.group}:${result.kind || ''}:${result.id}`}
                          id={optionId(i)}
                          role="option"
                          aria-selected={i === active}
                          onMouseDown={e => { e.preventDefault(); pick(result); }}
                          onMouseEnter={() => setActive(i)}
                          className={`cursor-pointer px-3 py-2 ${i === active ? 'bg-brand-50 dark:bg-gray-700' : 'hover:bg-gray-50 dark:hover:bg-gray-700'}`}
                        >
                          <p className="text-sm font-medium text-gray-900 dark:text-gray-100">{result.title}</p>
                          {result.detail && <p className="text-xs text-gray-500">{result.detail}</p>}
                        </li>
                      );
                    })}
                  </ul>
                </li>
              );
            })}
          </ul>
          {state.status === 'ready' && state.results.length > 0 && (
            <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 border-t border-gray-100 px-3 pb-1 pt-2 dark:border-gray-700">
              {seeAllLinks.filter(link => state.results.some(link.covers)).map(link => (
                <button key={link.page} type="button" onClick={() => seeAll(link)} className="text-xs font-medium text-brand hover:underline dark:text-indigo-300">
                  {link.label}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
