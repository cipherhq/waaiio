/**
 * Left side menu (dashboard/menu requirements r5 F1–F10, F48, S1; Owner Q8 A),
 * built from one typed map.
 * - S1/B2: the map holds every page exactly once, in the §3.5 groups and order,
 *   at its routes.tsx address, with the permission key its RoleGuard uses.
 * - F4: each role sees exactly the pages ADMIN_PERMISSIONS lets it open.
 * - F2/Q8: groups open and close; the current group opens; choices are kept.
 * - F3/F7 links, current page, small-screen dialog. The layout is in nav-layout.test.tsx.
 */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ReactElement } from 'react';
import { MemoryRouter, useLocation } from 'react-router';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const s = vi.hoisted(() => ({ role: 'admin' as string }));
vi.mock('@/components/AdminLayout', () => ({ useAdminSession: () => ({ userId: 'u', email: 'e', role: s.role }) }));

import { AdminSidebar } from '@/components/AdminSidebar';
import { DASHBOARD_TAB, MENU_GROUPS_STORAGE_KEY, NAV_AREAS, canSeeTab, visibleAreas } from '@/lib/navMap';
import { ADMIN_PERMISSIONS } from '@/lib/permissions';
import type { AdminRole } from '@/lib/adminAuth';

const ROLES: AdminRole[] = ['admin', 'support', 'finance', 'operations'];
const allTabs = [DASHBOARD_TAB, ...NAV_AREAS.flatMap(a => a.tabs)];

/** Every page route in routes.tsx with the key its RoleGuard uses (null when unguarded). */
function routeGuards(): { guards: Map<string, string | null>; pathLines: number } {
  const src = readFileSync(join(__dirname, '..', 'routes.tsx'), 'utf8');
  const guards = new Map<string, string | null>();
  for (const m of src.matchAll(/\{\s*path:\s*'([^']+)',\s*(?:Component:\s*\w+|element:\s*<RoleGuard roles=\{ADMIN_PERMISSIONS\['([^']+)'\][^}]*\}>)/g)) {
    if (m[1] === '/login' || m[1] === '/' || m[1] === '*') continue;
    guards.set(`/${m[1]}`, m[2] ?? null);
  }
  // Every `path:` in the file is either read above or one of the three non-page routes.
  const pathLines = [...src.matchAll(/\bpath:\s*['"]/g)].length - 3;
  return { guards, pathLines };
}

/** Requirements r5 §3.5: every group's pages, in order. #1641 adds Ace spend (admin only). */
const EXPECTED: Record<string, string[]> = {
  Shops: ['Accounts', 'Onboard Customer', 'WhatsApp Setup Assistance', 'Channel Changes', 'Verification', 'WhatsApp Channels', 'Category Templates', 'Demo Requests'],
  People: ['Customers', 'Users', 'Support', 'Chat History', 'Customer documents', 'Sign-in help'],
  'Sales & bookings': ['Bookings', 'Orders', 'Waaiio Delivery', 'Delivery riders', 'Delivery desk', 'Rider payouts', 'Class Sessions', 'Tickets', 'Events', 'Queue Mgmt', 'Surveys', 'Giving', 'Instant Win'],
  Money: ['Payments', 'Bank Transfers', 'Late payments', 'Provider refunds & disputes', 'Payouts', 'Finance', 'Subscriptions', 'Recurring', 'Fee Invoices', 'Messaging Credits', 'Conversation Usage'],
  'Messages & bot': ['Bot Management', 'Bot Dropoffs', 'Bot Keywords', 'Engagement', 'WA Templates', 'Notifications', 'Broadcasts', 'LLM Logs', 'AI Setup Log', 'AI Usage', 'Ace spend', 'AI Marketplace'],
  Marketing: ['Campaigns', 'Platform Campaigns', 'Launch Subscribers', 'Site Announcement', 'Content Management'],
  Resellers: ['Resellers', 'Reseller Financials', 'Reseller Payouts', 'Agents'],
  'Safety & system': ['Alerts', 'Platform Settings', 'Permissions', 'Admin Team', 'Audit Log', 'Impersonation', 'Impersonation Audit', 'System Health', 'Countries', 'My Passkeys'],
};

/** §3.5 "What each role sees" (Dashboard included). */
const ROLE_PAGE_COUNT: Record<AdminRole, number> = { admin: 70, operations: 27, support: 14, finance: 18 };

function Where() { return <p data-testid="where">{useLocation().pathname}</p>; }
function renderAt(path: string, ui: ReactElement) {
  return render(<MemoryRouter initialEntries={[path]}>{ui}<Where /></MemoryRouter>);
}
const where = () => screen.getByTestId('where').textContent;
const desktop = () => screen.getByRole('navigation', { name: 'Admin menu' });
const groupButton = (name: string, scope: HTMLElement = desktop()) => within(scope).getByRole('button', { name });
const openAll = (scope: HTMLElement = desktop()) => {
  for (const b of within(scope).getAllByRole('button')) if (b.getAttribute('aria-expanded') === 'false') fireEvent.click(b);
};
const links = (scope: HTMLElement = desktop()) => within(scope).getAllByRole('link').map(l => l.textContent);

beforeEach(() => { localStorage.clear(); });
afterEach(() => { cleanup(); s.role = 'admin'; });

describe('S1/B2: one typed map, in step with routes.tsx and §3.5', () => {
  it('holds Dashboard plus the 70 pages in 8 groups, in the Owner\'s order', () => {
    expect(DASHBOARD_TAB).toMatchObject({ label: 'Dashboard', path: '/dashboard', permissionKey: null });
    expect(Object.fromEntries(NAV_AREAS.map(a => [a.label, a.tabs.map(t => t.label)]))).toEqual(EXPECTED);
    expect(NAV_AREAS.map(a => a.label)).toEqual(['Shops', 'People', 'Sales & bookings', 'Money', 'Messages & bot', 'Marketing', 'Resellers', 'Safety & system']);
    expect(allTabs).toHaveLength(70);
    expect(new Set(allTabs.map(t => t.path)).size).toBe(70);
  });

  it('every page in the map is a route, and every route page is in the map (no route left unread)', () => {
    const { guards, pathLines } = routeGuards();
    expect(guards.size).toBe(70);
    expect(pathLines).toBe(70);
    expect([...guards.keys()].sort()).toEqual(allTabs.map(t => t.path).sort());
  });

  it("each page's permission key is the key its RoleGuard uses (Dashboard has none)", () => {
    const { guards } = routeGuards();
    for (const tab of allTabs) expect([tab.path, tab.permissionKey]).toEqual([tab.path, guards.get(tab.path)]);
    for (const tab of allTabs) if (tab.permissionKey) expect(ADMIN_PERMISSIONS[tab.permissionKey], tab.path).toBeDefined();
  });
});

describe('F4: each role sees exactly what it can open', () => {
  for (const role of ROLES) it(`${role}: the menu lists exactly the pages ADMIN_PERMISSIONS allows (${ROLE_PAGE_COUNT[role]} with Dashboard)`, () => {
    s.role = role;
    renderAt('/dashboard', <AdminSidebar />);
    openAll();
    const shown = links();
    const expected = allTabs.filter(t => t.permissionKey === null || (ADMIN_PERMISSIONS[t.permissionKey] ?? []).includes(role)).map(t => t.label);
    expect([...shown].sort()).toEqual([...expected].sort());
    expect(shown).toHaveLength(ROLE_PAGE_COUNT[role]);
  });

  for (const role of ROLES) it(`${role}: only groups with a page this role can open are shown`, () => {
    s.role = role;
    renderAt('/dashboard', <AdminSidebar />);
    const groups = within(desktop()).getAllByRole('button').map(b => b.textContent);
    expect(groups).toEqual(visibleAreas(role).map(a => a.label));
    for (const area of NAV_AREAS) expect(groups.includes(area.label), `${role} / ${area.label}`).toBe(area.tabs.some(t => canSeeTab(t, role)));
  });

  it('finance: Sales & bookings, Money, Resellers and Safety & system only', () => {
    s.role = 'finance';
    renderAt('/dashboard', <AdminSidebar />);
    expect(within(desktop()).getAllByRole('button').map(b => b.textContent)).toEqual(['Sales & bookings', 'Money', 'Resellers', 'Safety & system']);
    expect(visibleAreas('finance').find(a => a.key === 'sales')!.tabs.map(t => t.label)).toEqual(['Waaiio Delivery', 'Delivery riders', 'Delivery desk', 'Rider payouts', 'Giving']);
  });
});

describe('F1/F3: Dashboard pinned at the top; links go to the existing addresses', () => {
  it('Dashboard is the first link, outside any group, and marked on /dashboard', () => {
    renderAt('/dashboard', <AdminSidebar />);
    const first = within(desktop()).getAllByRole('link')[0];
    expect(first).toHaveTextContent('Dashboard');
    expect(first).toHaveAttribute('href', '/dashboard');
    expect(first).toHaveAttribute('aria-current', 'page');
    expect(first.closest('section')).toBeNull();
  });

  it('the current page is marked, its group is open, and the other groups start closed', () => {
    renderAt('/payouts', <AdminSidebar />);
    expect(groupButton('Money')).toHaveAttribute('aria-expanded', 'true');
    expect(within(desktop()).getByRole('link', { name: 'Payouts' })).toHaveAttribute('aria-current', 'page');
    expect(within(desktop()).getByRole('link', { name: 'Dashboard' })).not.toHaveAttribute('aria-current');
    expect(groupButton('Marketing')).toHaveAttribute('aria-expanded', 'false');
    expect(within(desktop()).queryByRole('link', { name: 'Campaigns' })).toBeNull();
  });

  it("a page's own sub-path marks that page", () => {
    renderAt('/payments/abc', <AdminSidebar />);
    expect(within(desktop()).getByRole('link', { name: 'Payments' })).toHaveAttribute('aria-current', 'page');
  });

  it('page links go to the page at its existing address, and following one navigates', () => {
    renderAt('/dashboard', <AdminSidebar />);
    fireEvent.click(groupButton('Resellers'));
    const link = within(desktop()).getByRole('link', { name: 'Reseller Payouts' });
    expect(link).toHaveAttribute('href', '/reseller-payouts');
    fireEvent.click(link);
    expect(where()).toBe('/reseller-payouts');
  });

  it('moved pages keep their addresses: Alerts, Customer documents, Engagement and the reseller pages', () => {
    renderAt('/dashboard', <AdminSidebar />);
    openAll();
    for (const [label, path] of [['Alerts', '/alerts'], ['Customer documents', '/reports'], ['Engagement', '/engagement'], ['Resellers', '/resellers'], ['Reseller Financials', '/reseller-financials']]) {
      expect(within(desktop()).getByRole('link', { name: label }), label).toHaveAttribute('href', path);
    }
  });
});

describe('F2 / Owner Q8 A: groups open and close, and the choice is kept on this computer', () => {
  it('a group heading is a button that opens and closes its list (aria-expanded, aria-controls)', () => {
    renderAt('/dashboard', <AdminSidebar />);
    const shops = groupButton('Shops');
    expect(shops).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(shops);
    expect(shops).toHaveAttribute('aria-expanded', 'true');
    const list = document.getElementById(shops.getAttribute('aria-controls')!)!;
    expect(within(list).getAllByRole('link').map(l => l.textContent)).toEqual(EXPECTED.Shops);
    fireEvent.click(shops);
    expect(shops).toHaveAttribute('aria-expanded', 'false');
    // The list stays in the page for aria-controls, hidden while closed.
    expect(document.getElementById(shops.getAttribute('aria-controls')!)).toHaveAttribute('hidden');
    expect(within(desktop()).queryByRole('link', { name: 'Accounts' })).toBeNull();
  });

  it('open and closed groups are remembered and restored', () => {
    renderAt('/dashboard', <AdminSidebar />);
    fireEvent.click(groupButton('Marketing'));
    expect(JSON.parse(localStorage.getItem(MENU_GROUPS_STORAGE_KEY)!)).toMatchObject({ marketing: true });
    cleanup();
    renderAt('/dashboard', <AdminSidebar />);
    expect(groupButton('Marketing')).toHaveAttribute('aria-expanded', 'true');
    expect(groupButton('Shops')).toHaveAttribute('aria-expanded', 'false');
  });

  it('arriving on a page opens its group even if it was closed last time; other choices stay', () => {
    localStorage.setItem(MENU_GROUPS_STORAGE_KEY, JSON.stringify({ money: false, marketing: true }));
    renderAt('/payouts', <AdminSidebar />);
    expect(groupButton('Money')).toHaveAttribute('aria-expanded', 'true');
    expect(groupButton('Marketing')).toHaveAttribute('aria-expanded', 'true');
    expect(JSON.parse(localStorage.getItem(MENU_GROUPS_STORAGE_KEY)!)).toMatchObject({ money: true, marketing: true });
  });

  it('a broken saved value is ignored and the menu still works', () => {
    localStorage.setItem(MENU_GROUPS_STORAGE_KEY, '{not json');
    renderAt('/dashboard', <AdminSidebar />);
    expect(groupButton('Shops')).toHaveAttribute('aria-expanded', 'false');
  });

  it('keyboard: Enter opens a focused group heading and Space closes it', async () => {
    const user = userEvent.setup();
    renderAt('/dashboard', <AdminSidebar />);
    const people = groupButton('People');
    people.focus();
    await user.keyboard('{Enter}');
    expect(people).toHaveAttribute('aria-expanded', 'true');
    expect(within(desktop()).getByRole('link', { name: 'Customers' })).toBeTruthy();
    await user.keyboard(' ');
    expect(people).toHaveAttribute('aria-expanded', 'false');
  });

  it('browser storage that throws: groups still open and close, nothing breaks', () => {
    const throwing = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); }, removeItem() {}, clear() {}, key: () => null, length: 0 };
    vi.stubGlobal('localStorage', throwing);
    try {
      renderAt('/payouts', <AdminSidebar />);
      expect(groupButton('Money')).toHaveAttribute('aria-expanded', 'true');
      fireEvent.click(groupButton('Shops'));
      expect(groupButton('Shops')).toHaveAttribute('aria-expanded', 'true');
      fireEvent.click(groupButton('Shops'));
      expect(groupButton('Shops')).toHaveAttribute('aria-expanded', 'false');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('F7: the small-screen menu', () => {
  it('is a dialog that takes focus and closes on Escape', () => {
    const onClose = vi.fn();
    renderAt('/dashboard', <AdminSidebar mobileOpen onClose={onClose} />);
    expect(screen.getByRole('dialog', { name: 'Admin menu' })).toHaveAttribute('aria-modal', 'true');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close menu' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });

  it('holds the same Dashboard link and groups; picking a page navigates and closes the menu', () => {
    const onClose = vi.fn();
    renderAt('/dashboard', <AdminSidebar mobileOpen onClose={onClose} />);
    const menu = screen.getByRole('navigation', { name: 'Admin pages' });
    expect(within(menu).getByRole('link', { name: 'Dashboard' })).toHaveAttribute('href', '/dashboard');
    fireEvent.click(groupButton('Sales & bookings', menu));
    fireEvent.click(within(menu).getByRole('link', { name: 'Bookings' }));
    expect(where()).toBe('/bookings');
    expect(onClose).toHaveBeenCalled();
  });

  it('element ids stay unique with both menus in the page', () => {
    renderAt('/payouts', <AdminSidebar mobileOpen onClose={() => {}} />);
    const ids = [...document.querySelectorAll('[id]')].map(e => e.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
