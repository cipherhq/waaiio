import { useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router';
import { ChevronDown, X } from 'lucide-react';
import { useAdminSession } from './AdminLayout';
import { DASHBOARD_TAB, MENU_GROUPS_STORAGE_KEY, locate, visibleAreas, type NavArea } from '@/lib/navMap';
import type { AdminRole } from '@/lib/adminAuth';

interface AdminSidebarProps {
  mobileOpen?: boolean;
  onClose?: () => void;
}

type OpenGroups = Record<string, boolean>;

function readOpenGroups(): OpenGroups {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(MENU_GROUPS_STORAGE_KEY) || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter(([, v]) => typeof v === 'boolean')) as OpenGroups;
  } catch {
    return {};
  }
}

function saveOpenGroups(groups: OpenGroups) {
  try { localStorage.setItem(MENU_GROUPS_STORAGE_KEY, JSON.stringify(groups)); } catch { /* storage unavailable: the menu still works */ }
}

/**
 * Which groups are open (Q8 A): the group of the current page opens whenever
 * you arrive on one of its pages; every other group stays as you last left it
 * on this computer. Groups start closed.
 */
function useOpenGroups(currentKey: string | undefined) {
  // The current group is open from the first paint (no flash of a closed group).
  const [open, setOpen] = useState<OpenGroups>(() => {
    const saved = readOpenGroups();
    return currentKey ? { ...saved, [currentKey]: true } : saved;
  });
  const update = (change: (prev: OpenGroups) => OpenGroups) =>
    setOpen(prev => { const next = change(prev); saveOpenGroups(next); return next; });
  useEffect(() => {
    if (currentKey) update(prev => ({ ...prev, [currentKey]: true }));
  }, [currentKey]);
  return { open, toggle: (key: string) => update(prev => ({ ...prev, [key]: !prev[key] })) };
}

/**
 * Left side menu (dashboard/menu requirements r5 F1–F10, F48, S1): the
 * Dashboard link pinned at the top, then up to 8 groups. A group heading
 * opens and closes its list of page links. Pages and groups a role cannot
 * open are hidden (display only; the page guards and the server still decide
 * access). On small screens the same menu is a dialog that takes focus,
 * closes on Escape and hands focus back.
 */
export function AdminSidebar({ mobileOpen, onClose }: AdminSidebarProps) {
  const location = useLocation();
  const session = useAdminSession();
  const role = (session?.role || 'support') as AdminRole;
  const areas = visibleAreas(role);
  const current = locate(areas, location.pathname);
  const { open, toggle } = useOpenGroups(current?.area.key);
  const closeRef = useRef<HTMLButtonElement>(null);

  // The small-screen menu takes focus when it opens and closes on Escape.
  useEffect(() => {
    if (!mobileOpen) return;
    closeRef.current?.focus();
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose?.(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [mobileOpen, onClose]);

  const menu = (idPrefix: string, onPick?: () => void) => (
    <MenuContent areas={areas} pathname={location.pathname} currentPath={current?.tab.path} open={open} toggle={toggle} idPrefix={idPrefix} onPick={onPick} />
  );

  return (
    <>
      {/* Large screens: the left side menu */}
      <nav aria-label="Admin menu" className="hidden h-screen w-64 shrink-0 flex-col border-r border-gray-200 bg-white dark:border-gray-700 dark:bg-gray-900 lg:flex">
        <div className="shrink-0 px-5 py-4">
          <img src="/logo.png" alt="Waaiio" className="h-6" />
        </div>
        <div className="flex-1 overflow-y-auto px-3 pb-4">{menu('menu')}</div>
      </nav>

      {/* Small screens: the same menu as a dialog */}
      {mobileOpen && (
        <div className="fixed inset-0 z-40 lg:hidden">
          <div className="absolute inset-0 bg-black/30" onClick={onClose} aria-hidden="true" />
          <div role="dialog" aria-modal="true" aria-label="Admin menu" className="absolute inset-y-0 left-0 flex w-72 flex-col bg-white shadow-xl dark:bg-gray-900">
            <div className="flex items-center justify-between border-b border-gray-200 p-4 dark:border-gray-700">
              <img src="/logo.png" alt="Waaiio" className="h-6" />
              <button ref={closeRef} onClick={onClose} aria-label="Close menu" className="rounded-lg p-1.5 hover:bg-gray-100 dark:hover:bg-gray-800">
                <X className="h-5 w-5 text-gray-600" aria-hidden="true" />
              </button>
            </div>
            <nav aria-label="Admin pages" className="flex-1 overflow-y-auto p-3">{menu('mobile-menu', onClose)}</nav>
          </div>
        </div>
      )}
    </>
  );
}

interface MenuContentProps {
  areas: NavArea[];
  pathname: string;
  currentPath: string | undefined;
  open: OpenGroups;
  toggle: (key: string) => void;
  /** Keeps element ids unique when the large and small menus are both in the page. */
  idPrefix: string;
  onPick?: () => void;
}

function MenuContent({ areas, pathname, currentPath, open, toggle, idPrefix, onPick }: MenuContentProps) {
  const dashboardActive = pathname === DASHBOARD_TAB.path || pathname.startsWith(`${DASHBOARD_TAB.path}/`);
  return (
    <div className="space-y-1">
      <PageLink label={DASHBOARD_TAB.label} path={DASHBOARD_TAB.path} icon={DASHBOARD_TAB.icon} active={dashboardActive} onPick={onPick} strong />
      {areas.map(area => {
        const isOpen = !!open[area.key];
        const listId = `${idPrefix}-${area.key}`;
        const Icon = area.icon;
        const hasCurrent = area.tabs.some(tab => tab.path === currentPath);
        return (
          <section key={area.key} className="pt-1">
            <h2>
              <button
                type="button"
                onClick={() => toggle(area.key)}
                aria-expanded={isOpen}
                aria-controls={listId}
                className={`flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-xs font-semibold uppercase tracking-wider transition hover:bg-gray-50 dark:hover:bg-gray-800 ${hasCurrent ? 'text-brand' : 'text-gray-500 dark:text-gray-400'}`}
              >
                <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="flex-1">{area.label}</span>
                <ChevronDown className={`h-4 w-4 shrink-0 transition-transform ${isOpen ? 'rotate-180' : ''}`} aria-hidden="true" />
              </button>
            </h2>
            {/* Always in the page so aria-controls points at it; `hidden` when the group is closed. */}
            <ul id={listId} hidden={!isOpen} className="mt-0.5 space-y-0.5">
              {area.tabs.map(tab => (
                <li key={tab.path}>
                  <PageLink label={tab.label} path={tab.path} icon={tab.icon} active={tab.path === currentPath} onPick={onPick} />
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

function PageLink({ label, path, icon: Icon, active, onPick, strong }: { label: string; path: string; icon: NavArea['icon']; active: boolean; onPick?: () => void; strong?: boolean }) {
  return (
    <Link
      to={path}
      onClick={onPick}
      aria-current={active ? 'page' : undefined}
      className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-sm transition ${active ? 'bg-brand-50 font-semibold text-brand' : `${strong ? 'font-medium ' : ''}text-gray-700 hover:bg-gray-50 dark:text-gray-200 dark:hover:bg-gray-800`}`}
    >
      <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
      <span>{label}</span>
    </Link>
  );
}
