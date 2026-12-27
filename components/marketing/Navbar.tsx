'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { WaaiioMark } from './WaaiioLogo';
import MobileMenu from './MobileMenu';
import { createClient } from '@/lib/supabase/client';

// White Label lives in the footer.
const NAV_LINKS = [
  { href: '/features', label: 'Features' },
  { href: '/delivery', label: 'Delivery' },
  { href: '/directory', label: 'Directory' },
  { href: '/pricing', label: 'Pricing' },
  { href: '/faq', label: 'FAQ' },
  { href: '/help', label: 'Help' },
];

const CTA =
  'inline-flex min-h-[44px] items-center whitespace-nowrap rounded-[10px] bg-site-yellow px-4 text-[15.5px] font-semibold text-site-ink-warm transition-colors hover:bg-site-yellow-light sm:px-5';
const PLAIN =
  'hidden min-h-[44px] items-center px-3.5 text-base font-medium underline-offset-[6px] hover:underline lg:inline-flex';

export default function Navbar() {
  const [menuOpen, setMenuOpen] = useState(false);
  const [loggedIn, setLoggedIn] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  const pathname = usePathname();

  useEffect(() => {
    const supabase = createClient();
    supabase.auth.getSession().then(({ data: { session } }) => {
      setLoggedIn(!!session);
    });
  }, []);

  useEffect(() => {
    if (!menuOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setMenuOpen(false);
      menuButton.current?.focus();
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [menuOpen]);

  // Reserve announcement space on the homepage.
  const isHeroPage = pathname === '/';

  return (
    <>
      <header
        className="fixed left-0 right-0 z-40 bg-site-purple text-white [&_:focus-visible]:outline-site-yellow"
        style={{ top: 'var(--announcement-h, 0px)' }}
      >
        {/* MobileMenu opens right under this row, so its top offset must match h-16. */}
        <div className="mx-auto flex h-16 max-w-[1320px] items-center gap-2 px-4 sm:px-6 lg:h-[72px] lg:px-14">
          <Link href="/" className="flex min-h-[44px] items-center" aria-label="Waaiio home">
            <WaaiioMark className="h-7 w-auto sm:h-[30px]" />
          </Link>

          {/* Desktop links */}
          <nav aria-label="Main" className="ml-7 hidden lg:flex">
            {NAV_LINKS.map((link) => (
              <Link
                key={link.href}
                href={link.href}
                aria-current={pathname === link.href ? 'page' : undefined}
                className={`inline-flex min-h-[44px] items-center px-3.5 text-base font-medium decoration-2 underline-offset-[6px] hover:underline ${
                  pathname === link.href ? 'underline decoration-site-yellow' : ''
                }`}
              >
                {link.label}
              </Link>
            ))}
          </nav>

          <div className="ml-auto flex items-center gap-2">
            {loggedIn ? (
              <>
                <button
                  onClick={async () => {
                    const supabase = createClient();
                    await supabase.auth.signOut();
                    window.location.href = '/';
                  }}
                  className={PLAIN}
                >
                  Log out
                </button>
                <Link href="/dashboard" className={CTA}>
                  Dashboard
                </Link>
              </>
            ) : (
              <>
                <Link href="/login" className={PLAIN}>
                  Log in
                </Link>
                <Link href="/get-started" className={CTA}>
                  Start free
                </Link>
              </>
            )}

            <button
              ref={menuButton}
              onClick={() => setMenuOpen((open) => !open)}
              className="grid h-11 w-11 place-items-center rounded-[10px] bg-white/[.16] transition-colors hover:bg-white/25 lg:hidden"
              aria-label="Menu"
              aria-expanded={menuOpen}
              aria-controls={menuOpen ? 'site-menu' : undefined}
            >
              <svg aria-hidden="true" className="h-6 w-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeWidth={2.4} d="M3 6h18M3 12h18M3 18h18" />
              </svg>
            </button>
          </div>
        </div>
      </header>

      {/* The announcement is fixed and therefore does not reserve document flow.
          On the homepage, reserve exactly its measured height so the existing
          hero padding can continue to account for the fixed navbar itself. */}
      {isHeroPage && (
        <div
          aria-hidden="true"
          className="w-full shrink-0"
          style={{ height: 'var(--announcement-h, 0px)' }}
        />
      )}

      <MobileMenu
        isOpen={menuOpen}
        onClose={() => setMenuOpen(false)}
        links={NAV_LINKS}
        loggedIn={loggedIn}
      />
    </>
  );
}
