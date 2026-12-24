// @vitest-environment jsdom
/**
 * #1175 D5 on the rendered Settings > Account "Change Password" box: in route
 * mode, an account with no email (it signs in with a WhatsApp code) confirms
 * with a WhatsApp code only; there is no current-password field and no way
 * back to it. Before route mode, or for an account with an email, the box is
 * unchanged. The server refusal is tested in account-password-route.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';

const m = vi.hoisted(() => ({
  user: { id: 'u1', email: null as string | null, phone: '2348031234567', phone_confirmed_at: '2026-01-01T00:00:00Z' },
  routeMode: true as boolean | null,
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams() }));
vi.mock('next/link', () => ({ default: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock('@/components/dashboard/DashboardProvider', async () => {
  // S10: AccountTab now reads useTierRequirements; return the built-in constant (inert default).
  const { CAPABILITY_TIER_REQUIREMENTS } = await vi.importActual<typeof import('@/shared/capabilities')>('@/shared/capabilities');
  return { useCapabilities: () => ({}), useTierRequirements: () => CAPABILITY_TIER_REQUIREMENTS };
});
vi.mock('@/components/dashboard/ReAuthModal', () => ({ ReAuthModal: () => null }));
vi.mock('@/components/auth/useSigninRouteMode', () => ({ useSigninRouteMode: () => ({ routeMode: m.routeMode, forwardCaptcha: false }) }));
vi.mock('@/components/auth/BotPasses', () => ({ useBotPasses: () => ({ ready: true, take: () => ['pass'], checks: null }) }));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    auth: {
      getUser: async () => ({ data: { user: m.user } }),
      mfa: { listFactors: async () => ({ data: { totp: [] }, error: null }) },
    },
    from: () => { const q: any = {}; q.select = () => q; q.eq = () => q; q.maybeSingle = async () => ({ data: null }); q.single = async () => ({ data: null }); return q; },
  }),
}));

import { AccountTab } from '@/app/dashboard/settings/tabs/AccountTab';
import type { SettingsTabProps } from '@/app/dashboard/settings/tabs/types';

const props: SettingsTabProps = {
  business: { id: 'b1', subscription_tier: 'free', country_code: 'NG' } as SettingsTabProps['business'],
  capabilities: [], country: 'NG', curr: 'NGN', saving: false, setSaving: vi.fn(),
  saved: false, setSaved: vi.fn(), openSections: ['plan'], toggleSection: vi.fn(),
};
const NOTE = 'Your account has no email, so please confirm with a WhatsApp code to change your password.';

beforeEach(() => {
  m.user = { id: 'u1', email: null, phone: '2348031234567', phone_confirmed_at: '2026-01-01T00:00:00Z' };
  m.routeMode = true;
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('D5: phone-only Change Password', () => {
  it('route mode, no email: WhatsApp code only, no current-password field or way back', async () => {
    render(<AccountTab {...props} />);
    expect(await screen.findByText(NOTE)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Send code' })).toBeTruthy();
    expect(screen.queryByPlaceholderText('Enter current password')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Use my current password instead' })).toBeNull();
  });

  it('before route mode, the same account keeps the current-password field', async () => {
    m.routeMode = false;
    render(<AccountTab {...props} />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Use a WhatsApp code instead' })).toBeTruthy());
    expect(screen.getByPlaceholderText('Enter current password')).toBeTruthy();
    expect(screen.queryByText(NOTE)).toBeNull();
  });

  it('route mode, with an email: unchanged', async () => {
    m.user = { ...m.user, email: 'owner@example.com' };
    render(<AccountTab {...props} />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Use a WhatsApp code instead' })).toBeTruthy());
    expect(screen.getByPlaceholderText('Enter current password')).toBeTruthy();
    expect(screen.queryByText(NOTE)).toBeNull();
  });
});
