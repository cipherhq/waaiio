import { useEffect, useRef } from 'react';
import { Link, useLocation } from 'react-router';
import { X } from 'lucide-react';
import { useAdminSession } from './AdminLayout';
import { locate, visibleAreas, type NavArea } from '@/lib/navMap';
import type { AdminRole } from '@/lib/adminAuth';

interface AdminSidebarProps {
  mobileOpen?: boolean;
  onClose?: () => void;
}

/**
 * Admin redesign step 3 (F1–F3, F5, S8): an icon rail of areas with visible
 * text labels. Each area is a link to its first page the role can see, at that
 * page's existing address. On small screens the rail is a menu (a dialog that
 * takes focus, closes on Escape and hands focus back) listing every area and
 * its pages. Areas and pages a role cannot open are hidden (display only; the
 * page guards and the server still decide access).
 */
export function AdminSidebar({ mobileOpen, onClose }: AdminSidebarProps) {
  const location = useLocation();
  const session = useAdminSession();
  const role = (session?.role || 'support') as AdminRole;
  const areas = visibleAreas(role);
  const current = locate(areas, location.pathname);
  const closeRef = useRef<HTMLButtonElement>(null);

  // The menu takes focus when it opens and closes on Escape.
  useEffect(() => {
    if (!mobileOpen) return;
    closeRef.current?.focus();
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose?.(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [mobileOpen, onClose]);

  return (
    <>
      {/* Desktop: icon rail */}
      <nav aria-label="Admin areas" className="hidden lg:flex w-24 xl:w-28 h-screen shrink-0 flex-col items-center border-r border-gray-200 bg-white py-4 dark:border-gray-700 dark:bg-gray-900">
        <img src="/logo.png" alt="Waaiio" className="mb-4 h-6" />
        <ul className="flex w-full flex-1 flex-col gap-1 overflow-y-auto px-2">
          {areas.map(area => (
            <li key={area.key}>
              <RailLink area={area} active={current?.area.key === area.key} />
            </li>
          ))}
        </ul>
      </nav>

      {/* Small screens: the same areas as a menu, each with its pages */}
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
            <nav aria-label="Admin pages" className="flex-1 space-y-4 overflow-y-auto p-4">
              {areas.map(area => (
                <section key={area.key} aria-labelledby={`menu-${area.key}`}>
                  <h2 id={`menu-${area.key}`} className="mb-1 flex items-center gap-2 px-2 text-xs font-semibold uppercase tracking-wider text-gray-500">
                    <area.icon className="h-3.5 w-3.5" aria-hidden="true" />
                    {area.label}
                  </h2>
                  <ul className="space-y-0.5">
                    {area.tabs.map(tab => {
                      const active = current?.tab.path === tab.path;
                      return (
                        <li key={tab.path}>
                          <Link
                            to={tab.path}
                            onClick={onClose}
                            aria-current={active ? 'page' : undefined}
                            className={`block w-full rounded-lg px-3 py-2 text-left text-sm transition ${active ? 'bg-brand-50 font-semibold text-brand' : 'text-gray-700 hover:bg-gray-50 dark:text-gray-200 dark:hover:bg-gray-800'}`}
                          >
                            {tab.label}
                          </Link>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              ))}
            </nav>
          </div>
        </div>
      )}
    </>
  );
}

function RailLink({ area, active }: { area: NavArea; active: boolean }) {
  const Icon = area.icon;
  return (
    <Link
      to={area.tabs[0].path}
      aria-current={active ? 'true' : undefined}
      title={area.label}
      className={`flex w-full flex-col items-center gap-1 rounded-xl px-1 py-2 text-center transition ${active ? 'bg-brand-50 text-brand' : 'text-gray-500 hover:bg-gray-50 hover:text-gray-800 dark:hover:bg-gray-800 dark:hover:text-gray-100'}`}
    >
      <Icon className="h-5 w-5" aria-hidden="true" />
      <span className={`text-xs leading-tight ${active ? 'font-semibold' : ''}`}>{area.label}</span>
    </Link>
  );
}
