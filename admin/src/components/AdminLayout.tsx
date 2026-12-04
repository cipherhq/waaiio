import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { Outlet, useNavigate, useLocation } from 'react-router';
import { requireAdminSession, type AdminSession } from '@/lib/adminAuth';
import { supabase } from '@/lib/supabase';
import { loadCountries } from '@/lib/countries';
import { AdminSidebar } from './AdminSidebar';
import { IdleTimeout } from './IdleTimeout';
import { EnvironmentIdentityBar } from './EnvironmentIdentityBar';
import { AuditFailureNotice } from './AuditFailureNotice';
import { AreaTabs } from './AreaTabs';
import { QuickSearch } from './QuickSearch';
import { LogOut, Moon, Sun } from 'lucide-react';

const AdminSessionContext = createContext<AdminSession | null>(null);

export function useAdminSession(): AdminSession | null {
  return useContext(AdminSessionContext);
}

export function AdminLayout() {
  const [checking, setChecking] = useState(true);
  const [session, setSession] = useState<AdminSession | null>(null);
  const [mobileOpen, setMobileOpen] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  // Closing the small-screen menu hands focus back to the button that opened it.
  const closeMenu = useCallback(() => { setMobileOpen(false); menuButton.current?.focus(); }, []);
  const navigate = useNavigate();
  const location = useLocation();

  // Load saved theme preference
  useEffect(() => {
    const stored = localStorage.getItem('admin-theme');
    const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    if (stored === 'dark' || (!stored && prefersDark)) {
      document.documentElement.classList.add('dark');
    }
  }, []);

  useEffect(() => {
    let cancelled = false;

    loadCountries();

    const verify = async () => {
      try {
        const adminSession = await requireAdminSession();
        if (!cancelled) setSession(adminSession);
      } catch {
        if (!cancelled) {
          setSession(null);
          navigate('/login', { replace: true, state: { from: location.pathname } });
        }
      } finally {
        if (!cancelled) setChecking(false);
      }
    };

    verify();

    const { data: authSub } = supabase.auth.onAuthStateChange(() => {
      verify();
    });

    return () => {
      cancelled = true;
      authSub.subscription.unsubscribe();
    };
  }, [location.pathname, navigate]);

  // Close sidebar on route change
  useEffect(() => {
    setMobileOpen(false);
  }, [location.pathname]);

  if (checking) {
    return (
      <div className="min-h-screen bg-white flex items-center justify-center">
        <p className="text-gray-500">Checking admin access...</p>
      </div>
    );
  }

  if (!session) return null;

  return (
    <AdminSessionContext.Provider value={session}>
      <div className="flex h-screen bg-gray-50 overflow-hidden">
        <AdminSidebar mobileOpen={mobileOpen} onClose={closeMenu} />
        <IdleTimeout />
        <div className="flex-1 flex flex-col overflow-hidden">
          {/* Top bar (admin redesign F6): menu on small screens, dark mode and Sign out everywhere */}
          <header className="flex shrink-0 items-center gap-3 border-b border-gray-200 bg-white px-4 py-2 dark:border-gray-700 dark:bg-gray-900">
            <button
              ref={menuButton}
              onClick={() => setMobileOpen(true)}
              aria-expanded={mobileOpen}
              className="rounded-lg p-1.5 transition hover:bg-gray-100 lg:hidden"
              aria-label="Open menu"
            >
              <svg className="h-6 w-6 text-gray-600" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6h16M4 12h16M4 18h16" />
              </svg>
            </button>
            <img src="/logo.png" alt="Waaiio" className="h-6 lg:hidden" />
            <p className="hidden text-xs text-gray-400 sm:block">Admin Console</p>
            <div className="mx-2 flex-1"><QuickSearch /></div>
            <div className="ml-auto flex items-center gap-1">
              <button
                onClick={() => {
                  const isDark = document.documentElement.classList.toggle('dark');
                  localStorage.setItem('admin-theme', isDark ? 'dark' : 'light');
                }}
                className="flex items-center gap-2 rounded-lg px-3 py-1.5 text-sm text-gray-500 transition hover:bg-gray-100 dark:hover:bg-gray-800"
              >
                <Sun className="hidden h-4 w-4 dark:block" aria-hidden="true" />
                <Moon className="block h-4 w-4 dark:hidden" aria-hidden="true" />
                {/* On small screens the words stay for screen readers only, leaving room for search. */}
                <span className="sr-only sm:not-sr-only">
                  <span className="hidden dark:inline">Light Mode</span>
                  <span className="inline dark:hidden">Dark Mode</span>
                </span>
              </button>
              <button
                onClick={async () => { await supabase.auth.signOut(); navigate('/login'); }}
                className="flex items-center gap-2 rounded-lg px-3 py-1.5 text-sm text-gray-500 transition hover:bg-red-50 hover:text-red-600"
              >
                <LogOut className="h-4 w-4" aria-hidden="true" />
                <span className="sr-only sm:not-sr-only">Sign Out</span>
              </button>
            </div>
          </header>
          <EnvironmentIdentityBar />
          <AreaTabs />
          <main className="flex-1 overflow-y-auto p-4 sm:p-6 lg:p-8">
            <AuditFailureNotice />
            <Outlet />
          </main>
        </div>
      </div>
    </AdminSessionContext.Provider>
  );
}
