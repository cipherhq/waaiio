// @vitest-environment jsdom
/**
 * #1175 F1, F2, F3, F10 on the rendered merchant sign-in page (/login):
 * route mode only when the sign-in site key is built in and the server says
 * ready; the button stays disabled until the bot check passes; W1 on a failed
 * or expired check (inputs kept); W9 and "Try again" when the check has not
 * loaded after 10 seconds; W2 for a paused account; today's direct sign-in
 * before route mode. Cloudflare's script is replaced by a fake window.turnstile.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const W1 = 'Please complete the security check and try again.';
const W2 = 'Too many attempts. Please wait 15 minutes and try again, or reset your password to get back in now.';
const W9 = "The security check didn't load. Check your connection and tap Try again.";

const m = vi.hoisted(() => ({
  push: vi.fn(),
  refresh: vi.fn(),
  signInWithPassword: vi.fn(),
  capture: vi.fn(),
  params: new URLSearchParams(),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: m.push, refresh: m.refresh, replace: vi.fn() }),
  useSearchParams: () => m.params,
}));
vi.mock('next/link', () => ({ default: ({ children, ...p }: any) => React.createElement('a', p, children) }));
vi.mock('@/components/auth/PhoneInput', () => ({ PhoneInput: () => null }));
vi.mock('@/components/auth/OtpInput', () => ({ OtpInput: () => null }));
vi.mock('@/lib/posthog/client', () => ({ getPostHogClient: () => ({ capture: m.capture }) }));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    auth: { signInWithPassword: m.signInWithPassword },
    from: () => { const c: any = {}; c.select = () => c; c.eq = async () => ({ count: 1 }); return c; },
  }),
}));

type WidgetOpts = { callback: (t: string) => void; 'expired-callback': () => void; 'error-callback': () => void; sitekey: string; action: string };
let widgets: WidgetOpts[] = [];
const turnstile = { render: vi.fn((_el: HTMLElement, opts: WidgetOpts) => { widgets.push(opts); return `w${widgets.length}`; }), reset: vi.fn(), remove: vi.fn() };

let routeReady = true;
let forwardCaptcha = false;
let postReply: { status: number; body: unknown } = { status: 200, body: { ok: true, user: { id: 'u1' } } };
const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
  if (url === '/api/auth/sign-in' && (!init || init.method === 'GET')) return new Response(JSON.stringify({ ready: routeReady, forwardCaptcha }), { status: 200 });
  if (url === '/api/auth/sign-in') return new Response(JSON.stringify(postReply.body), { status: postReply.status });
  return new Response('{}', { status: 200 });
});

beforeEach(() => {
  vi.clearAllMocks();
  widgets = [];
  m.params = new URLSearchParams();
  routeReady = true;
  forwardCaptcha = false;
  postReply = { status: 200, body: { ok: true, user: { id: 'u1' } } };
  (window as any).turnstile = turnstile;
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('NEXT_PUBLIC_SIGNIN_TURNSTILE_SITE_KEY', 'signin-site-key');
  m.signInWithPassword.mockResolvedValue({ data: { user: { id: 'u1' }, session: {} }, error: null });
});
afterEach(() => { cleanup(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.useRealTimers(); delete (window as any).turnstile; });

async function renderLogin() {
  const { default: Page } = await import('@/app/(auth)/login/page');
  render(React.createElement(Page));
  await screen.findByRole('button', { name: 'Sign In' });
}
function fill(email = 'owner@example.com', password = 'secret-pass') {
  fireEvent.change(screen.getByPlaceholderText('you@example.com'), { target: { value: email } });
  fireEvent.change(document.querySelector('input[autocomplete="current-password"]')!, { target: { value: password } });
}
const signInButton = () => screen.getByRole('button', { name: /Sign In|Signing in/ }) as HTMLButtonElement;
const postCalls = () => fetchMock.mock.calls.filter(([u, i]) => u === '/api/auth/sign-in' && i?.method === 'POST');

describe('before route mode (today’s direct sign-in)', () => {
  it('no sign-in site key: no check, direct Supabase sign-in, no call to the route', async () => {
    vi.stubEnv('NEXT_PUBLIC_SIGNIN_TURNSTILE_SITE_KEY', '');
    await renderLogin();
    fill();
    expect(signInButton().disabled).toBe(false);
    fireEvent.click(signInButton());
    await waitFor(() => expect(m.signInWithPassword).toHaveBeenCalledWith({ email: 'owner@example.com', password: 'secret-pass' }));
    expect(turnstile.render).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.some(([u]) => u === '/api/auth/sign-in')).toBe(false);
  });

  it('site key built in but the server is not ready: direct sign-in, no check', async () => {
    routeReady = false;
    await renderLogin();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/auth/sign-in', expect.objectContaining({ method: 'GET' })));
    fill();
    await waitFor(() => expect(signInButton().disabled).toBe(false));
    fireEvent.click(signInButton());
    await waitFor(() => expect(m.signInWithPassword).toHaveBeenCalled());
    expect(turnstile.render).not.toHaveBeenCalled();
  });
});

describe('redirect after sign-in', () => {
  it.each([
    ['/\\example.invalid', '/dashboard'],
    ['/%2fexample.invalid', '/dashboard'],
    ['/dashboard/orders?return=%2Fdashboard#items', '/dashboard/orders?return=%2Fdashboard#items'],
  ])('navigates to the safe destination (%s)', async (redirect, destination) => {
    m.params = new URLSearchParams({ redirect });
    vi.stubEnv('NEXT_PUBLIC_SIGNIN_TURNSTILE_SITE_KEY', '');
    await renderLogin();
    fill();
    fireEvent.click(signInButton());
    await waitFor(() => expect(m.push).toHaveBeenCalledWith(destination));
  });
});

describe('route mode', () => {
  it('shows the check; the button stays disabled until it passes; the pass goes to the route', async () => {
    await renderLogin();
    await waitFor(() => expect(turnstile.render).toHaveBeenCalledTimes(1));
    expect(widgets[0]).toMatchObject({ sitekey: 'signin-site-key', action: 'signin' });
    fill();
    expect(signInButton().disabled).toBe(true);
    act(() => widgets[0].callback('pass-1'));
    expect(signInButton().disabled).toBe(false);
    fireEvent.click(signInButton());
    await waitFor(() => expect(postCalls()).toHaveLength(1));
    expect(JSON.parse(String(postCalls()[0][1]!.body))).toEqual({ mode: 'merchant', email: 'owner@example.com', password: 'secret-pass', captchaToken: 'pass-1' });
    expect(m.signInWithPassword).not.toHaveBeenCalled();
    // session-bind is kept after sign-in (#1167)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/auth/session-bind', { method: 'POST' }));
    expect(m.push).toHaveBeenCalledWith('/dashboard');
  });

  it('a paused account shows W2, keeps the inputs, and needs a fresh pass to try again', async () => {
    postReply = { status: 429, body: { code: 'paused', message: W2 } };
    await renderLogin();
    await waitFor(() => expect(turnstile.render).toHaveBeenCalled());
    fill();
    act(() => widgets[0].callback('pass-1'));
    fireEvent.click(signInButton());
    expect(await screen.findByText(W2)).toBeTruthy();
    expect((screen.getByPlaceholderText('you@example.com') as HTMLInputElement).value).toBe('owner@example.com');
    expect(turnstile.reset).toHaveBeenCalled();
    expect(signInButton().disabled).toBe(true);
    expect(m.capture).toHaveBeenCalledWith('login_failed', { reason: 'paused' });
  });

  it('a refused pass shows W1 and keeps the inputs', async () => {
    postReply = { status: 403, body: { code: 'check_failed', message: W1 } };
    await renderLogin();
    await waitFor(() => expect(turnstile.render).toHaveBeenCalled());
    fill();
    act(() => widgets[0].callback('pass-1'));
    fireEvent.click(signInButton());
    expect(await screen.findByText(W1)).toBeTruthy();
    expect((document.querySelector('input[autocomplete="current-password"]') as HTMLInputElement).value).toBe('secret-pass');
  });

  it('an expired check shows W1 and disables the button until a fresh pass', async () => {
    await renderLogin();
    await waitFor(() => expect(turnstile.render).toHaveBeenCalled());
    fill();
    act(() => widgets[0].callback('pass-1'));
    act(() => widgets[0]['expired-callback']());
    expect(screen.getByText(W1)).toBeTruthy();
    expect(signInButton().disabled).toBe(true);
    act(() => widgets[0].callback('pass-2'));
    expect(screen.queryByText(W1)).toBeNull();
    expect(signInButton().disabled).toBe(false);
  });

  it('a check that fails on its first try shows W1 (not W9) and keeps sign-in disabled', async () => {
    await renderLogin();
    await waitFor(() => expect(turnstile.render).toHaveBeenCalled());
    fill();
    act(() => widgets[0]['error-callback']());
    expect(screen.getByText(W1)).toBeTruthy();
    expect(screen.queryByText(W9)).toBeNull();
    expect(signInButton().disabled).toBe(true);
  });

  it('after a submit, a fresh pass that never arrives shows W9 after 10 seconds', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] });
    postReply = { status: 401, body: { code: 'invalid_credentials', message: 'Invalid email or password.' } };
    await renderLogin();
    await waitFor(() => expect(turnstile.render).toHaveBeenCalled());
    fill();
    act(() => widgets[0].callback('pass-1'));
    fireEvent.click(signInButton());
    await waitFor(() => expect(turnstile.reset).toHaveBeenCalled());
    act(() => { vi.advanceTimersByTime(10_000); });
    expect(screen.getByText(W9)).toBeTruthy();
  });

  it('wrong password keeps today’s message and the B4 wrong-password reason', async () => {
    postReply = { status: 401, body: { code: 'invalid_credentials', message: 'Invalid email or password.' } };
    await renderLogin();
    await waitFor(() => expect(turnstile.render).toHaveBeenCalled());
    fill();
    act(() => widgets[0].callback('pass-1'));
    fireEvent.click(signInButton());
    expect(await screen.findByText(/Invalid email or password\. If you signed up recently/)).toBeTruthy();
    expect(m.capture).toHaveBeenCalledWith('login_failed', { reason: 'Invalid login credentials' });
  });

  it('a check that has not loaded after 10 seconds shows W9 and Try again, and sign-in stays disabled', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] });
    await renderLogin();
    await waitFor(() => expect(turnstile.render).toHaveBeenCalledTimes(1));
    fill();
    act(() => { vi.advanceTimersByTime(10_000); });
    expect(screen.getByText(W9)).toBeTruthy();
    expect(signInButton().disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(turnstile.render).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(W9)).toBeNull();
  });

  it('forward fallback: two checks, and both passes are sent', async () => {
    forwardCaptcha = true;
    await renderLogin();
    await waitFor(() => expect(turnstile.render).toHaveBeenCalledTimes(2));
    fill();
    act(() => widgets[0].callback('pass-1'));
    expect(signInButton().disabled).toBe(true);
    act(() => widgets[1].callback('pass-2'));
    expect(signInButton().disabled).toBe(false);
    fireEvent.click(signInButton());
    await waitFor(() => expect(postCalls()).toHaveLength(1));
    expect(JSON.parse(String(postCalls()[0][1]!.body))).toMatchObject({ captchaToken: 'pass-1', forwardCaptchaToken: 'pass-2' });
  });
});
