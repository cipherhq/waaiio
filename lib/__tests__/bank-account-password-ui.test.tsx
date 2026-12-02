/** @vitest-environment jsdom */
/**
 * Saving the direct bank-transfer account asks the owner to confirm it is
 * them: a WhatsApp code when the account has a confirmed phone (Owner
 * 2026-12-02), otherwise (or on request) the password. The server checks it;
 * a wrong answer keeps the box open.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { PaymentsTab } from '@/app/dashboard/settings/tabs/PaymentsTab';
import type { SettingsTabProps } from '@/app/dashboard/settings/tabs/types';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
type AuthUser = { phone?: string; phone_confirmed_at?: string | null; email?: string; email_confirmed_at?: string | null };
const authUser = vi.hoisted(() => ({ current: null as null | AuthUser }));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    auth: { getUser: async () => ({ data: { user: authUser.current } }) },
    from: () => ({ select: () => ({ eq: () => ({ order: async () => ({ data: [], error: null }) }) }) }),
  }),
}));

const request = vi.fn();
const props: SettingsTabProps = {
  business: { id: 'biz-1', name: 'Shop', country_code: 'NG', subscription_tier: 'pro', metadata: {} } as SettingsTabProps['business'],
  capabilities: ['payment'], country: 'NG', curr: 'NGN', saving: false, saved: false,
  setSaving: vi.fn(), setSaved: vi.fn(), openSections: ['bank_account'], toggleSection: vi.fn(),
};

function bankPosts() {
  return request.mock.calls.filter(([url, options]) => url === '/api/dashboard/bank-account' && options?.method === 'POST');
}

async function fillForm() {
  render(<PaymentsTab {...props} />);
  await waitFor(() => expect(request).toHaveBeenCalled());
  const bankSelect = (await screen.findAllByRole('combobox'))
    .find(el => within(el).queryByRole('option', { name: 'GTBank' })) as HTMLSelectElement;
  fireEvent.change(bankSelect, { target: { value: 'GTBank' } });
  fireEvent.change(screen.getByPlaceholderText('0123456789'), { target: { value: '0123456789' } });
  fireEvent.change(screen.getByPlaceholderText('e.g. John Doe'), { target: { value: 'Shop Owner' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save Bank Account' }));
}

beforeEach(() => {
  authUser.current = null;
  request.mockReset();
  vi.stubGlobal('fetch', request);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('bank transfer account password prompt', () => {
  it('asks for the password before saving and sends it to the server', async () => {
    request.mockImplementation(async (url: string, options?: RequestInit) => {
      if (url === '/api/dashboard/bank-account' && options?.method === 'POST') {
        return { ok: true, status: 201, json: async () => ({ account: { id: 'a1', bank_name: 'GTBank', account_number: '0123456789', account_name: 'Shop Owner' } }) };
      }
      return { ok: true, status: 200, json: async () => ({ accounts: [], credentials: [], zones: [] }) };
    });
    await fillForm();

    // Nothing is sent until the password is confirmed.
    expect(await screen.findByRole('dialog')).toBeTruthy();
    expect(bankPosts()).toHaveLength(0);

    fireEvent.change(screen.getByPlaceholderText('Enter your password'), { target: { value: 'owner-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));

    await waitFor(() => expect(bankPosts()).toHaveLength(1));
    expect(JSON.parse(String(bankPosts()[0][1].body))).toMatchObject({
      business_id: 'biz-1', bank_name: 'GTBank', account_number: '0123456789', password: 'owner-password',
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('keeps the prompt open with the server error on a wrong password', async () => {
    request.mockImplementation(async (url: string, options?: RequestInit) => {
      if (url === '/api/dashboard/bank-account' && options?.method === 'POST') {
        return { ok: false, status: 403, json: async () => ({ error: 'Incorrect password' }) };
      }
      return { ok: true, status: 200, json: async () => ({ accounts: [], credentials: [], zones: [] }) };
    });
    await fillForm();
    fireEvent.change(await screen.findByPlaceholderText('Enter your password'), { target: { value: 'wrong' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));

    expect(await screen.findByText('Incorrect password')).toBeTruthy();
    expect(screen.getByRole('dialog')).toBeTruthy();
  });
});

describe('bank transfer account WhatsApp code (Owner 2026-12-02)', () => {
  function serverWith(bankResponse: { ok: boolean; status: number; body: unknown }) {
    request.mockImplementation(async (url: string, options?: RequestInit) => {
      if (url === '/api/auth/otp/send') return { ok: true, status: 200, json: async () => ({ pin_id: 'pin-1' }) };
      if (url === '/api/dashboard/bank-account' && options?.method === 'POST') {
        return { ok: bankResponse.ok, status: bankResponse.status, json: async () => bankResponse.body };
      }
      return { ok: true, status: 200, json: async () => ({ accounts: [], credentials: [], zones: [] }) };
    });
  }

  it('with a confirmed phone, the code is the main way: send code, enter it, confirm', async () => {
    authUser.current = { phone: '2348012345678', phone_confirmed_at: '2026-01-01T00:00:00Z' };
    serverWith({ ok: true, status: 201, body: { account: { id: 'a1', bank_name: 'GTBank', account_number: '0123456789', account_name: 'Shop Owner' } } });
    await fillForm();

    fireEvent.click(await screen.findByRole('button', { name: 'Send code' }));
    expect(await screen.findByText('Code sent to WhatsApp •••• 5678.')).toBeTruthy();
    const sent = request.mock.calls.find(([url]) => url === '/api/auth/otp/send');
    expect(JSON.parse(String(sent![1].body))).toEqual({ phone: '+2348012345678' });

    fireEvent.change(screen.getByPlaceholderText('Enter the 6-digit code'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(bankPosts()).toHaveLength(1));
    const body = JSON.parse(String(bankPosts()[0][1].body));
    expect(body).toMatchObject({ otpCode: '123456', challengeId: 'pin-1' });
    expect(body).not.toHaveProperty('password');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('a wrong code keeps the box open with the server message', async () => {
    authUser.current = { phone: '2348012345678', phone_confirmed_at: '2026-01-01T00:00:00Z' };
    serverWith({ ok: false, status: 403, body: { error: 'That code is incorrect or has expired.' } });
    await fillForm();
    fireEvent.click(await screen.findByRole('button', { name: 'Send code' }));
    await screen.findByText('Code sent to WhatsApp •••• 5678.');
    fireEvent.change(screen.getByPlaceholderText('Enter the 6-digit code'), { target: { value: '000000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByText('That code is incorrect or has expired.')).toBeTruthy();
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('the owner can switch to the password instead', async () => {
    authUser.current = { phone: '2348012345678', phone_confirmed_at: '2026-01-01T00:00:00Z' };
    serverWith({ ok: true, status: 201, body: { account: { id: 'a1', bank_name: 'GTBank', account_number: '0123456789', account_name: 'Shop Owner' } } });
    await fillForm();
    fireEvent.click(await screen.findByRole('button', { name: 'Use my current password instead' }));
    fireEvent.change(screen.getByPlaceholderText('Enter your password'), { target: { value: 'owner-password' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(bankPosts()).toHaveLength(1));
    expect(JSON.parse(String(bankPosts()[0][1].body))).toMatchObject({ password: 'owner-password' });
    expect(request.mock.calls.some(([url]) => url === '/api/auth/otp/send')).toBe(false);
  });

  it('cancel closes the box and sends nothing', async () => {
    authUser.current = { phone: '2348012345678', phone_confirmed_at: '2026-01-01T00:00:00Z' };
    serverWith({ ok: true, status: 201, body: {} });
    await fillForm();
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(bankPosts()).toHaveLength(0);
  });

  // Owner 2026-12-02: "We'll email you about this change." only when a real, confirmed email exists.
  it.each([
    [{ phone: '2348012345678', phone_confirmed_at: '2026-01-01T00:00:00Z', email: 'owner@example.com', email_confirmed_at: '2026-01-01T00:00:00Z' },
      "Customers pay into this account. To confirm it's you, use a WhatsApp code or your current password. We'll email you about this change."],
    [{ phone: '2348012345678', phone_confirmed_at: '2026-01-01T00:00:00Z', email: '2348012345678@phone.waaiio.com', email_confirmed_at: '2026-01-01T00:00:00Z' },
      "Customers pay into this account. To confirm it's you, use a WhatsApp code or your current password."],
    [{ email: 'owner@example.com', email_confirmed_at: '2026-01-01T00:00:00Z' },
      "Customers pay into this account. Enter your password to confirm. We'll email you about this change."],
    [{ email: 'typed@example.com', email_confirmed_at: null },
      'Customers pay into this account. Enter your password to confirm.'],
  ] as const)('box text for %j', async (user, expected) => {
    authUser.current = user;
    serverWith({ ok: true, status: 201, body: {} });
    await fillForm();
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(within(dialog).getByText((_, el) => el?.tagName === 'P' && el.textContent === expected)).toBeTruthy());
  });
});
