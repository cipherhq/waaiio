// @vitest-environment jsdom
/**
 * #1175 F17, W16, W17 on the rendered merchant pages:
 * - /login/lost-phone shows W17 and "Send request"; after sending, the code
 *   step; once the code (and the email link, when there is an email) are
 *   confirmed, the "an admin will finish it" message.
 * - /two-step/confirm only shows W16 and the "Yes, remove it" button on
 *   opening (nothing is confirmed by opening the link); the press confirms.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const W17 = "Lost the phone with your authenticator app? Send a request and a Waaiio admin will help. We will send a code to the phone number saved for your business and a link to your email to confirm it's you. A replacement SIM on the same number still gets the code.";
const W16_BODY = 'Someone asked Waaiio to remove two-step sign-in from your account. If this was you, tap the button below to confirm. If not, ignore this email and contact Waaiio support.';

const nav = vi.hoisted(() => ({ params: new URLSearchParams() }));
vi.mock('next/navigation', () => ({ useSearchParams: () => nav.params }));
vi.mock('next/link', () => ({ default: ({ children, ...p }: any) => React.createElement('a', p, children) }));

let status: Record<string, unknown> = { requestId: null };
let getStatus = 200;
const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
  if (!init || !init.method || init.method === 'GET') return new Response(JSON.stringify(status), { status: getStatus });
  const body = JSON.parse(String(init.body));
  if (body.action === 'request') {
    status = { requestId: 'req-1', phoneLast4: '2222', hasEmail: true, codeConfirmed: false, emailConfirmed: false };
    return new Response(JSON.stringify(status));
  }
  if (body.action === 'code') {
    if (body.code !== '654321') return new Response(JSON.stringify({ error: 'That code is wrong or has expired. Please try again.' }), { status: 400 });
    status = { ...status, codeConfirmed: true };
    return new Response(JSON.stringify(status));
  }
  if (body.action === 'email') return new Response(JSON.stringify(body.token === 'good' ? { confirmed: true } : { error: 'x' }), { status: body.token === 'good' ? 200 : 410 });
  return new Response('{}');
});

beforeEach(() => {
  vi.clearAllMocks();
  status = { requestId: null };
  getStatus = 200;
  nav.params = new URLSearchParams();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('/login/lost-phone (W17)', () => {
  async function renderPage() {
    const { default: Page } = await import('@/app/(auth)/login/lost-phone/page');
    render(<Page />);
  }

  it('shows W17 and Send request; then the code step for the business number', async () => {
    await renderPage();
    expect(await screen.findByText(W17)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Send request' }));
    expect(await screen.findByText("We sent a code on WhatsApp to your business phone ending 2222. Enter it below.")).toBeTruthy();
    expect(screen.getByText('We also sent a link to your email. Open it and tap "Yes, remove it".')).toBeTruthy();
  });

  it('a wrong code shows the error; the right code is confirmed; with the email confirmed, the finish message', async () => {
    await renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Send request' }));
    const input = await screen.findByLabelText('WhatsApp code');
    fireEvent.change(input, { target: { value: '111111' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm code' }));
    expect((await screen.findByRole('alert')).textContent).toBe('That code is wrong or has expired. Please try again.');
    fireEvent.change(screen.getByLabelText('WhatsApp code'), { target: { value: '654321' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm code' }));
    expect(await screen.findByText('Code confirmed.')).toBeTruthy();
    // The email link is tapped elsewhere; the page shows it on its next look.
    status = { ...status, emailConfirmed: true };
    cleanup();
    await renderPage();
    expect(await screen.findByText('Thank you. A Waaiio admin will remove two-step sign-in from your account and let you know.')).toBeTruthy();
  });

  it('without an email, the code alone completes the merchant’s part (admin calls next)', async () => {
    status = { requestId: 'req-1', phoneLast4: '2222', hasEmail: false, codeConfirmed: false, emailConfirmed: false };
    await renderPage();
    expect(await screen.findByText('Your account has no email, so a Waaiio admin will call your business number to confirm it is you.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('WhatsApp code'), { target: { value: '654321' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm code' }));
    expect(await screen.findByText('Thank you. A Waaiio admin will remove two-step sign-in from your account and let you know.')).toBeTruthy();
  });

  it('a pending request can be sent again (new code and link); without an email the button says "Send a new code"', async () => {
    status = { requestId: 'req-1', phoneLast4: '2222', hasEmail: true, codeConfirmed: false, emailConfirmed: false };
    await renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Send a new code and link' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(c => c[1]?.method === 'POST' && JSON.parse(String(c[1].body)).action === 'request')).toBe(true));
    cleanup();
    status = { requestId: 'req-1', phoneLast4: '2222', hasEmail: false, codeConfirmed: false, emailConfirmed: false };
    await renderPage();
    expect(await screen.findByRole('button', { name: 'Send a new code' })).toBeTruthy();
  });

  it('signed out: asks to sign in first and sends nothing', async () => {
    getStatus = 401;
    await renderPage();
    expect(await screen.findByText(/Please sign in first/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Send request' })).toBeNull();
  });
});

describe('/two-step/confirm (W16)', () => {
  async function renderPage(r: string, t: string) {
    nav.params = new URLSearchParams({ r, t });
    const { default: Page } = await import('@/app/(auth)/two-step/confirm/page');
    render(<Page />);
  }

  it('opening the link confirms nothing; the button press does', async () => {
    await renderPage('req-1', 'good');
    expect(await screen.findByText(W16_BODY)).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Yes, remove it' }));
    expect(await screen.findByText('Thank you, your request is confirmed. A Waaiio admin will finish it and let you know.')).toBeTruthy();
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]!.body))).toEqual({ action: 'email', requestId: 'req-1', token: 'good' });
  });

  it('an expired or used link says so', async () => {
    await renderPage('req-1', 'old');
    fireEvent.click(await screen.findByRole('button', { name: 'Yes, remove it' }));
    expect(await screen.findByText('This link has expired or was already used.')).toBeTruthy();
  });
});
