'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { createClient } from '@/lib/supabase/client';

interface MobileMenuProps {
  isOpen: boolean;
  onClose: () => void;
  links: { href: string; label: string }[];
  loggedIn: boolean;
}

const ROW =
  'flex min-h-[52px] w-full items-center border-t border-white/20 text-left text-lg font-semibold underline-offset-[6px] hover:underline';

/** Phone and tablet menu: a sheet under the header. Sign-up and Dashboard stay visible in the header itself. */
export default function MobileMenu({ isOpen, onClose, links, loggedIn }: MobileMenuProps) {
  const pathname = usePathname();

  if (!isOpen) return null;

  return (
    <nav
      id="site-menu"
      aria-label="Menu"
      className="fixed inset-x-0 z-40 max-h-[calc(100dvh-4rem)] overflow-y-auto bg-site-purple px-5 pb-3.5 pt-1 text-white shadow-xl shadow-site-ink/30 lg:hidden [&_:focus-visible]:outline-site-yellow"
      style={{ top: 'calc(var(--announcement-h, 0px) + 4rem)' }}
    >
      {links.map((link) => (
        <Link
          key={link.href}
          href={link.href}
          onClick={onClose}
          aria-current={pathname === link.href ? 'page' : undefined}
          className={`${ROW} ${pathname === link.href ? 'underline decoration-site-yellow decoration-2' : ''}`}
        >
          {link.label}
        </Link>
      ))}
      {loggedIn ? (
        <button
          onClick={async () => {
            const supabase = createClient();
            await supabase.auth.signOut();
            onClose();
            window.location.href = '/';
          }}
          className={ROW}
        >
          Log out
        </button>
      ) : (
        <Link href="/login" onClick={onClose} className={ROW}>
          Log in
        </Link>
      )}
    </nav>
  );
}
