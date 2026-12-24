// @vitest-environment jsdom
/**
 * The settings page sends password and two-step changes to the server
 * routes (which check the password/code and write the audit), and turning
 * two-step off needs a current code.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const mocks = vi.hoisted(() => ({ setSession: vi.fn(), updateUser: vi.fn(), unenroll: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams() }));
vi.mock('next/link', () => ({ default: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock('@/components/dashboard/DashboardProvider', async () => {
  // S10: AccountTab now reads useTierRequirements; return the built-in constant (inert default).
  const { CAPABILITY_TIER_REQUIREMENTS } = await vi.importActual<typeof import('@/shared/capabilities')>('@/shared/capabilities');
  return { useCapabilities: () => ({}), useTierRequirements: () => CAPABILITY_TIER_REQUIREMENTS };
});
vi.mock('@/components/dashboard/ReAuthModal', () => ({ ReAuthModal: () => null }));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    auth: {
      setSession: mocks.setSession,
      updateUser: mocks.updateUser,
      mfa: {
        listFactors: async () => ({ data: { totp: [{ id: 'factor-1', status: 'verified' }] }, error: null }),
        unenroll: mocks.unenroll,
      },
    },
  }),
}));
import { AccountTab } from '@/app/dashboard/settings/tabs/AccountTab';
import type { SettingsTabProps } from '@/app/dashboard/settings/tabs/types';

const props: SettingsTabProps = {
  business: { id: 'biz-1', subscription_tier: 'free', country_code: 'NG' } as SettingsTabProps['business'],
  capabilities: [], country: 'NG', curr: 'NGN', saving: false, setSaving: vi.fn(),
  saved: false, setSaved: vi.fn(), openSections: ['plan'], toggleSection: vi.fn(),
};
const request = vi.fn();
const calls = (url: string) => request.mock.calls.filter(([u]) => u === url);

beforeEach(() => {
  request.mockReset();
  mocks.setSession.mockReset();
  mocks.updateUser.mockReset();
  mocks.unenroll.mockReset();
  vi.stubGlobal('fetch', request);
  vi.stubGlobal('confirm', () => true);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('AccountTab security changes go through the server', () => {
  it('password change sends the current password to the server and shows its error', async () => {
    request.mockImplementation(async (url: string) => url === '/api/account/password'
      ? { ok: false, status: 403, json: async () => ({ error: 'Current password is incorrect.' }) }
      : { ok: true, status: 200, json: async () => ({}) });
    render(<AccountTab {...props} />);
    fireEvent.change(screen.getByPlaceholderText('Enter current password'), { target: { value: 'old-pass' } });
    fireEvent.change(screen.getByPlaceholderText('Min 8 characters'), { target: { value: 'new-pass-123' } });
    fireEvent.change(screen.getByPlaceholderText('Re-enter new password'), { target: { value: 'new-pass-123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Update Password' }));

    expect(await screen.findByText('Current password is incorrect.')).toBeTruthy();
    expect(JSON.parse(String(calls('/api/account/password')[0][1].body))).toEqual({ currentPassword: 'old-pass', newPassword: 'new-pass-123' });
    expect(mocks.updateUser).not.toHaveBeenCalled();
    expect(calls('/api/account/audit')).toHaveLength(0);
  });

  it('turning two-step off needs a code, which goes to the server', async () => {
    request.mockImplementation(async (url: string) => url === '/api/account/mfa'
      ? { ok: true, status: 200, json: async () => ({ success: true, session: { access_token: 'a2', refresh_token: 'r2' } }) }
      : { ok: true, status: 200, json: async () => ({}) });
    render(<AccountTab {...props} />);
    const disable = await screen.findByRole('button', { name: 'Disable Two-Factor' });
    expect((disable as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(screen.getByLabelText(/current 6-digit code/), { target: { value: '12a3456' } });
    expect((disable as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(disable);

    await screen.findByText('Two-factor authentication has been disabled.');
    expect(JSON.parse(String(calls('/api/account/mfa')[0][1].body))).toEqual({ action: 'disable', factorId: 'factor-1', code: '123456' });
    expect(mocks.unenroll).not.toHaveBeenCalled();
    expect(mocks.setSession).toHaveBeenCalledWith({ access_token: 'a2', refresh_token: 'r2' });
    expect(calls('/api/account/audit')).toHaveLength(0);
  });

  it('a rejected code keeps two-step on', async () => {
    request.mockImplementation(async (url: string) => url === '/api/account/mfa'
      ? { ok: false, status: 403, json: async () => ({ error: 'Invalid code. Please try again.' }) }
      : { ok: true, status: 200, json: async () => ({}) });
    render(<AccountTab {...props} />);
    await screen.findByRole('button', { name: 'Disable Two-Factor' });
    fireEvent.change(screen.getByLabelText(/current 6-digit code/), { target: { value: '000000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Disable Two-Factor' }));
    expect(await screen.findByText('Invalid code. Please try again.')).toBeTruthy();
    await waitFor(() => expect(screen.getByText('Two-factor authentication is enabled')).toBeTruthy());
    expect(mocks.setSession).not.toHaveBeenCalled();
  });
});
