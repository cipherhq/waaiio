/**
 * Admin redesign step 3 (requirements r5 F1–F6, S2, S3, S8): the icon rail,
 * area tabs, small-screen menu and top bar, built from one typed map.
 * - S2: the map holds every page exactly once, in the §5 order, at its
 *   routes.tsx address, with the permission key its RoleGuard uses.
 * - S3: each role sees exactly the pages ADMIN_PERMISSIONS lets it open.
 * - F2/F4/F5 and S8 keyboard behaviour. The top bar (F6) is in nav-layout.test.tsx.
 */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ReactElement } from 'react';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

const s = vi.hoisted(() => ({ role: 'admin' as string }));
vi.mock('@/components/AdminLayout', () => ({ useAdminSession: () => ({ userId: 'u', email: 'e', role: s.role }) }));

import { AdminSidebar } from '@/components/AdminSidebar';
import { AreaTabs, VISIBLE_TABS_LG, VISIBLE_TABS_XL } from '@/components/AreaTabs';
import { NAV_AREAS, canSeeTab, visibleAreas } from '@/lib/navMap';
import { ADMIN_PERMISSIONS } from '@/lib/permissions';
import type { AdminRole } from '@/lib/adminAuth';

const ROLES: AdminRole[] = ['admin', 'support', 'finance', 'operations'];
const allTabs = NAV_AREAS.flatMap(a => a.tabs);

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

/** Requirements r5 §5: every area's pages in order (the first one is what the area opens). */
const EXPECTED: Record<string, string[]> = {
  Home: ['Dashboard', 'Alerts', 'Reports', 'Engagement'],
  Shops: ['Accounts', 'Onboard Customer', 'WhatsApp Setup Assistance', 'Channel Changes', 'Verification', 'WhatsApp Channels', 'Category Templates', 'Demo Requests', 'Resellers'],
  People: ['Customers', 'Users', 'Support', 'Chat History', 'Sign-in help'],
  'Sales & bookings': ['Bookings', 'Orders', 'Class Sessions', 'Tickets', 'Events', 'Queue Mgmt', 'Surveys', 'Giving', 'Instant Win'],
  Money: ['Payments', 'Bank Transfers', 'Payouts', 'Finance', 'Subscriptions', 'Recurring', 'Fee Invoices', 'Reseller Financials', 'Reseller Payouts', 'Messaging Credits', 'Conversation Usage'],
  'Messages & bot': ['Bot Management', 'Bot Dropoffs', 'Bot Keywords', 'WA Templates', 'Notifications', 'Broadcasts', 'LLM Logs', 'AI Setup Log', 'AI Usage', 'AI Marketplace'],
  Marketing: ['Campaigns', 'Platform Campaigns', 'Launch Subscribers', 'Site Announcement', 'Content Management'],
  'Safety & system': ['Platform Settings', 'Permissions', 'Admin Team', 'Audit Log', 'Impersonation', 'Impersonation Audit', 'System Health', 'Countries', 'My Passkeys'],
};

function Where() { return <p data-testid="where">{useLocation().pathname}</p>; }
function renderAt(path: string, ui: ReactElement) {
  return render(<MemoryRouter initialEntries={[path]}>{ui}<Where /></MemoryRouter>);
}
const where = () => screen.getByTestId('where').textContent;
afterEach(() => { cleanup(); s.role = 'admin'; vi.unstubAllGlobals(); });

describe('S2: one typed map, in step with routes.tsx and §5', () => {
  it('holds the 62 pages of §5, in order, in 8 areas', () => {
    expect(Object.fromEntries(NAV_AREAS.map(a => [a.label, a.tabs.map(t => t.label)]))).toEqual(EXPECTED);
    expect(new Set(allTabs.map(t => t.path)).size).toBe(62);
  });

  it('every page in the map is a route, and every route page is in the map (no route left unread)', () => {
    const { guards, pathLines } = routeGuards();
    expect(guards.size).toBe(62);
    expect(pathLines).toBe(62);
    expect([...guards.keys()].sort()).toEqual(allTabs.map(t => t.path).sort());
  });

  it("each tab's permission key is the key its page's RoleGuard uses (Dashboard has none)", () => {
    const { guards } = routeGuards();
    for (const tab of allTabs) expect([tab.path, tab.permissionKey]).toEqual([tab.path, guards.get(tab.path)]);
    for (const tab of allTabs) if (tab.permissionKey) expect(ADMIN_PERMISSIONS[tab.permissionKey], tab.path).toBeDefined();
  });
});

describe('S3: each role sees exactly what it can open', () => {
  for (const role of ROLES) it(`${role}: the rail shows only areas with a page this role can open`, () => {
    s.role = role;
    renderAt('/dashboard', <AdminSidebar />);
    const rail = screen.getByRole('navigation', { name: 'Admin areas' });
    const shown = within(rail).getAllByRole('link').map(l => l.textContent);
    expect(shown).toEqual(visibleAreas(role).map(a => a.label));
    for (const area of NAV_AREAS) expect(shown.includes(area.label), `${role} / ${area.label}`).toBe(area.tabs.some(t => canSeeTab(t, role)));
  });

  for (const role of ROLES) it(`${role}: the menu lists exactly the pages ADMIN_PERMISSIONS allows`, () => {
    s.role = role;
    renderAt('/dashboard', <AdminSidebar mobileOpen onClose={() => {}} />);
    const pages = within(screen.getByRole('navigation', { name: 'Admin pages' })).getAllByRole('link').map(l => l.textContent);
    const expected = allTabs.filter(t => t.permissionKey === null || (ADMIN_PERMISSIONS[t.permissionKey] ?? []).includes(role)).map(t => t.label);
    expect(pages.sort()).toEqual(expected.sort());
  });

  it('finance: no Shops or People; Sales & bookings holds only Giving', () => {
    s.role = 'finance';
    renderAt('/dashboard', <AdminSidebar />);
    const rail = screen.getByRole('navigation', { name: 'Admin areas' });
    for (const hidden of ['Shops', 'People']) expect(within(rail).queryByRole('link', { name: new RegExp(hidden) })).toBeNull();
    expect(visibleAreas('finance').find(a => a.key === 'sales')!.tabs.map(t => t.label)).toEqual(['Giving']);
  });
});

describe('F2: each area is a link to its first page this role can see, at its existing address', () => {
  it('admin: Money links to Payments, and following it navigates', () => {
    renderAt('/dashboard', <AdminSidebar />);
    const money = screen.getByRole('link', { name: /Money/ });
    expect(money).toHaveAttribute('href', '/payments');
    fireEvent.click(money);
    expect(where()).toBe('/payments');
  });
  it('support: Money opens on Payments now that Payments is open to support (F28, step 6)', () => {
    s.role = 'support';
    renderAt('/dashboard', <AdminSidebar />);
    expect(screen.getByRole('link', { name: /Money/ })).toHaveAttribute('href', '/payments');
  });
  it('operations: People links to Customers', () => {
    s.role = 'operations';
    renderAt('/dashboard', <AdminSidebar />);
    expect(screen.getByRole('link', { name: /People/ })).toHaveAttribute('href', '/customers');
  });
  it('the current area is marked in the rail', () => {
    renderAt('/payouts', <AdminSidebar />);
    expect(screen.getByRole('link', { name: /Money/ })).toHaveAttribute('aria-current', 'true');
    expect(screen.getByRole('link', { name: /Home/ })).not.toHaveAttribute('aria-current');
  });
});

describe('F4/F5: area tabs', () => {
  const tabsRow = (name = 'Money pages') => within(screen.getByRole('navigation', { name })).getAllByRole('link').map(l => l.textContent);

  it(`shows ${VISIBLE_TABS_LG} tab links on narrower large screens; the rest are under More`, () => {
    renderAt('/payments', <AreaTabs />);
    expect(tabsRow()).toEqual(EXPECTED.Money.slice(0, VISIBLE_TABS_LG));
    const more = screen.getByRole('button', { name: /More/ });
    expect(more).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(more);
    expect(more).toHaveAttribute('aria-expanded', 'true');
    const list = document.getElementById(more.getAttribute('aria-controls')!)!;
    expect(within(list).getAllByRole('link').map(l => l.textContent)).toEqual(EXPECTED.Money.slice(VISIBLE_TABS_LG));
  });

  it(`shows ${VISIBLE_TABS_XL} on wide screens`, () => {
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q.includes('1280'), addEventListener() {}, removeEventListener() {} }));
    renderAt('/payments', <AreaTabs />);
    expect(tabsRow()).toEqual(EXPECTED.Money.slice(0, VISIBLE_TABS_XL));
  });

  it('the current page stays in the row even when it would be under More, and is marked', () => {
    renderAt('/conversation-usage', <AreaTabs />);
    const nav = screen.getByRole('navigation', { name: 'Money pages' });
    expect(within(nav).getByRole('link', { name: 'Conversation Usage' })).toHaveAttribute('aria-current', 'page');
  });

  it('tab and More links go to the page at its existing address', () => {
    renderAt('/payments', <AreaTabs />);
    const nav = screen.getByRole('navigation', { name: 'Money pages' });
    expect(within(nav).getByRole('link', { name: 'Payouts' })).toHaveAttribute('href', '/payouts');
    fireEvent.click(within(nav).getByRole('link', { name: 'Payouts' }));
    expect(where()).toBe('/payouts');
    fireEvent.click(screen.getByRole('button', { name: /More/ }));
    fireEvent.click(screen.getByRole('link', { name: 'Conversation Usage' }));
    expect(where()).toBe('/conversation-usage');
  });

  it('More closes with Escape and hands focus back to its button', () => {
    renderAt('/payments', <AreaTabs />);
    const more = screen.getByRole('button', { name: /More/ });
    fireEvent.click(more);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(more).toHaveAttribute('aria-expanded', 'false');
    expect(document.activeElement).toBe(more);
  });

  it('small screens: a drop-down of the area pages that navigates', () => {
    renderAt('/payments', <AreaTabs />);
    const select = screen.getByRole('combobox', { name: 'Money pages' }) as HTMLSelectElement;
    expect(select.value).toBe('/payments');
    fireEvent.change(select, { target: { value: '/finance' } });
    expect(where()).toBe('/finance');
  });

  it('only shows tabs the role can open (finance: no Messaging Credits)', () => {
    s.role = 'finance';
    renderAt('/payments', <AreaTabs />);
    const options = [...(screen.getByRole('combobox', { name: 'Money pages' }) as HTMLSelectElement).options].map(o => o.textContent);
    expect(options).not.toContain('Messaging Credits');
    expect(options).toContain('Payouts');
  });

  it('a page a role cannot see shows no tabs (the page guard still decides access)', () => {
    s.role = 'support';
    const { container } = renderAt('/payouts', <AreaTabs />);
    expect(container.querySelector('nav')).toBeNull();
  });
});

describe('F5/S8: the small-screen menu', () => {
  it('is a dialog that takes focus and closes on Escape', () => {
    const onClose = vi.fn();
    renderAt('/dashboard', <AdminSidebar mobileOpen onClose={onClose} />);
    expect(screen.getByRole('dialog', { name: 'Admin menu' })).toHaveAttribute('aria-modal', 'true');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close menu' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });
  it('lists areas with their pages; picking one navigates and closes the menu', () => {
    const onClose = vi.fn();
    renderAt('/dashboard', <AdminSidebar mobileOpen onClose={onClose} />);
    const menu = screen.getByRole('navigation', { name: 'Admin pages' });
    expect(within(menu).getByRole('heading', { name: /Sales & bookings/ })).toBeTruthy();
    fireEvent.click(within(menu).getByRole('link', { name: 'Bookings' }));
    expect(where()).toBe('/bookings');
    expect(onClose).toHaveBeenCalled();
  });
});
