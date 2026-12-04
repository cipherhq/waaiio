/**
 * Admin redesign step 3 (requirements r5 F1–F5, S2, S3, S8): the icon rail,
 * area tabs and mobile menu built from one typed map.
 * - S2: the map holds every page exactly once, at its routes.tsx address, with
 *   the permission key its RoleGuard uses (Dashboard: none).
 * - S3: each role sees exactly the pages ADMIN_PERMISSIONS lets it open.
 * - F2/F4/F5: an area opens its first visible page; extra tabs go under More;
 *   small screens get a menu with every area and page.
 */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

const s = vi.hoisted(() => ({ role: 'admin' as string }));
vi.mock('@/components/AdminLayout', () => ({ useAdminSession: () => ({ userId: 'u', email: 'e', role: s.role }) }));

import { AdminSidebar } from '@/components/AdminSidebar';
import { AreaTabs, VISIBLE_TABS } from '@/components/AreaTabs';
import { NAV_AREAS, canSeeTab, visibleAreas } from '@/lib/navMap';
import { ADMIN_PERMISSIONS } from '@/lib/permissions';
import type { AdminRole } from '@/lib/adminAuth';

const ROLES: AdminRole[] = ['admin', 'support', 'finance', 'operations'];
const allTabs = NAV_AREAS.flatMap(a => a.tabs);

/** Every page route in routes.tsx with the key its RoleGuard uses (null when unguarded). */
function routeGuards(): Map<string, string | null> {
  const src = readFileSync(join(__dirname, '..', 'routes.tsx'), 'utf8');
  const out = new Map<string, string | null>();
  for (const m of src.matchAll(/\{\s*path:\s*'([^']+)',\s*(?:Component:\s*\w+|element:\s*<RoleGuard roles=\{ADMIN_PERMISSIONS\['([^']+)'\][^}]*\}>)/g)) {
    if (m[1] === '/login' || m[1] === '/' || m[1] === '*') continue;
    out.set(`/${m[1]}`, m[2] ?? null);
  }
  return out;
}

function Where() { return <p data-testid="where">{useLocation().pathname}</p>; }
function renderAt(path: string, ui: JSX.Element) {
  return render(<MemoryRouter initialEntries={[path]}>{ui}<Where /></MemoryRouter>);
}
afterEach(() => { cleanup(); s.role = 'admin'; });

describe('S2: one typed map, in step with routes.tsx', () => {
  it('holds 62 pages, each exactly once, in 8 areas', () => {
    expect(NAV_AREAS.map(a => a.label)).toEqual(['Home', 'Shops', 'People', 'Sales & bookings', 'Money', 'Messages & bot', 'Marketing', 'Safety & system']);
    expect(allTabs).toHaveLength(62);
    expect(new Set(allTabs.map(t => t.path)).size).toBe(62);
  });

  it('every page in the map is a route, and every route page is in the map', () => {
    const routes = routeGuards();
    expect(routes.size).toBe(62);
    expect([...routes.keys()].sort()).toEqual(allTabs.map(t => t.path).sort());
  });

  it("each tab's permission key is the key its page's RoleGuard uses (Dashboard has none)", () => {
    const routes = routeGuards();
    for (const tab of allTabs) expect([tab.path, tab.permissionKey]).toEqual([tab.path, routes.get(tab.path)]);
    for (const tab of allTabs) if (tab.permissionKey) expect(ADMIN_PERMISSIONS[tab.permissionKey], tab.path).toBeDefined();
  });
});

describe('S3: each role sees exactly what it can open', () => {
  for (const role of ROLES) it(`${role}: the rail shows only areas with a page this role can open`, () => {
    s.role = role;
    renderAt('/dashboard', <AdminSidebar />);
    const rail = screen.getByRole('navigation', { name: 'Admin areas' });
    const shown = within(rail).getAllByRole('button').map(b => b.textContent);
    expect(shown).toEqual(visibleAreas(role).map(a => a.label));
    for (const area of NAV_AREAS) {
      const anyVisible = area.tabs.some(t => canSeeTab(t, role));
      expect(shown.includes(area.label), `${role} / ${area.label}`).toBe(anyVisible);
    }
  });

  for (const role of ROLES) it(`${role}: the menu lists exactly the pages ADMIN_PERMISSIONS allows`, () => {
    s.role = role;
    renderAt('/dashboard', <AdminSidebar mobileOpen onClose={() => {}} />);
    const menu = screen.getByRole('navigation', { name: 'Admin menu' });
    const pages = within(menu).getAllByRole('button').map(b => b.textContent).filter(t => t);
    const expected = allTabs.filter(t => t.permissionKey === null || (ADMIN_PERMISSIONS[t.permissionKey] ?? []).includes(role)).map(t => t.label);
    expect(pages.sort()).toEqual(expected.sort());
  });

  it('finance does not see Shops or People (no page there it can open); Sales & bookings holds only Giving', () => {
    s.role = 'finance';
    renderAt('/dashboard', <AdminSidebar />);
    const rail = screen.getByRole('navigation', { name: 'Admin areas' });
    for (const hidden of ['Shops', 'People']) expect(within(rail).queryByRole('button', { name: new RegExp(hidden) })).toBeNull();
    expect(within(rail).getByRole('button', { name: /Money/ })).toBeTruthy();
    expect(visibleAreas('finance').find(a => a.key === 'sales')!.tabs.map(t => t.label)).toEqual(['Giving']);
  });
});

describe('F2: an area opens its first page this role can see, at its existing address', () => {
  it('admin: Money opens Payments', () => {
    renderAt('/dashboard', <AdminSidebar />);
    fireEvent.click(screen.getByRole('button', { name: /Money/ }));
    expect(screen.getByTestId('where').textContent).toBe('/payments');
  });
  it('support: Money is hidden until the Payments page opens to support (step 6)', () => {
    s.role = 'support';
    renderAt('/dashboard', <AdminSidebar />);
    expect(screen.queryByRole('button', { name: /Money/ })).toBeNull();
  });
  it('operations: People opens Customers', () => {
    s.role = 'operations';
    renderAt('/dashboard', <AdminSidebar />);
    fireEvent.click(screen.getByRole('button', { name: /People/ }));
    expect(screen.getByTestId('where').textContent).toBe('/customers');
  });
  it('the current area is marked in the rail', () => {
    renderAt('/payouts', <AdminSidebar />);
    expect(screen.getByRole('button', { name: /Money/ })).toHaveAttribute('aria-current', 'true');
    expect(screen.getByRole('button', { name: /Home/ })).not.toHaveAttribute('aria-current');
  });
});

describe('F4/F5: area tabs', () => {
  it('shows the area and its first tabs; the rest are under More', () => {
    renderAt('/payments', <AreaTabs />);
    const nav = screen.getByRole('navigation', { name: 'Money pages' });
    const row = within(nav).getAllByRole('button').map(b => b.textContent).filter(t => !t?.startsWith('More'));
    expect(row).toEqual(NAV_AREAS[4].tabs.slice(0, VISIBLE_TABS).map(t => t.label));
    expect(within(nav).getByRole('button', { name: 'Payments' })).toHaveAttribute('aria-current', 'page');
    fireEvent.click(within(nav).getByRole('button', { name: /More/ }));
    const items = screen.getAllByRole('menuitem').map(i => i.textContent);
    expect(items).toEqual(NAV_AREAS[4].tabs.slice(VISIBLE_TABS).map(t => t.label));
  });

  it('the current page stays in the row even when it would be under More', () => {
    renderAt('/conversation-usage', <AreaTabs />);
    const nav = screen.getByRole('navigation', { name: 'Money pages' });
    expect(within(nav).getByRole('button', { name: 'Conversation Usage' })).toHaveAttribute('aria-current', 'page');
  });

  it('a tab and a More item go to the page at its existing address', () => {
    renderAt('/payments', <AreaTabs />);
    const nav = screen.getByRole('navigation', { name: 'Money pages' });
    fireEvent.click(within(nav).getByRole('button', { name: 'Payouts' }));
    expect(screen.getByTestId('where').textContent).toBe('/payouts');
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Money pages' })).getByRole('button', { name: /More/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Conversation Usage' }));
    expect(screen.getByTestId('where').textContent).toBe('/conversation-usage');
  });

  it('More closes with Escape', () => {
    renderAt('/payments', <AreaTabs />);
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Money pages' })).getByRole('button', { name: /More/ }));
    expect(screen.getAllByRole('menuitem').length).toBeGreaterThan(0);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryAllByRole('menuitem')).toHaveLength(0);
  });

  it('small screens: a drop-down of the area pages that navigates', () => {
    renderAt('/payments', <AreaTabs />);
    const select = screen.getByRole('combobox', { name: 'Money pages' }) as HTMLSelectElement;
    expect(select.value).toBe('/payments');
    fireEvent.change(select, { target: { value: '/finance' } });
    expect(screen.getByTestId('where').textContent).toBe('/finance');
  });

  it('only shows tabs the role can open (finance: no Messaging Credits)', () => {
    s.role = 'finance';
    renderAt('/payments', <AreaTabs />);
    const select = screen.getByRole('combobox', { name: 'Money pages' }) as HTMLSelectElement;
    const options = [...select.options].map(o => o.textContent);
    expect(options).not.toContain('Messaging Credits');
    expect(options).toContain('Payouts');
  });

  it('a page a role cannot see shows no tabs (the page guard still decides access)', () => {
    s.role = 'support';
    const { container } = renderAt('/payments', <AreaTabs />);
    expect(container.querySelector('nav')).toBeNull();
  });
});

describe('F5: the small-screen menu', () => {
  it('lists areas with their pages; picking one navigates and closes the menu', () => {
    const onClose = vi.fn();
    renderAt('/dashboard', <AdminSidebar mobileOpen onClose={onClose} />);
    const menu = screen.getByRole('navigation', { name: 'Admin menu' });
    expect(within(menu).getByRole('heading', { name: /Sales & bookings/ })).toBeTruthy();
    fireEvent.click(within(menu).getByRole('button', { name: 'Bookings' }));
    expect(screen.getByTestId('where').textContent).toBe('/bookings');
    expect(onClose).toHaveBeenCalled();
  });
  it('can be closed with its button', () => {
    const onClose = vi.fn();
    renderAt('/dashboard', <AdminSidebar mobileOpen onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: 'Close menu' }));
    expect(onClose).toHaveBeenCalled();
  });
});
