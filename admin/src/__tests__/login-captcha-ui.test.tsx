/**
 * #1175 F1–F3, F10, F13 on the rendered admin sign-in page. Route mode only
 * when the sign-in site key is built in and the main site says ready; the
 * button stays disabled until the check passes; the session from the route is
 * stored with setSession and the two-step and passkey steps then run exactly
 * as before; W1/W2/W9; today's direct sign-in before route mode.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router';
import Login from '../pages/Login';

const auth = vi.hoisted(() => ({
  getSession: vi.fn(), setSession: vi.fn(), signInWithPassword: vi.fn(), signOut: vi.fn(),
  mfa: {
    listFactors: vi.fn(), challenge: vi.fn(), verify: vi.fn(), enroll: vi.fn(), unenroll: vi.fn(),
    webauthn: { authenticate: vi.fn(), register: vi.fn() },
  },
}));
vi.mock('@/lib/supabase', () => ({ supabase: { auth } }));
vi.mock('react-router', async importOriginal => ({ ...(await importOriginal<typeof import('react-router')>()), useNavigate: () => vi.fn() }));

const W1 = 'Please complete the security check and try again.';
const W2 = 'Too many attempts. Please wait 15 minutes and try again, or reset your password to get back in now.';
const W9 = "The security check didn't load. Check your connection and tap Try again.";
const API = 'https://main.example';
const TOTP = { id: 'totp-1', factor_type: 'totp', status: 'verified' };

type WidgetOpts = { callback: (t: string) => void; 'expired-callback': () => void; sitekey: string };
let widgets: WidgetOpts[] = [];
const turnstile = { render: vi.fn((_el: HTMLElement, o: WidgetOpts) => { widgets.push(o); return `w${widgets.length}`; }), reset: vi.fn(), remove: vi.fn() };

let ready = true;
let postReply: { status: number; body: unknown } = { status: 200, body: { ok: true, session: { access_token: 'at', refresh_token: 'rt' } } };
const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
  if (url === `${API}/api/auth/sign-in` && init?.method === 'GET') return new Response(JSON.stringify({ ready, forwardCaptcha: false }), { status: 200 });
  if (url === `${API}/api/auth/sign-in`) return new Response(JSON.stringify(postReply.body), { status: postReply.status });
  return new Response('{}', { status: 200 });
});

beforeEach(() => {
  vi.clearAllMocks();
  widgets = [];
  ready = true;
  postReply = { status: 200, body: { ok: true, session: { access_token: 'at', refresh_token: 'rt' } } };
  (window as any).turnstile = turnstile;
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('VITE_API_URL', API);
  vi.stubEnv('VITE_SIGNIN_TURNSTILE_SITE_KEY', 'admin-signin-key');
  auth.setSession.mockResolvedValue({ data: { user: { app_metadata: { role: 'admin' } }, session: {} }, error: null });
  auth.signInWithPassword.mockResolvedValue({ data: { user: { app_metadata: { role: 'admin' } } }, error: null });
  auth.mfa.listFactors.mockResolvedValue({ data: { all: [TOTP], totp: [TOTP], webauthn: [] }, error: null });
  auth.mfa.challenge.mockResolvedValue({ data: { id: 'ch-1' }, error: null });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers(); delete (window as any).turnstile; });

function fill() {
  fireEvent.change(screen.getByPlaceholderText('admin@waaiio.com'), { target: { value: 'a@test.test' } });
  fireEvent.change(document.querySelector('input[type="password"]')!, { target: { value: 'pw' } });
}
const button = () => screen.getByRole('button', { name: /Sign In|Signing in/ }) as HTMLButtonElement;
const posts = () => fetchMock.mock.calls.filter(([u, i]) => u === `${API}/api/auth/sign-in` && i?.method === 'POST');

describe('admin sign-in before route mode', () => {
  it('no site key built in: direct sign-in, no check, no call to the route', async () => {
    vi.stubEnv('VITE_SIGNIN_TURNSTILE_SITE_KEY', '');
    render(<MemoryRouter><Login /></MemoryRouter>);
    fill();
    fireEvent.submit(document.querySelector('form')!);
    await waitFor(() => expect(auth.signInWithPassword).toHaveBeenCalledWith({ email: 'a@test.test', password: 'pw' }));
    expect(turnstile.render).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    await screen.findByText(/Enter the 6-digit code/);
  });

  it('main site not ready: direct sign-in, no check', async () => {
    ready = false;
    render(<MemoryRouter><Login /></MemoryRouter>);
    await waitFor(() => expect(button().disabled).toBe(false));
    fill();
    fireEvent.submit(document.querySelector('form')!);
    await waitFor(() => expect(auth.signInWithPassword).toHaveBeenCalled());
    expect(turnstile.render).not.toHaveBeenCalled();
  });
});

describe('admin sign-in in route mode', () => {
  it('check required; the route session is stored, then the two-step step runs as before', async () => {
    render(<MemoryRouter><Login /></MemoryRouter>);
    await waitFor(() => expect(turnstile.render).toHaveBeenCalled());
    expect(widgets[0].sitekey).toBe('admin-signin-key');
    fill();
    expect(button().disabled).toBe(true);
    act(() => widgets[0].callback('pass-1'));
    expect(button().disabled).toBe(false);
    fireEvent.submit(document.querySelector('form')!);
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(JSON.parse(String(posts()[0][1]!.body))).toEqual({ mode: 'admin', email: 'a@test.test', password: 'pw', captchaToken: 'pass-1' });
    await waitFor(() => expect(auth.setSession).toHaveBeenCalledWith({ access_token: 'at', refresh_token: 'rt' }));
    expect(auth.signInWithPassword).not.toHaveBeenCalled();
    await screen.findByText(/Enter the 6-digit code/);
    expect(auth.mfa.challenge).toHaveBeenCalledWith({ factorId: 'totp-1' });
  });

  it('a paused admin sees W2 and stays on the password step', async () => {
    postReply = { status: 429, body: { code: 'paused', message: W2 } };
    render(<MemoryRouter><Login /></MemoryRouter>);
    await waitFor(() => expect(turnstile.render).toHaveBeenCalled());
    fill();
    act(() => widgets[0].callback('pass-1'));
    fireEvent.submit(document.querySelector('form')!);
    expect(await screen.findByText(W2)).toBeTruthy();
    expect(auth.setSession).not.toHaveBeenCalled();
    expect((screen.getByPlaceholderText('admin@waaiio.com') as HTMLInputElement).value).toBe('a@test.test');
    expect(turnstile.reset).toHaveBeenCalled();
  });

  it('wrong password keeps the admin message', async () => {
    postReply = { status: 401, body: { code: 'invalid_credentials', message: 'Invalid email or password.' } };
    render(<MemoryRouter><Login /></MemoryRouter>);
    await waitFor(() => expect(turnstile.render).toHaveBeenCalled());
    fill();
    act(() => widgets[0].callback('pass-1'));
    fireEvent.submit(document.querySelector('form')!);
    expect(await screen.findByText('Invalid email or password.')).toBeTruthy();
  });

  it('a check that fails on its first try shows W1 (not W9)', async () => {
    render(<MemoryRouter><Login /></MemoryRouter>);
    await waitFor(() => expect(turnstile.render).toHaveBeenCalled());
    fill();
    act(() => (widgets[0] as unknown as { 'error-callback': () => void })['error-callback']());
    expect(screen.getByText(W1)).toBeTruthy();
    expect(screen.queryByText(W9)).toBeNull();
    expect(button().disabled).toBe(true);
  });

  it('an unconfirmed email keeps the admin message', async () => {
    postReply = { status: 403, body: { code: 'email_not_confirmed', message: 'Please check your email' } };
    render(<MemoryRouter><Login /></MemoryRouter>);
    await waitFor(() => expect(turnstile.render).toHaveBeenCalled());
    fill();
    act(() => widgets[0].callback('pass-1'));
    fireEvent.submit(document.querySelector('form')!);
    expect(await screen.findByText('Invalid email or password.')).toBeTruthy();
  });

  it('an expired check shows W1 and disables sign-in', async () => {
    render(<MemoryRouter><Login /></MemoryRouter>);
    await waitFor(() => expect(turnstile.render).toHaveBeenCalled());
    fill();
    act(() => widgets[0].callback('pass-1'));
    act(() => widgets[0]['expired-callback']());
    expect(screen.getByText(W1)).toBeTruthy();
    expect(button().disabled).toBe(true);
  });

  it('a check that has not loaded after 10 seconds shows W9 and Try again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] });
    render(<MemoryRouter><Login /></MemoryRouter>);
    await waitFor(() => expect(turnstile.render).toHaveBeenCalledTimes(1));
    act(() => { vi.advanceTimersByTime(10_000); });
    expect(screen.getByText(W9)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(turnstile.render).toHaveBeenCalledTimes(2));
  });
});
