// @vitest-environment jsdom
/**
 * #1175 F1, F5 (Q1 A) on the remaining rendered sign-in pages, in route mode
 * and before it:
 * - login WhatsApp-code tab: the code request needs a pass;
 * - forgot password: the reset request sends its pass as captchaToken;
 * - activation: the pass goes to the activation route;
 * - claim-credit: the code request needs a pass.
 * In route mode each button stays disabled until the check passes; before
 * route mode nothing changes and no check is shown.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { installFakeTurnstile } from './helpers/fake-turnstile';

const m = vi.hoisted(() => ({
  resetPasswordForEmail: vi.fn(async () => ({ error: null })),
  updateUser: vi.fn(async () => ({ data: {}, error: null })),
  phone: '+2348011112222',
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('next/link', () => ({ default: ({ children, ...p }: any) => React.createElement('a', p, children) }));
vi.mock('@/components/auth/PhoneInput', () => ({
  PhoneInput: ({ onChange }: { onChange: (v: string) => void }) =>
    React.createElement('button', { type: 'button', onClick: () => onChange(m.phone) }, 'set phone'),
}));
vi.mock('@/components/auth/OtpInput', () => ({ OtpInput: () => null }));
vi.mock('@/lib/posthog/client', () => ({ getPostHogClient: () => ({ capture: vi.fn() }) }));
vi.mock('@/components/dashboard/DashboardProvider', () => ({ useBusiness: () => ({ id: 'biz-1', country_code: 'NG' }) }));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({ auth: { resetPasswordForEmail: m.resetPasswordForEmail, updateUser: m.updateUser, signInWithPassword: vi.fn() } }),
}));

let ready = true;
const defaultFetch = async (url: string, init?: RequestInit) => {
  if (url === '/api/auth/sign-in' && init?.method === 'GET') return new Response(JSON.stringify({ ready, forwardCaptcha: false }));
  if (url === '/api/auth/otp/send') return new Response(JSON.stringify({ pin_id: 'pin-1' }), { status: 200 });
  if (url === '/api/trial-credit/claim') return new Response(JSON.stringify({ ok: true }), { status: 200 });
  if (url.startsWith('/api/trial-credit/status')) return new Response(JSON.stringify({}), { status: 200 });
  if (url === '/api/onboarding/activate-admin-invite') return new Response(JSON.stringify({ error: 'stop here' }), { status: 400 });
  return new Response('{}', { status: 200 });
};
const fetchMock = vi.fn(defaultFetch);
let ts: ReturnType<typeof installFakeTurnstile>;

beforeEach(() => {
  vi.clearAllMocks();
  ready = true;
  ts = installFakeTurnstile();
  fetchMock.mockImplementation(defaultFetch);
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('NEXT_PUBLIC_SIGNIN_TURNSTILE_SITE_KEY', 'signin-site-key');
});
afterEach(() => { cleanup(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); ts.uninstall(); });

const bodyOf = (url: string) => {
  const call = fetchMock.mock.calls.find(([u, i]) => u === url && i?.method === 'POST');
  return call ? JSON.parse(String(call[1]!.body)) : undefined;
};

describe('login WhatsApp-code tab', () => {
  async function openPhoneTab() {
    const { default: Page } = await import('@/app/(auth)/login/page');
    render(<Page />);
    fireEvent.click(await screen.findByRole('button', { name: 'Phone' }));
    fireEvent.click(screen.getByRole('button', { name: 'set phone' }));
  }
  const sendButton = () => screen.getByRole('button', { name: /Send OTP|Sending/ }) as HTMLButtonElement;

  it('route mode: the code request needs a pass and sends it', async () => {
    await openPhoneTab();
    await waitFor(() => expect(ts.api.render).toHaveBeenCalled());
    const phoneWidget = ts.widgets[ts.widgets.length - 1];
    expect(sendButton().disabled).toBe(true);
    act(() => phoneWidget.callback('phone-pass'));
    fireEvent.click(sendButton());
    await waitFor(() => expect(bodyOf('/api/auth/otp/send')).toEqual({ phone: m.phone, captchaToken: 'phone-pass' }));
  });

  it('before route mode: no check; the request is as today', async () => {
    ready = false;
    await openPhoneTab();
    await waitFor(() => expect(sendButton().disabled).toBe(false));
    fireEvent.click(sendButton());
    await waitFor(() => expect(bodyOf('/api/auth/otp/send')).toEqual({ phone: m.phone }));
    expect(ts.api.render).not.toHaveBeenCalled();
  });
});

describe('forgot password', () => {
  async function renderPage() {
    const { default: Page } = await import('@/app/(auth)/forgot-password/page');
    render(<Page />);
    fireEvent.change(screen.getByPlaceholderText('you@example.com'), { target: { value: 'owner@example.com' } });
  }
  const button = () => screen.getByRole('button', { name: /Send Reset Link|Sending/ }) as HTMLButtonElement;

  it('route mode: disabled until the check passes; the pass goes to Supabase as captchaToken', async () => {
    await renderPage();
    await waitFor(() => expect(ts.api.render).toHaveBeenCalled());
    expect(button().disabled).toBe(true);
    act(() => ts.widgets[0].callback('reset-pass'));
    fireEvent.click(button());
    await waitFor(() => expect(m.resetPasswordForEmail).toHaveBeenCalledWith('owner@example.com', expect.objectContaining({ captchaToken: 'reset-pass' })));
  });

  it('before route mode: no check and no captchaToken', async () => {
    ready = false;
    await renderPage();
    await waitFor(() => expect(button().disabled).toBe(false));
    fireEvent.click(button());
    await waitFor(() => expect(m.resetPasswordForEmail).toHaveBeenCalled());
    expect((m.resetPasswordForEmail.mock.calls[0] as unknown as [string, Record<string, unknown>])[1]).not.toHaveProperty('captchaToken');
    expect(ts.api.render).not.toHaveBeenCalled();
  });
});

describe('account activation', () => {
  async function renderAndFill() {
    const { default: Page } = await import('@/app/activate/page');
    render(<Page />);
    fireEvent.change(screen.getByLabelText(/New password/), { target: { value: 'eight888' } });
    fireEvent.click(screen.getByRole('checkbox'));
  }
  const button = () => screen.getByRole('button', { name: /Activate account|Activating/ }) as HTMLButtonElement;

  it('route mode: disabled until the check passes; the pass goes to the activation route', async () => {
    await renderAndFill();
    await waitFor(() => expect(ts.api.render).toHaveBeenCalled());
    expect(button().disabled).toBe(true);
    act(() => ts.widgets[0].callback('activate-pass'));
    fireEvent.click(button());
    await waitFor(() => expect(bodyOf('/api/onboarding/activate-admin-invite')).toEqual({ captchaToken: 'activate-pass' }));
  });

  it('a retry after a refused pass does not save the password again', async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/auth/sign-in' && init?.method === 'GET') return new Response(JSON.stringify({ ready: true, forwardCaptcha: false }));
      if (url === '/api/onboarding/activate-admin-invite') return new Response(JSON.stringify({ error: 'Please complete the security check and try again.' }), { status: 403 });
      return new Response('{}', { status: 200 });
    });
    await renderAndFill();
    await waitFor(() => expect(ts.api.render).toHaveBeenCalled());
    act(() => ts.widgets[0].callback('pass-1'));
    fireEvent.click(button());
    expect(await screen.findByText('Please complete the security check and try again.')).toBeTruthy();
    act(() => ts.widgets[0].callback('pass-2'));
    fireEvent.click(button());
    await waitFor(() => expect(fetchMock.mock.calls.filter(([u]) => u === '/api/onboarding/activate-admin-invite')).toHaveLength(2));
    expect(m.updateUser).toHaveBeenCalledTimes(1);
  });

  it('before route mode: no check; the activation request carries no pass', async () => {
    ready = false;
    await renderAndFill();
    await waitFor(() => expect(button().disabled).toBe(false));
    fireEvent.click(button());
    await waitFor(() => expect(bodyOf('/api/onboarding/activate-admin-invite')).toEqual({}));
  });
});

describe('claim-credit code request', () => {
  async function renderPage() {
    const { default: Page } = await import('@/app/dashboard/claim-credit/page');
    render(<Page />);
    fireEvent.click(await screen.findByRole('button', { name: 'set phone' }));
  }
  const button = () => screen.getByRole('button', { name: /Send code on WhatsApp|Sending code/ }) as HTMLButtonElement;

  it('route mode: disabled until the check passes; the pass goes with the code request', async () => {
    await renderPage();
    await waitFor(() => expect(ts.api.render).toHaveBeenCalled());
    expect(button().disabled).toBe(true);
    act(() => ts.widgets[0].callback('claim-pass'));
    fireEvent.click(button());
    await waitFor(() => expect(bodyOf('/api/auth/otp/send')).toEqual({ phone: m.phone, captchaToken: 'claim-pass' }));
  });

  it('before route mode: unchanged', async () => {
    ready = false;
    await renderPage();
    await waitFor(() => expect(button().disabled).toBe(false));
    fireEvent.click(button());
    await waitFor(() => expect(bodyOf('/api/auth/otp/send')).toEqual({ phone: m.phone }));
  });
});
