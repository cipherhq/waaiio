// @vitest-environment jsdom
/**
 * #1201 web shop step 1: the empty Orders page's "Share your store link" copies the web shop
 * (/s/<slug>) only when the shop page would show (isShopEligible: active, bot code, messaging not
 * suspended, ordering on, switch not off), and the booking page (/b/<slug>) otherwise. Rendered page.
 */
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  capabilities: ['ordering'] as string[], botCode: 'TEST' as string | null, metadata: {} as Record<string, unknown>,
  status: 'active', messagingSuspended: false as boolean | null,
}));
function resetState() {
  state.capabilities = ['ordering']; state.botCode = 'TEST'; state.metadata = {};
  state.status = 'active'; state.messagingSuspended = false;
}
const business = () => ({ id: 'biz-1', name: 'Test Biz', slug: 'test-biz', category: 'retail', subscription_tier: 'growth',
  capabilities: state.capabilities, logo_url: null, bot_code: state.botCode, metadata: state.metadata, timezone: 'Africa/Lagos', country_code: 'NG',
  status: state.status, messaging_suspended: state.messagingSuspended });

vi.mock('@/components/dashboard/DashboardProvider', () => ({
  useDashboard: () => ({ business: business(), allBusinesses: [business()] }),
  useCapabilities: () => ({ capabilities: state.capabilities, hasCapability: (c: string) => state.capabilities.includes(c) }),
  useBusiness: () => business(),
}));
vi.mock('next/link', () => ({ default: ({ children, href, ...props }: React.PropsWithChildren<{ href: string }>) => <a href={href} {...props}>{children}</a> }));
vi.mock('next/navigation', () => ({ usePathname: () => '/dashboard/orders', useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }), useSearchParams: () => new URLSearchParams() }));
vi.mock('@/hooks/useCategoryConfig', () => ({ useCategoryConfig: () => ({ labels: { personLabel: 'Customer', personLabelPlural: 'Customers' } }) }));
vi.mock('@/components/dashboard/delivery/OrderDeliveryPanel', () => ({ OrderDeliveryPanel: () => null }));
vi.mock('@/lib/supabase/client', () => {
  const chain = () => {
    const result = { data: [], error: null };
    const c: Record<string, unknown> = {};
    for (const k of ['select', 'eq', 'in', 'order', 'limit', 'neq', 'is', 'gte', 'lte', 'update', 'maybeSingle', 'single']) c[k] = () => c;
    c.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(result).then(res, rej);
    return c;
  };
  return { createClient: () => ({ from: chain, auth: { getUser: async () => ({ data: { user: null } }) } }) };
});

import OrdersPage from '@/app/dashboard/orders/page';

const writeText = vi.fn(async () => undefined);
beforeEach(() => {
  resetState();
  writeText.mockClear();
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }) as Response));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); resetState(); });

describe('Orders empty state: Share your store link', () => {
  it('copies the web shop /s/<slug> when ordering is on', async () => {
    render(<OrdersPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Share your store link' }));
    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/s/test-biz`);
  });

  it('copies the booking page /b/<slug> when ordering is on but there is no bot code (no shop page)', async () => {
    state.botCode = null;
    render(<OrdersPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Share your store link' }));
    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/b/test-biz`);
  });

  it('copies the booking page /b/<slug> when the shop turned its web shop page off', async () => {
    state.metadata = { web_shop_enabled: false };
    render(<OrdersPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Share your store link' }));
    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/b/test-biz`);
  });

  it('copies the booking page /b/<slug> when ordering is off', async () => {
    state.capabilities = ['scheduling'];
    render(<OrdersPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Share your store link' }));
    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/b/test-biz`);
  });

  it('copies the booking page /b/<slug> when messaging is suspended (the shop page would not show)', async () => {
    state.messagingSuspended = true;
    render(<OrdersPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Share your store link' }));
    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/b/test-biz`);
  });

  it('copies the booking page /b/<slug> when the business is not active', async () => {
    state.status = 'pending';
    render(<OrdersPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Share your store link' }));
    expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/b/test-biz`);
  });
});
