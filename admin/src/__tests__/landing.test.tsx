/**
 * Landing after sign-in (dashboard/menu requirements r5 F12; Owner Q7 B,
 * 2026-12-07): after signing in, the admin opens the page they were trying to
 * open; with none, the Dashboard. Rendered sign-in page, direct sign-in with
 * an existing authenticator code; only Supabase auth and navigation are stubbed.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router';

const h = vi.hoisted(() => ({
  navigate: vi.fn(),
  auth: {
    getSession: vi.fn(), setSession: vi.fn(), signInWithPassword: vi.fn(), signOut: vi.fn(),
    mfa: {
      listFactors: vi.fn(), challenge: vi.fn(), verify: vi.fn(), enroll: vi.fn(), unenroll: vi.fn(),
      webauthn: { authenticate: vi.fn(), register: vi.fn() },
    },
  },
}));
vi.mock('@/lib/supabase', () => ({ supabase: { auth: h.auth } }));
vi.mock('react-router', async importOriginal => ({ ...(await importOriginal<typeof import('react-router')>()), useNavigate: () => h.navigate }));

import Login from '../pages/Login';

const TOTP = { id: 'totp-1', factor_type: 'totp', status: 'verified' };

beforeEach(() => {
  vi.clearAllMocks();
  // Direct sign-in (no sign-in route site key), as login-captcha-ui.test.tsx does.
  vi.stubEnv('VITE_SIGNIN_TURNSTILE_SITE_KEY', '');
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
  h.auth.signInWithPassword.mockResolvedValue({ data: { user: { app_metadata: { role: 'admin' } } }, error: null });
  h.auth.mfa.listFactors.mockResolvedValue({ data: { all: [TOTP], totp: [TOTP], webauthn: [] }, error: null });
  h.auth.mfa.challenge.mockResolvedValue({ data: { id: 'ch-1' }, error: null });
  h.auth.mfa.verify.mockResolvedValue({ data: {}, error: null });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

async function signIn(entry: string | { pathname: string; state: unknown }) {
  render(<MemoryRouter initialEntries={[entry]}><Login /></MemoryRouter>);
  fireEvent.change(screen.getByPlaceholderText('admin@waaiio.com'), { target: { value: 'a@test.test' } });
  fireEvent.change(document.querySelector('input[type="password"]')!, { target: { value: 'pw' } });
  fireEvent.submit(document.querySelector('form')!);
  await screen.findByText(/Enter the 6-digit code/);
  fireEvent.change(screen.getByPlaceholderText('000000'), { target: { value: '123456' } });
  fireEvent.submit(document.querySelector('form')!);
  await waitFor(() => expect(h.navigate).toHaveBeenCalled());
}

describe('F12 / Q7 B: where the admin lands after signing in', () => {
  it('signed out while opening Payouts: lands on Payouts', async () => {
    await signIn({ pathname: '/login', state: { from: '/payouts' } });
    expect(h.auth.mfa.verify).toHaveBeenCalled();
    expect(h.navigate).toHaveBeenCalledWith('/payouts', { replace: true });
  });

  it('no page was being opened: lands on the Dashboard', async () => {
    await signIn('/login');
    expect(h.navigate).toHaveBeenCalledWith('/dashboard', { replace: true });
  });
});
