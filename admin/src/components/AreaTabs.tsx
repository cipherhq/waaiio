import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { ChevronDown } from 'lucide-react';
import { useAdminSession } from './AdminLayout';
import { locate, visibleAreas } from '@/lib/navMap';
import type { AdminRole } from '@/lib/adminAuth';

/** Tabs shown in the row (F4): fewer on narrower large screens so the row always fits. */
export const VISIBLE_TABS_LG = 4;
export const VISIBLE_TABS_XL = 6;
const XL_QUERY = '(min-width: 1280px)';

function useWideScreen(): boolean {
  const [wide, setWide] = useState(() => typeof window !== 'undefined' && !!window.matchMedia?.(XL_QUERY).matches);
  useEffect(() => {
    const media = window.matchMedia?.(XL_QUERY);
    if (!media) return;
    const update = () => setWide(media.matches);
    media.addEventListener?.('change', update);
    return () => media.removeEventListener?.('change', update);
  }, []);
  return wide;
}

/**
 * Admin redesign step 3 (F2, F4, F5, S8): the current area's name and its pages
 * as tabs — links to each page at its existing address. On large screens up to
 * 4 (or 6 on wide screens) show in the row, the current page always among
 * them, and the rest are under "More"; on small screens the pages are a
 * drop-down.
 */
export function AreaTabs() {
  const navigate = useNavigate();
  const location = useLocation();
  const session = useAdminSession();
  const role = (session?.role || 'support') as AdminRole;
  const current = locate(visibleAreas(role), location.pathname);
  const wide = useWideScreen();
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  const moreButton = useRef<HTMLButtonElement>(null);

  useEffect(() => { setMoreOpen(false); }, [location.pathname]);
  useEffect(() => {
    if (!moreOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setMoreOpen(false); moreButton.current?.focus(); }
    };
    const onClick = (event: MouseEvent) => { if (!moreRef.current?.contains(event.target as Node)) setMoreOpen(false); };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onClick);
    return () => { document.removeEventListener('keydown', onKey); document.removeEventListener('mousedown', onClick); };
  }, [moreOpen]);

  if (!current) return null;
  const { area, tab: activeTab } = current;
  const limit = wide ? VISIBLE_TABS_XL : VISIBLE_TABS_LG;

  // The current page is always visible in the row, even if it would fall under "More".
  let shown = area.tabs.slice(0, limit);
  if (!shown.includes(activeTab)) shown = [...area.tabs.slice(0, limit - 1), activeTab];
  const more = area.tabs.filter(tab => !shown.includes(tab));
  const moreId = `more-${area.key}`;

  return (
    <div className="shrink-0 border-b border-gray-200 bg-white px-4 pt-3 sm:px-6 lg:px-8 dark:border-gray-700 dark:bg-gray-900">
      <p className="text-xs font-semibold uppercase tracking-wider text-gray-500">{area.label}</p>

      {/* Small screens: a drop-down of the area's pages */}
      <div className="py-2 lg:hidden">
        <label className="sr-only" htmlFor="area-page-select">{area.label} pages</label>
        <select
          id="area-page-select"
          value={activeTab.path}
          onChange={e => navigate(e.target.value)}
          className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-800 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100"
        >
          {area.tabs.map(tab => <option key={tab.path} value={tab.path}>{tab.label}</option>)}
        </select>
      </div>

      {/* Large screens: tab links, the rest under "More" */}
      <nav aria-label={`${area.label} pages`} className="hidden items-end gap-1 lg:flex">
        {shown.map(tab => {
          const active = tab === activeTab;
          return (
            <Link
              key={tab.path}
              to={tab.path}
              aria-current={active ? 'page' : undefined}
              className={`whitespace-nowrap border-b-2 px-3 py-2 text-sm transition ${active ? 'border-brand font-semibold text-brand' : 'border-transparent text-gray-600 hover:text-gray-900 dark:text-gray-300 dark:hover:text-white'}`}
            >
              {tab.label}
            </Link>
          );
        })}
        {more.length > 0 && (
          <div className="relative" ref={moreRef}>
            <button
              ref={moreButton}
              onClick={() => setMoreOpen(open => !open)}
              aria-expanded={moreOpen}
              aria-controls={moreId}
              className="flex items-center gap-1 border-b-2 border-transparent px-3 py-2 text-sm text-gray-600 hover:text-gray-900 dark:text-gray-300"
            >
              More <ChevronDown className="h-4 w-4" aria-hidden="true" />
            </button>
            {moreOpen && (
              <ul id={moreId} className="absolute right-0 top-full z-30 mt-1 min-w-[14rem] rounded-lg border border-gray-200 bg-white py-1 shadow-lg dark:border-gray-700 dark:bg-gray-800">
                {more.map(tab => (
                  <li key={tab.path}>
                    <Link to={tab.path} className="block w-full px-3 py-2 text-left text-sm text-gray-700 hover:bg-gray-50 dark:text-gray-200 dark:hover:bg-gray-700">
                      {tab.label}
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </nav>
    </div>
  );
}
