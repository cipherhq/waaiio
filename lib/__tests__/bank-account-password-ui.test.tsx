/** @vitest-environment jsdom */
/**
 * Saving the direct bank-transfer account asks for the owner's password and
 * sends it to the server; a wrong password keeps the prompt open.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { PaymentsTab } from '@/app/dashboard/settings/tabs/PaymentsTab';
import type { SettingsTabProps } from '@/app/dashboard/settings/tabs/types';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ from: () => ({ select: () => ({ eq: () => ({ order: async () => ({ data: [], error: null }) }) }) }) }) }));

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
