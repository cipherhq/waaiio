/**
 * Dashboard/menu requirements r5 F11 (Owner OD2): opening the admin at "/"
 * shows the Dashboard, and an unknown address also goes there. Uses the real
 * route table from routes.tsx; only the signed-in frame, Supabase and the
 * Dashboard page body are stubbed.
 */
import { cleanup, render, screen } from '@testing-library/react';
import { Outlet, RouterProvider, createMemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase', () => ({
  supabase: { auth: { getSession: async () => ({ data: { session: null } }), onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }) } },
  adminDb: { from: () => ({}) },
}));
vi.mock('@/components/AdminLayout', () => ({ AdminLayout: () => <Outlet />, useAdminSession: () => ({ userId: 'u', email: 'e', role: 'admin' }) }));
vi.mock('@/pages/Dashboard', () => ({ default: () => <p>Dashboard page</p> }));

import { router as appRouter } from '@/routes';

afterEach(() => cleanup());

function open(path: string) {
  const router = createMemoryRouter(appRouter.routes, { initialEntries: [path] });
  render(<RouterProvider router={router} />);
  return router;
}

describe('F11: the first thing seen is the Dashboard', () => {
  it('"/" redirects to /dashboard and shows the Dashboard', async () => {
    const router = open('/');
    expect(await screen.findByText('Dashboard page')).toBeTruthy();
    expect(router.state.location.pathname).toBe('/dashboard');
  });

  it('an unknown address also lands on the Dashboard', async () => {
    const router = open('/no-such-page');
    expect(await screen.findByText('Dashboard page')).toBeTruthy();
    expect(router.state.location.pathname).toBe('/dashboard');
  });
});
