// @vitest-environment jsdom
/**
 * Own number S4 part B (C10–C14, D18, interpretation I14): Account settings no longer offers the old disconnect
 * with an authenticator code, and an old replacement waiting for that code asks the owner to contact support.
 * Nothing here can reach the old step-up or disconnect routes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { SettingsTabProps } from '@/app/dashboard/settings/tabs/types';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams() }));
vi.mock('next/link', () => ({ default: ({ children, href, className }: { children: ReactNode; href: string; className?: string }) => <a href={href} className={className}>{children}</a> }));
vi.mock('@/components/dashboard/DashboardProvider', async () => {
  // S10: AccountTab now reads useTierRequirements; return the built-in constant (inert default).
  const { CAPABILITY_TIER_REQUIREMENTS } = await vi.importActual<typeof import('@/shared/capabilities')>('@/shared/capabilities');
  return { useCapabilities: () => ({}), useBusiness: () => ({ id: 'business', country_code: 'NG' }), useTierRequirements: () => CAPABILITY_TIER_REQUIREMENTS };
});
vi.mock('@/components/dashboard/ReAuthModal', () => ({ ReAuthModal: () => null }));
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ auth: { setSession: vi.fn(), getUser: async () => ({ data: { user: null } }),
  mfa: { listFactors: async () => ({ data: { totp: [] }, error: null }) },
} }) }));
import { AccountTab } from '@/app/dashboard/settings/tabs/AccountTab';
import ConnectWhatsAppPage from '@/app/dashboard/whatsapp/connect/page';

const props: SettingsTabProps = {
  business: { id: 'business', name: 'Merchant', subscription_tier: 'free', country_code: 'NG' } as SettingsTabProps['business'],
  capabilities: [], country: 'NG', curr: 'NGN', saving: false, setSaving: vi.fn(), saved: false, setSaved: vi.fn(),
  openSections: ['plan'], toggleSection: vi.fn(),
};
const ownChannel = {
  wa_method: 'transfer', channel: { phone_number: '+2348000000000', display_name: 'Existing', connection_status: 'active' },
  shared_targets: [{ id: 'shared-one', phone_number: '+2348000000001', country_code: 'NG' }],
};
const sharedChannel = { wa_method: 'shared', channel: null };
let requests: string[];
let channel: object;
let open: boolean;
beforeEach(() => {
  requests = []; channel = ownChannel; open = false;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    requests.push(url);
    if (url.includes('/api/own-number/open')) return Response.json({ open });
    if (url.includes('/connection-status')) return Response.json({ available: false, active_channel: { id: 'active', ...ownChannel.channel }, candidate: { id: 'candidate-selected', status: 'ready', connection_source: 'embedded_signup', phone_number_display: '+234****1234' } });
    if (url.includes('/settings/whatsapp-channel')) return Response.json(channel);
    return Response.json({});
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const noOldRoutes = () => expect(requests.filter(url => /step-up|add-number/.test(url))).toEqual([]);

describe('Account settings, WhatsApp Number (C10–C14)', () => {
  it.each([false, true])('own number, open=%s: only a WhatsApp Setup link; no destination, Disconnect or authenticator', async isOpen => {
    open = isOpen;
    const { container } = render(<AccountTab {...props} />);
    const setup = await screen.findByRole('link', { name: 'WhatsApp Setup' });
    expect(setup.getAttribute('href')).toBe('/dashboard/whatsapp');
    expect(screen.queryByRole('combobox', { name: /Shared destination/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Disconnect' })).toBeNull();
    expect(screen.queryByText(/Reconnect with new number/)).toBeNull();
    await waitFor(() => expect(container.textContent).toContain(isOpen
      ? "You can change your number or go back to Waaiio's shared number. Your link and business records stay the same. Old WhatsApp chats don't move."
      : 'Changing to a new number is coming soon. Your permanent business link and business records stay the same; old WhatsApp chat history does not transfer.'));
    noOldRoutes();
  });

  it('shared, off: today\'s line and "coming soon", with no link to connect', async () => {
    channel = sharedChannel;
    render(<AccountTab {...props} />);
    expect(await screen.findByText('Using the shared platform number. Customers reach your business by texting your bot code.')).toBeTruthy();
    expect(screen.getByText('Your own number is coming soon.')).toBeTruthy();
    expect(screen.queryByRole('link', { name: /Connect your own WhatsApp number/ })).toBeNull();
  });

  it('shared, open: the approved line and the link to connect', async () => {
    channel = sharedChannel; open = true;
    render(<AccountTab {...props} />);
    expect(await screen.findByText("You're on Waaiio's shared number. Customers reach you with your link or bot code.")).toBeTruthy();
    expect(screen.getByRole('link', { name: /Connect your own WhatsApp number/ }).getAttribute('href')).toBe('/dashboard/whatsapp/connect');
    expect(screen.queryByText('Your own number is coming soon.')).toBeNull();
  });
});

describe('connect page, an old replacement waiting for an authenticator code (D18)', () => {
  it('asks the owner to contact support and never starts a step-up', async () => {
    render(<ConnectWhatsAppPage />);
    expect(await screen.findByText('Please contact Waaiio support to do this.')).toBeTruthy();
    expect(screen.queryByText('Verify Your Identity')).toBeNull();
    expect(screen.queryByPlaceholderText('000000')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Start verification' })).toBeNull();
    noOldRoutes();
  });
});
