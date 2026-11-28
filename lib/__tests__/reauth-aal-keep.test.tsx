// @vitest-environment jsdom
/**
 * #1175 F4, S9 on the rendered Settings password re-check box: in route mode
 * the password is checked by Waaiio's sign-in route (mode "recheck") with a
 * bot pass, and the browser never signs in again, so the current session and
 * its two-step level stay as they are. Before route mode, today's direct
 * check is used.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { installFakeTurnstile } from './helpers/fake-turnstile';

const W2 = 'Too many attempts. Please wait 15 minutes and try again, or reset your password to get back in now.';
const m = vi.hoisted(() => ({ signInWithPassword: vi.fn(), getUser: vi.fn() }));
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ auth: { signInWithPassword: m.signInWithPassword, getUser: m.getUser } }) }));

let ready = true;
let reply: { status: number; body: unknown } = { status: 200, body: { ok: true } };
const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
  if (url === '/api/auth/sign-in' && init?.method === 'GET') return new Response(JSON.stringify({ ready, forwardCaptcha: false }));
  if (url === '/api/auth/sign-in') return new Response(JSON.stringify(reply.body), { status: reply.status });
  return new Response('{}');
});
let ts: ReturnType<typeof installFakeTurnstile>;

beforeEach(() => {
  vi.clearAllMocks();
  ready = true;
  reply = { status: 200, body: { ok: true } };
  ts = installFakeTurnstile();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('NEXT_PUBLIC_SIGNIN_TURNSTILE_SITE_KEY', 'signin-site-key');
  m.getUser.mockResolvedValue({ data: { user: { email: 'owner@example.com' } } });
  m.signInWithPassword.mockResolvedValue({ error: null });
});
afterEach(() => { cleanup(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); ts.uninstall(); });

async function renderModal() {
  const { ReAuthModal } = await import('@/components/dashboard/ReAuthModal');
  const onConfirm = vi.fn();
  const onClose = vi.fn();
  render(<ReAuthModal open onConfirm={onConfirm} onClose={onClose} />);
  fireEvent.change(screen.getByPlaceholderText('Enter your password'), { target: { value: 'secret-pass' } });
  return { onConfirm, onClose };
}
const confirm = () => screen.getByRole('button', { name: /Confirm|Verifying/ }) as HTMLButtonElement;

describe('Settings re-check box', () => {
  it('route mode: needs a pass, checks through the route, and never signs the browser in again', async () => {
    const { onConfirm } = await renderModal();
    await waitFor(() => expect(ts.api.render).toHaveBeenCalled());
    expect(confirm().disabled).toBe(true);
    act(() => ts.widgets[0].callback('pass-1'));
    fireEvent.click(confirm());
    await waitFor(() => expect(onConfirm).toHaveBeenCalled());
    const post = fetchMock.mock.calls.find(([u, i]) => u === '/api/auth/sign-in' && i?.method === 'POST')!;
    expect(JSON.parse(String(post[1]!.body))).toEqual({ mode: 'recheck', password: 'secret-pass', captchaToken: 'pass-1' });
    expect(m.signInWithPassword).not.toHaveBeenCalled();
  });

  it('route mode: a paused account shows W2 and the action does not run', async () => {
    reply = { status: 429, body: { code: 'paused', message: W2 } };
    const { onConfirm } = await renderModal();
    await waitFor(() => expect(ts.api.render).toHaveBeenCalled());
    act(() => ts.widgets[0].callback('pass-1'));
    fireEvent.click(confirm());
    expect(await screen.findByText(W2)).toBeTruthy();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('before route mode: today’s direct check, no widget', async () => {
    ready = false;
    const { onConfirm } = await renderModal();
    await waitFor(() => expect(confirm().disabled).toBe(false));
    fireEvent.click(confirm());
    await waitFor(() => expect(onConfirm).toHaveBeenCalled());
    expect(m.signInWithPassword).toHaveBeenCalledWith({ email: 'owner@example.com', password: 'secret-pass' });
    expect(ts.api.render).not.toHaveBeenCalled();
  });
});
