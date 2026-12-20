// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CapabilityId } from '@/lib/capabilities/types';

/* ─── controllable state ─── */
const state = vi.hoisted(() => ({
  capabilities: [] as CapabilityId[],
  category: 'salon',
  tier: 'business',
  pathname: '/dashboard',
  multipleBusinesses: false,
  chatUnreadCount: 0,
  alertUnreadCount: 0,
  switchBusiness: vi.fn(),
  tierRequirements: {} as Partial<Record<CapabilityId, 'growth' | 'business'>>,
}));

/* ─── mocks ─── */
vi.mock('@/lib/capabilities/types', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/capabilities/types')>();
  return {
    ...actual,
    CAPABILITY_TIER_REQUIREMENTS: {
      ...actual.CAPABILITY_TIER_REQUIREMENTS,
      // Unequal requirements are a test-only fixture for ALL vs ANY eligibility.
      get loyalty() { return state.tierRequirements.loyalty ?? actual.CAPABILITY_TIER_REQUIREMENTS.loyalty; },
      get membership() { return state.tierRequirements.membership ?? actual.CAPABILITY_TIER_REQUIREMENTS.membership; },
    },
  };
});

vi.mock('@/components/dashboard/DashboardProvider', () => ({
  useDashboard: () => ({
    business: {
      id: 'biz-1', name: 'Test Biz', slug: 'test-biz', category: state.category,
      subscription_tier: state.tier, capabilities: state.capabilities,
      logo_url: null, bot_code: 'TEST', metadata: {},
    },
    allBusinesses: [
      { id: 'biz-1', name: 'Test Biz', slug: 'test-biz', category: 'salon', logo_url: null },
      ...(state.multipleBusinesses ? [{ id: 'biz-2', name: 'Other Biz', slug: 'other-biz', category: 'salon', logo_url: null }] : []),
    ],
    switchingBusiness: false, switchBusiness: state.switchBusiness,
  }),
  useCapabilities: () => ({
    capabilities: state.capabilities,
    hasCapability: (cap: CapabilityId) => state.capabilities.includes(cap),
  }),
  useIsReseller: () => false,
  useBusiness: () => ({
    id: 'biz-1', name: 'Test Biz', slug: 'test-biz', category: state.category,
    subscription_tier: state.tier, capabilities: state.capabilities,
    logo_url: null, bot_code: 'TEST', metadata: {},
  }),
}));

vi.mock('next/link', () => ({
  default: ({ children, href, ...props }: React.PropsWithChildren<{ href: string }>) => (
    <a href={href} {...props}>{children}</a>
  ),
}));
vi.mock('next/image', () => ({ default: (props: Record<string, unknown>) => <img {...props} /> }));
vi.mock('next/navigation', () => ({
  usePathname: () => state.pathname,
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({ auth: { signOut: vi.fn().mockResolvedValue({}) } }),
}));
vi.mock('@/hooks/useChatUnreadCount', () => ({ useChatUnreadCount: () => state.chatUnreadCount }));
vi.mock('@/hooks/useAlertUnreadCount', () => ({ useAlertUnreadCount: () => state.alertUnreadCount }));
vi.mock('@/hooks/useCategoryConfig', () => ({ useCategoryConfig: () => ({ labels: null }) }));
vi.mock('@/lib/tooltips', () => ({ PAGE_TOOLTIPS: {} }));

import { Sidebar } from '@/components/dashboard/Sidebar';
import { CAPABILITIES } from '@/lib/capabilities/types';

/* ─── helpers ─── */
function setCaps(...caps: CapabilityId[]) { state.capabilities = caps; }
function setTier(t: string) { state.tier = t; }

function expandAddFeatures() {
  const button = screen.getByRole('button', { name: 'Available features' });
  const section = button.parentElement!;
  fireEvent.click(button);
  return section;
}

beforeEach(() => {
  state.capabilities = [];
  state.category = 'salon';
  state.tier = 'business';
  state.tierRequirements = {};
  state.pathname = '/dashboard';
  state.multipleBusinesses = false;
  state.chatUnreadCount = 0;
  state.alertUnreadCount = 0;
  state.switchBusiness.mockClear();
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  document.documentElement.classList.remove('dark');
});

/* ─── tests ─── */
describe('Sidebar capability gating (#762)', () => {
  it('shows managed Waaiio Verify only from the scoped server projection, beside Instant Win', () => {
    setCaps('promo_verification', 'genuine_check');
    const view = render(<Sidebar />);
    expect(screen.queryByRole('link', { name: 'Waaiio Verify' })).toBeNull();
    view.rerender(<Sidebar verifyAccess />);
    const businessSection = within(screen.getByText('Your Business').parentElement!);
    const features = businessSection.getAllByRole('link').map(link => link.textContent?.trim());
    const instantWin = features.indexOf('Instant Win');
    expect(features[instantWin + 1]).toBe('Waaiio Verify');
    expect(businessSection.getByRole('link', { name:'Waaiio Verify' }).getAttribute('href')).toBe('/dashboard/genuine-check');
    view.rerender(<Sidebar verifyAccess={false} />);
    expect(screen.queryByRole('link', { name:'Waaiio Verify' })).toBeNull();
  });

  describe('Owner-approved capability grouping (#1044)', () => {
    it('places capability operating pages in Your Business while retaining growth and money utilities', () => {
      setCaps(...CAPABILITIES.map(cap => cap.id));
      render(<Sidebar />);
      const businessSection = within(screen.getByText('Your Business').parentElement!);
      for (const label of ['Bookings', 'Calendar', 'Chat', 'Custom flows', 'Orders', 'Tickets',
        'Subscriptions', 'Invoices', 'Payment Requests', 'Scan to Pay', 'Quotes', 'Packages',
        'Audiences', 'Broadcasts', 'Keyword Campaigns', 'Reviews', 'Loyalty', 'Loyalty Tiers',
        'Referrals', 'Instant Win', 'Parties', 'Surveys & Forms', 'Polls']) {
        expect(businessSection.getByRole('link', { name: label })).toBeTruthy();
      }
      const grow = within(screen.getByText('Grow').parentElement!);
      expect(grow.getAllByRole('link').map(link => link.textContent?.trim())).toEqual([
        'Growth', 'Analytics', 'Flow Analytics', 'QR Code & Link',
      ]);
      const money = within(screen.getByText('Money').parentElement!);
      expect(money.getAllByRole('link').map(link => link.textContent?.trim())).toEqual([
        'Payments Received', 'Revenue', 'Payouts', 'Pending Transfers', 'Billing',
      ]);
    });

    it('keeps Events-category Parties in the business section and preserves category exclusions', () => {
      setCaps('ticketing', 'scheduling');
      state.category = 'events';
      const view = render(<Sidebar />);
      expect(within(screen.getByText('Your Events').parentElement!).getByRole('link', { name: 'Parties' }).getAttribute('href'))
        .toBe('/dashboard/parties');
      view.unmount();
      state.category = 'church';
      render(<Sidebar />);
      expect(screen.queryByRole('link', { name: 'Calendar' })).toBeNull();
    });

    it('retains accessible mobile navigation and closes the drawer after following a moved link', () => {
      setCaps('poll', 'feedback');
      render(<Sidebar />);
      fireEvent.click(screen.getByRole('button', { name: 'Open menu' }));
      const drawer = screen.getByRole('dialog', { name: 'Navigation menu' });
      const group = within(drawer).getByText('Your Business').parentElement!;
      const poll = within(group).getByRole('link', { name: 'Polls' });
      poll.focus();
      expect(document.activeElement).toBe(poll);
      expect(poll.getAttribute('href')).toBe('/dashboard/polls');
      fireEvent.click(poll);
      expect(screen.queryByRole('dialog', { name: 'Navigation menu' })).toBeNull();
    });
  });
  describe('Loyalty Tiers essential nav (requireAllCapabilities: true)', () => {
    it('NOT shown when neither loyalty nor membership is enabled', () => {
      setCaps('scheduling');
      render(<Sidebar />);
      expect(screen.queryByText('Loyalty Tiers')).toBeNull();
    });

    it('NOT shown when only loyalty is enabled', () => {
      setCaps('loyalty');
      render(<Sidebar />);
      // Not in essential links
      const links = screen.getAllByRole('link');
      const tierLink = links.find(l => l.textContent?.trim() === 'Loyalty Tiers');
      expect(tierLink).toBeUndefined();
    });

    it('NOT shown when only membership is enabled', () => {
      setCaps('membership');
      render(<Sidebar />);
      const links = screen.getAllByRole('link');
      const tierLink = links.find(l => l.textContent?.trim() === 'Loyalty Tiers');
      expect(tierLink).toBeUndefined();
    });

    it('IS shown when both loyalty AND membership are enabled', () => {
      setCaps('loyalty', 'membership');
      render(<Sidebar />);
      expect(screen.getByText('Loyalty Tiers')).toBeTruthy();
    });
  });

  describe('Loyalty Tiers in Add Features (ALL-capability tier eligibility)', () => {
    it('with only loyalty enabled: Loyalty Tiers appears in Add Features, not essential', () => {
      setCaps('loyalty');
      render(<Sidebar />);
      // Not in essential nav
      const essentialLinks = screen.getAllByRole('link');
      expect(essentialLinks.find(l => l.textContent?.trim() === 'Loyalty Tiers')).toBeUndefined();
      // Expand Add Features
      const section = expandAddFeatures();
      // Now Loyalty Tiers should appear inside Add Features
      expect(screen.getByText('Loyalty Tiers')).toBeTruthy();
      expect(within(section).getByRole('link', { name: 'Loyalty Tiers' }).getAttribute('href'))
        .toBe('/dashboard/membership');
    });

    it('with neither capability: Loyalty Tiers in Add Features (not essential)', () => {
      setCaps('scheduling');
      render(<Sidebar />);
      expect(screen.queryByRole('link', { name: /^Loyalty Tiers/ })).toBeNull();
      const section = expandAddFeatures();
      const tierLink = within(section).getByRole('link', { name: 'Loyalty Tiers' });
      expect(tierLink.getAttribute('href')).toBe('/dashboard/membership');
      // The only rendered Tiers link belongs to the actual Add Features section.
      expect(screen.getAllByRole('link', { name: /^Loyalty Tiers/ })).toEqual([tierLink]);
      const essentialLinks = screen.getAllByRole('link').filter(link => !section.contains(link));
      expect(essentialLinks.length).toBeGreaterThan(0);
      expect(essentialLinks.find(link => link.textContent?.trim() === 'Loyalty Tiers')).toBeUndefined();
    });

    it('with both capabilities: Loyalty Tiers is in essential nav, not Add Features', () => {
      setCaps('loyalty', 'membership', 'scheduling');
      render(<Sidebar />);
      // Should be in essential (before Add Features)
      expect(screen.getByText('Loyalty Tiers')).toBeTruthy();
      const tierLink = screen.getByRole('link', { name: 'Loyalty Tiers' });
      const section = expandAddFeatures();
      expect(section.contains(tierLink)).toBe(false);
      expect(within(section).queryByRole('link', { name: /^Loyalty Tiers/ })).toBeNull();
      expect(screen.getAllByRole('link', { name: /^Loyalty Tiers/ })).toEqual([tierLink]);
    });
  });

  describe('Add Features placement with unequal test-only tier requirements', () => {
    it.each([
      { loyalty: 'growth', membership: 'business', tier: 'growth', upgrade: true },
      { loyalty: 'business', membership: 'growth', tier: 'growth', upgrade: true },
      { loyalty: 'growth', membership: 'business', tier: 'business', upgrade: false },
      { loyalty: 'business', membership: 'growth', tier: 'business', upgrade: false },
    ] as const)('loyalty=$loyalty membership=$membership tier=$tier requires upgrade=$upgrade',
      ({ loyalty, membership, tier, upgrade }) => {
        state.tierRequirements = { loyalty, membership };
        setTier(tier);
        setCaps('scheduling');
        render(<Sidebar />);
        expect(screen.queryByRole('link', { name: /^Loyalty Tiers/ })).toBeNull();
        const section = expandAddFeatures();
        const link = within(section).getByRole('link', { name: /^Loyalty Tiers/ });
        expect(screen.getAllByRole('link', { name: /^Loyalty Tiers/ })).toEqual([link]);
        expect(link.getAttribute('href')).toBe(upgrade ? '/dashboard/billing' : '/dashboard/membership');
        expect(link.getAttribute('title')).toBe(upgrade ? 'Upgrade to unlock Loyalty Tiers' : '');
        // These headings and links are siblings in the rendered subsection.
        let heading = link.previousElementSibling;
        while (heading && heading.tagName !== 'P') heading = heading.previousElementSibling;
        expect(heading?.textContent).toBe(upgrade ? 'Upgrade to Unlock' : 'Available to Add');
      });
  });

  describe('Loyalty link (ANY semantics preserved)', () => {
    it('shown when loyalty is enabled', () => {
      setCaps('loyalty');
      render(<Sidebar />);
      expect(screen.getByText('Loyalty')).toBeTruthy();
    });

    it('not in essential nav when loyalty is not enabled', () => {
      setCaps('scheduling');
      render(<Sidebar />);
      const links = screen.getAllByRole('link');
      const loyaltyLink = links.find(l => l.textContent?.trim() === 'Loyalty');
      expect(loyaltyLink).toBeUndefined();
    });
  });

  describe('Bookings (ANY of 4 capabilities — unrelated ANY preserved)', () => {
    it('shown when only scheduling is present', () => {
      setCaps('scheduling');
      render(<Sidebar />);
      expect(screen.getByText('Bookings')).toBeTruthy();
    });

    it('shown when only appointment is present', () => {
      setCaps('appointment');
      render(<Sidebar />);
      expect(screen.getByText('Bookings')).toBeTruthy();
    });
  });
});


describe('Collapsible dashboard navigation (#1469)', () => {
  it('collapses each section independently and reopens the active section on navigation', () => {
    setCaps('ordering');
    const view = render(<Sidebar />);
    const main = screen.getByRole('button', { name: 'Main' });
    const business = screen.getByRole('button', { name: 'Your Business' });
    const settings = screen.getByRole('button', { name: 'Settings' });
    fireEvent.click(main);
    fireEvent.click(business);
    fireEvent.click(settings);
    expect(main.getAttribute('aria-expanded')).toBe('false');
    expect(business.getAttribute('aria-expanded')).toBe('false');
    expect(settings.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('link', { name: 'Overview' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Products' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Help' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Growth' })).toBeTruthy();
    expect(screen.getAllByRole('link', { name: 'Add Features' })).toHaveLength(1);

    state.pathname = '/dashboard/products';
    view.rerender(<Sidebar />);
    expect(business.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('link', { name: 'Products' }).getAttribute('aria-current')).toBe('page');
    expect(settings.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(settings);
    expect(screen.getByRole('link', { name: 'Help' })).toBeTruthy();
  });

  it('keeps labeled accessible controls, badges, and all enabled destinations in the rail', () => {
    setCaps('chat', 'ordering');
    state.multipleBusinesses = true;
    state.chatUnreadCount = 2;
    state.alertUnreadCount = 14;
    render(<Sidebar />);
    fireEvent.click(screen.getByRole('button', { name: 'Your Business' }));
    fireEvent.click(screen.getByRole('button', { name: 'Collapse sidebar' }));
    const desktop = within(screen.getByRole('complementary'));
    expect(screen.getByRole('complementary').className).toContain('md:w-16');
    expect(desktop.getByRole('link', { name: 'Overview' }).getAttribute('aria-current')).toBe('page');
    expect(desktop.getByRole('link', { name: 'Chat, 2 unread' }).textContent).toContain('2');
    expect(desktop.getByRole('link', { name: 'Alerts, 14 unread' }).textContent).toContain('14');
    expect(desktop.getByRole('link', { name: 'Products' }).getAttribute('title')).toBe('Products');
    expect(desktop.getByRole('link', { name: 'Add Features' }).getAttribute('title')).toBe('Add Features');
    expect(desktop.getByRole('link', { name: 'Back to Website' })).toBeTruthy();
    expect(desktop.getByRole('button', { name: 'Sign Out' })).toBeTruthy();
    fireEvent.click(desktop.getByRole('button', { name: 'Dark Mode' }));
    expect(desktop.getByRole('button', { name: 'Light Mode' })).toBeTruthy();
    expect(document.documentElement.classList.contains('dark')).toBe(true);

    fireEvent.click(desktop.getByRole('button', { name: 'Switch business, Test Biz' }));
    fireEvent.click(desktop.getByRole('option', { name: /Other Biz/ }));
    expect(state.switchBusiness).toHaveBeenCalledWith('biz-2');
    expect(desktop.queryByRole('listbox')).toBeNull();

    fireEvent.click(desktop.getByRole('button', { name: 'Available features' }));
    expect(desktop.getByText('Available to Add')).toBeTruthy();
    fireEvent.click(desktop.getByRole('button', { name: 'Expand sidebar' }));
    expect(screen.getByRole('complementary').className).toContain('md:w-64');
    expect(desktop.getByRole('button', { name: 'Your Business' }).getAttribute('aria-expanded')).toBe('false');
    expect(desktop.queryByRole('link', { name: 'Products' })).toBeNull();
  });

  it('restores desktop and section preferences while keeping the mobile drawer labeled', () => {
    const view = render(<Sidebar />);
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    fireEvent.click(screen.getByRole('button', { name: 'Collapse sidebar' }));
    view.unmount();
    render(<Sidebar />);
    expect(screen.getByRole('button', { name: 'Expand sidebar' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Open menu' }));
    const mobile = within(screen.getByRole('dialog', { name: 'Navigation menu' }));
    expect(mobile.getByRole('link', { name: 'Overview' }).querySelector('[data-tour-label]')?.className).toBe('flex-1');
    expect(mobile.queryByRole('button', { name: 'Expand sidebar' })).toBeNull();
    expect(mobile.getByRole('button', { name: 'Settings' }).getAttribute('aria-expanded')).toBe('false');
    expect(mobile.getAllByRole('link', { name: 'Add Features' })).toHaveLength(1);
    fireEvent.click(mobile.getByRole('button', { name: 'Settings' }));
    expect(mobile.getByRole('link', { name: 'Help' })).toBeTruthy();
    fireEvent.click(mobile.getByRole('button', { name: 'Close menu' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Open menu' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open menu' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Open menu' }));
    expect(screen.getByRole('button', { name: 'Expand sidebar' })).toBeTruthy();
  });
});
