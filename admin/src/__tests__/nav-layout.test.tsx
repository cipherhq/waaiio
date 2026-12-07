/**
 * Rendered AdminLayout (dashboard/menu requirements r5 F1, F5–F7): the top bar
 * (quick search, dark mode, Sign out, Open menu), the left side menu, no tab
 * row, and a main landmark. Only the auth check, Supabase and the idle timer
 * are stubbed.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { RouterProvider, createMemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const s = vi.hoisted(() => ({ signOut: vi.fn(async () => ({ error: null })) }));
vi.mock('@/lib/adminAuth', () => ({ requireAdminSession: async () => ({ userId: 'u', email: 'e', role: 'admin' }) }));
vi.mock('@/lib/supabase', () => ({ supabase: { auth: { signOut: s.signOut, onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }), getSession: async () => ({ data: { session: null } }) } } }));
vi.mock('@/lib/countries', () => ({ loadCountries: async () => [] }));
vi.mock('@/components/IdleTimeout', () => ({ IdleTimeout: () => null }));

import { AdminLayout } from '@/components/AdminLayout';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('F6: the top bar (rendered AdminLayout)', () => {
  function renderLayout(path = '/payments') {
    const router = createMemoryRouter([
      { path: '/login', element: <p>Login page</p> },
      { path: '/', element: <AdminLayout />, children: [{ path: '*', element: <p>Page body</p> }] },
    ], { initialEntries: [path] });
    render(<RouterProvider router={router} />);
    return router;
  }
  beforeEach(() => {
    s.signOut.mockClear(); localStorage.clear(); document.documentElement.classList.remove('dark');
    // The layout reads the system colour scheme on start.
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  });

  it('shows the left side menu, quick search and the page inside a main landmark, with no tab row (F1, F5, F6)', async () => {
    renderLayout();
    expect(await screen.findByText('Page body')).toBeTruthy();
    expect(screen.getByRole('main')).toContainElement(screen.getByText('Page body'));
    const menu = screen.getByRole('navigation', { name: 'Admin menu' });
    expect(within(menu).getAllByRole('link')[0]).toHaveTextContent('Dashboard');
    expect(within(menu).getByRole('button', { name: 'Money' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.queryByRole('navigation', { name: 'Admin areas' })).toBeNull();
    expect(screen.queryByRole('navigation', { name: 'Money pages' })).toBeNull();
    expect(screen.queryByRole('combobox', { name: 'Money pages' })).toBeNull();
    expect(screen.getByRole('combobox', { name: /search/i })).toBeTruthy();
  });

  it('dark mode toggles the theme and remembers it', async () => {
    renderLayout();
    fireEvent.click(await screen.findByRole('button', { name: /Dark Mode/ }));
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(localStorage.getItem('admin-theme')).toBe('dark');
  });

  it('Sign Out signs out and goes to the login page', async () => {
    const router = renderLayout();
    fireEvent.click(await screen.findByRole('button', { name: /Sign Out/ }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/login'));
    expect(s.signOut).toHaveBeenCalled();
  });

  it('Open menu opens the small-screen menu; closing it returns focus to Open menu', async () => {
    renderLayout();
    const open = await screen.findByRole('button', { name: 'Open menu' });
    fireEvent.click(open);
    expect(open).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('dialog', { name: 'Admin menu' })).toBeTruthy();
    await act(async () => { fireEvent.keyDown(document, { key: 'Escape' }); });
    expect(screen.queryByRole('dialog', { name: 'Admin menu' })).toBeNull();
    expect(document.activeElement).toBe(open);
  });

  it('the small-screen menu closes when the page changes', async () => {
    renderLayout();
    fireEvent.click(await screen.findByRole('button', { name: 'Open menu' }));
    const pages = screen.getByRole('navigation', { name: 'Admin pages' });
    fireEvent.click(within(pages).getByRole('button', { name: 'Sales & bookings' }));
    fireEvent.click(within(pages).getByRole('link', { name: 'Bookings' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Admin menu' })).toBeNull());
  });
});
