// @vitest-environment jsdom
/**
 * #1175 F11, W10 on the rendered code step (/login/two-step), and the Owner's
 * pause-screen buttons (2026-11-28) on /login and /forgot-password:
 * - the code step shows W10 and "Lost your phone?" (to /login/lost-phone);
 *   a wrong code shows the error and stays; the right code continues to the
 *   page asked for; a user without an authenticator is sent on at once.
 * - under W2, "Reset my password" opens the reset page with the email filled
 *   in, carried in session storage, never the URL; "Sign in with a WhatsApp
 *   code" switches to the phone tab.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const W2 = 'Too many attempts. Please wait 15 minutes and try again, or reset your password to get back in now.';
const W10 = 'Enter the 6-digit code from your authenticator app.';

const m = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  refresh: vi.fn(),
  params: new URLSearchParams(),
  user: { id: 'u1' } as null | { id: string },
  factors: [{ id: 'f1', status: 'verified' }] as Array<{ id: string; status: string }>,
  challengeAndVerify: vi.fn(),
  signOut: vi.fn(async () => ({ error: null })),
  resetPasswordForEmail: vi.fn(async () => ({ error: null })),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: m.push, refresh: m.refresh, replace: m.replace }),
  useSearchParams: () => m.params,
}));
vi.mock('next/link', () => ({ default: ({ children, ...p }: any) => React.createElement('a', p, children) }));
vi.mock('@/components/auth/PhoneInput', () => ({ PhoneInput: () => React.createElement('div', null, 'phone-input') }));
vi.mock('@/components/auth/OtpInput', () => ({ OtpInput: () => null }));
vi.mock('@/lib/posthog/client', () => ({ getPostHogClient: () => ({ capture: vi.fn() }) }));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    auth: {
      getUser: async () => ({ data: { user: m.user } }),
      signOut: m.signOut,
      resetPasswordForEmail: m.resetPasswordForEmail,
      mfa: {
        listFactors: async () => ({ data: { totp: m.factors }, error: null }),
        challengeAndVerify: m.challengeAndVerify,
      },
    },
    from: () => { const c: any = {}; c.select = () => c; c.eq = async () => ({ count: 1 }); return c; },
  }),
}));

type WidgetOpts = { callback: (t: string) => void; 'expired-callback': () => void; 'error-callback': () => void };
let widgets: WidgetOpts[] = [];
const turnstile = { render: vi.fn((_el: HTMLElement, opts: WidgetOpts) => { widgets.push(opts); return `w${widgets.length}`; }), reset: vi.fn(), remove: vi.fn() };
const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
  if (url === '/api/auth/sign-in' && (!init || init.method === 'GET')) return new Response(JSON.stringify({ ready: true, forwardCaptcha: false }));
  if (url === '/api/auth/sign-in') return new Response(JSON.stringify({ code: 'paused', message: W2 }), { status: 429 });
  return new Response('{}');
});

beforeEach(() => {
  vi.clearAllMocks();
  widgets = [];
  m.params = new URLSearchParams();
  m.user = { id: 'u1' };
  m.factors = [{ id: 'f1', status: 'verified' }];
  m.challengeAndVerify.mockResolvedValue({ data: {}, error: null });
  sessionStorage.clear();
  (window as any).turnstile = turnstile;
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('NEXT_PUBLIC_SIGNIN_TURNSTILE_SITE_KEY', 'signin-site-key');
});
afterEach(() => { cleanup(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); delete (window as any).turnstile; });

describe('/login/two-step (F11, W10)', () => {
  async function renderStep(redirect?: string) {
    if (redirect) m.params = new URLSearchParams({ redirect });
    const { default: Page } = await import('@/app/(auth)/login/two-step/page');
    render(React.createElement(Page));
    await screen.findByText(W10);
  }
  const typeCode = (code: string) => fireEvent.change(screen.getByLabelText('Authenticator code'), { target: { value: code } });

  it('shows W10 and "Lost your phone?" to the recovery page', async () => {
    await renderStep();
    expect(screen.getByRole('link', { name: 'Lost your phone?' }).getAttribute('href')).toBe('/login/lost-phone');
  });

  it('a wrong code shows the error and stays; the right code continues to the page asked for', async () => {
    await renderStep('/dashboard/payouts');
    await waitFor(() => expect((screen.getByRole('button', { name: 'Continue' }) as HTMLButtonElement).disabled).toBe(true));
    m.challengeAndVerify.mockResolvedValueOnce({ data: null, error: { message: 'Invalid TOTP code entered' } });
    typeCode('111111');
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect((await screen.findByRole('alert')).textContent).toBe('That code is wrong or has expired. Please try again.');
    expect(m.replace).not.toHaveBeenCalled();
    typeCode('123456');
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(m.replace).toHaveBeenCalledWith('/dashboard/payouts'));
    expect(m.challengeAndVerify).toHaveBeenLastCalledWith({ factorId: 'f1', code: '123456' });
  });

  it('an outside redirect is ignored; no authenticator → sent on at once; signed out → /login', async () => {
    m.factors = [];
    await renderStep('//evil.example');
    await waitFor(() => expect(m.replace).toHaveBeenCalledWith('/dashboard'));
    cleanup();
    m.user = null;
    await renderStep();
    await waitFor(() => expect(m.replace).toHaveBeenCalledWith('/login'));
  });

  it.each([
    ['/\\example.invalid', '/dashboard'],
    ['/%2fexample.invalid', '/dashboard'],
    ['/dashboard/payouts?return=%2Fdashboard#details', '/dashboard/payouts?return=%2Fdashboard#details'],
  ])('successful challenge navigates to the safe destination (%s)', async (redirect, destination) => {
    await renderStep(redirect);
    typeCode('123456');
    await waitFor(() => expect((screen.getByRole('button', { name: 'Continue' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(m.replace).toHaveBeenCalledWith(destination));
    expect(m.challengeAndVerify).toHaveBeenCalledWith({ factorId: 'f1', code: '123456' });
  });

  it('Sign Out ends the session', async () => {
    await renderStep();
    fireEvent.click(screen.getByRole('button', { name: 'Sign Out' }));
    await waitFor(() => expect(m.signOut).toHaveBeenCalled());
    expect(m.replace).toHaveBeenCalledWith('/login');
  });
});

describe('pause screen buttons (Owner 2026-11-28)', () => {
  async function pausedLogin() {
    const { default: Page } = await import('@/app/(auth)/login/page');
    render(React.createElement(Page));
    await screen.findByRole('button', { name: 'Sign In' });
    await waitFor(() => expect(turnstile.render).toHaveBeenCalled());
    fireEvent.change(screen.getByPlaceholderText('you@example.com'), { target: { value: 'owner@example.com' } });
    fireEvent.change(document.querySelector('input[autocomplete="current-password"]')!, { target: { value: 'secret-pass' } });
    act(() => widgets[0].callback('pass-1'));
    fireEvent.click(screen.getByRole('button', { name: 'Sign In' }));
    await screen.findByText(W2);
  }

  it('no buttons before a pause', async () => {
    const { default: Page } = await import('@/app/(auth)/login/page');
    render(React.createElement(Page));
    await screen.findByRole('button', { name: 'Sign In' });
    expect(screen.queryByRole('button', { name: 'Reset my password' })).toBeNull();
  });

  it('"Reset my password" goes to /forgot-password with the email in session storage, not the URL', async () => {
    await pausedLogin();
    fireEvent.click(screen.getByRole('button', { name: 'Reset my password' }));
    expect(m.push).toHaveBeenCalledWith('/forgot-password');
    expect(sessionStorage.getItem('waaiio:reset-email')).toBe('owner@example.com');
  });

  it('the reset page fills the email in once and clears the hand-off', async () => {
    sessionStorage.setItem('waaiio:reset-email', 'owner@example.com');
    const { default: Page } = await import('@/app/(auth)/forgot-password/page');
    render(React.createElement(Page));
    await waitFor(() => expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('owner@example.com'));
    expect(sessionStorage.getItem('waaiio:reset-email')).toBeNull();
  });

  it('"Sign in with a WhatsApp code" switches to the phone tab and clears the message', async () => {
    await pausedLogin();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in with a WhatsApp code' }));
    expect(await screen.findByText('phone-input')).toBeTruthy();
    expect(screen.queryByText(W2)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reset my password' })).toBeNull();
  });
});
