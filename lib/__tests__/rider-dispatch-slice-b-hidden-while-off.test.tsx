// @vitest-environment jsdom
/**
 * Rider dispatch step 1, slice B — coordinator decision 2026-12-08 ("A"): while the platform switch
 * `rider_dispatch_enabled` is off, nothing about delivery riders shows. Rendered with the status route stood in by
 * fetch: the sidebar item, the `delivery` capability in capability lists (pricing, account, capabilities count),
 * the riders page (sends the user back), and the order panel, Team switch and /handover (all render nothing or
 * leave). The same pieces appear once the switch is on. The status route itself runs on real PostgreSQL in
 * rider-dispatch-slice-b-routes.pg.test.ts.
 */
import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ on: false, replace: vi.fn() }));
const BUSINESS = { id: 'biz-1', name: 'Test Biz', slug: 'test-biz', category: 'restaurant', subscription_tier: 'growth',
  capabilities: ['ordering', 'delivery'], logo_url: null, bot_code: 'TEST', metadata: {}, timezone: 'Africa/Lagos' };
vi.mock('@/components/dashboard/DashboardProvider', () => ({
  useDashboard: () => ({ business: BUSINESS, allBusinesses: [BUSINESS], switchingBusiness: false, switchBusiness: vi.fn() }),
  useCapabilities: () => ({ capabilities: BUSINESS.capabilities, hasCapability: (c: string) => BUSINESS.capabilities.includes(c) }),
  useIsReseller: () => false,
  useBusiness: () => BUSINESS,
}));
vi.mock('next/link', () => ({ default: ({ children, href, ...props }: React.PropsWithChildren<{ href: string }>) => <a href={href} {...props}>{children}</a> }));
vi.mock('next/image', () => ({ default: (props: Record<string, unknown>) => <img {...props} /> }));
vi.mock('next/navigation', () => ({ usePathname: () => '/dashboard', useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: state.replace }) }));
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ auth: { signOut: vi.fn().mockResolvedValue({}) } }) }));
vi.mock('@/hooks/useChatUnreadCount', () => ({ useChatUnreadCount: () => 0 }));
vi.mock('@/hooks/useAlertUnreadCount', () => ({ useAlertUnreadCount: () => 0 }));
vi.mock('@/hooks/useCategoryConfig', () => ({ useCategoryConfig: () => ({ labels: null }) }));
vi.mock('@/lib/tooltips', () => ({ PAGE_TOOLTIPS: {} }));
vi.mock('@/components/dashboard/ThemeToggle', () => ({ ThemeToggle: () => <div /> }));

import { Sidebar } from '@/components/dashboard/Sidebar';
import RidersPage from '@/app/dashboard/riders/page';
import HandoverPage from '@/app/handover/page';
import { OrderDeliveryPanel } from '@/components/dashboard/delivery/OrderDeliveryPanel';
import { CAPABILITIES } from '@/lib/capabilities/types';
import { resetRiderDispatchStatus, useRiderDispatchOn, visibleCapabilities } from '@/lib/rider-dispatch/visibility';

let calls: string[];
beforeEach(() => {
  calls = [];
  state.replace.mockReset();
  resetRiderDispatchStatus();
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    calls.push(url);
    const path = url.split('?')[0];
    const body = path === '/api/rider-dispatch/status' ? { enabled: state.on }
      : path === '/api/riders' ? (state.on ? { enabled: true, planOk: true, settings: { dispatch_enabled: false, prep_minutes: null, lead_minutes: 10 }, riders: [] } : { enabled: false })
      : path === '/api/handover' ? (state.on ? { enabled: true, shops: [] } : { enabled: false, shops: [] })
      : path.startsWith('/api/delivery/orders/') ? (state.on ? { enabled: true, orderStatus: 'ready', job: null, events: [], riders: [{ id: 's1', name: 'Ade' }] } : { enabled: false })
      : {};
    return { ok: true, status: 200, json: async () => body } as Response;
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function Count() {
  const on = useRiderDispatchOn();
  return <p data-testid="count">{visibleCapabilities(CAPABILITIES, on).map(c => c.id).join(',')}</p>;
}

describe('switch off: nothing shows', () => {
  beforeEach(() => { state.on = false; });

  it('no sidebar item, no delivery in capability lists', async () => {
    render(<><Sidebar /><Count /></>);
    await waitFor(() => expect(calls).toContain('/api/rider-dispatch/status'));
    await new Promise(r => setTimeout(r, 0));
    expect(screen.queryByRole('link', { name: 'Delivery riders' })).toBeNull();
    expect(screen.getByTestId('count').textContent!.split(',')).not.toContain('delivery');
    expect(screen.getByTestId('count').textContent!.split(',')).toHaveLength(CAPABILITIES.length - 1);
  });

  it('riders page leaves, /handover leaves, the order panel renders nothing', async () => {
    const { unmount } = render(<RidersPage />);
    await waitFor(() => expect(state.replace).toHaveBeenCalledWith('/dashboard'));
    expect(screen.queryByText('Delivery riders')).toBeNull();
    unmount();
    state.replace.mockReset();
    const h = render(<HandoverPage />);
    await waitFor(() => expect(state.replace).toHaveBeenCalledWith('/dashboard'));
    h.unmount();
    const { container } = render(<OrderDeliveryPanel businessId="biz-1" orderId="o1" />);
    await waitFor(() => expect(calls.some(c => c.startsWith('/api/delivery/orders/o1'))).toBe(true));
    expect(container.innerHTML).toBe('');
  });
});

describe('switch on: the same pieces appear', () => {
  beforeEach(() => { state.on = true; });

  it('sidebar item for a shop with `delivery`, capability listed, riders page stays', async () => {
    render(<><Sidebar /><Count /></>);
    expect(await screen.findByRole('link', { name: 'Delivery riders' })).toBeTruthy();
    expect(screen.getByTestId('count').textContent!.split(',')).toContain('delivery');
    cleanup();
    render(<RidersPage />);
    expect(await screen.findByRole('button', { name: 'Add rider' })).toBeTruthy();
    expect(state.replace).not.toHaveBeenCalled();
  });
});
