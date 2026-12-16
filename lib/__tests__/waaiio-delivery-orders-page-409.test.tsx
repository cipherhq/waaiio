// @vitest-environment jsdom
/**
 * Waaiio Delivery (M617, PR #1366 round 4): the orders page shows the server's refusal when a status change is
 * refused (409) and keeps the current status. The two refusals have their own words: marking a Waaiio-delivered
 * order shipped/delivered (W-D24), and moving a paid Waaiio Delivery order back to pending. Rendered page; the
 * update-status route is stood in by fetch (its database refusal runs on real PostgreSQL in
 * waaiio-delivery-617.pg.test.ts).
 */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WDJ_COPY, waaiioDeliveryRefusalMessage } from '@/lib/waaiio-delivery/jobs/copy';

const BUSINESS = { id: 'biz-1', name: 'Test Biz', slug: 'test-biz', category: 'restaurant', subscription_tier: 'growth',
  capabilities: ['ordering'], logo_url: null, bot_code: 'TEST', metadata: {}, timezone: 'Africa/Lagos', country_code: 'NG' };
const ORDER = { id: 'order-1', reference_code: 'ORD-1', status: 'confirmed', total_amount: 5000, shipping_cost: 0,
  delivery_address: null, delivery_phone: '2348011112222', notes: null, channel: 'whatsapp', created_at: '2026-12-14T10:00:00Z',
  shipping_carrier: null, tracking_number: null, shipped_at: null, user: null };

vi.mock('@/components/dashboard/DashboardProvider', () => ({
  useDashboard: () => ({ business: BUSINESS, allBusinesses: [BUSINESS] }),
  useCapabilities: () => ({ capabilities: BUSINESS.capabilities, hasCapability: (c: string) => BUSINESS.capabilities.includes(c) }),
  useBusiness: () => BUSINESS,
}));
vi.mock('next/link', () => ({ default: ({ children, href, ...props }: React.PropsWithChildren<{ href: string }>) => <a href={href} {...props}>{children}</a> }));
vi.mock('next/navigation', () => ({ usePathname: () => '/dashboard/orders', useRouter: () => ({ push: vi.fn(), refresh: vi.fn(), replace: vi.fn() }), useSearchParams: () => new URLSearchParams() }));
vi.mock('@/hooks/useCategoryConfig', () => ({ useCategoryConfig: () => ({ labels: { personLabel: 'Customer', personLabelPlural: 'Customers' } }) }));
vi.mock('@/components/dashboard/delivery/OrderDeliveryPanel', () => ({ OrderDeliveryPanel: () => null }));
vi.mock('@/lib/supabase/client', () => {
  const rows = (table: string) => (table === 'orders' ? [ORDER] : []);
  const chain = (table: string) => {
    const result = { data: rows(table), error: null };
    const c: Record<string, unknown> = {};
    for (const k of ['select', 'eq', 'in', 'order', 'limit', 'neq', 'is', 'gte', 'lte', 'update', 'maybeSingle', 'single']) c[k] = () => c;
    c.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(result).then(res, rej);
    return c;
  };
  return { createClient: () => ({ from: chain, auth: { getUser: async () => ({ data: { user: null } }) } }) };
});

import OrdersPage from '@/app/dashboard/orders/page';

let refusal: string;
const posts: string[] = [];
beforeEach(() => {
  posts.length = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/orders/update-status') {
      posts.push(String(init?.body));
      return { ok: false, status: 409, json: async () => ({ error: refusal, code: 'waaiio_delivery' }) } as Response;
    }
    return { ok: true, status: 200, json: async () => ({}) } as Response;
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function openOrderAndPick(status: string) {
  render(<OrdersPage />);
  fireEvent.click(await screen.findByText('ORD-1'));
  const box = (await screen.findByText('Update Status')).parentElement as HTMLElement;
  fireEvent.click(within(box).getByRole('button', { name: status }));
  return box;
}

describe('orders page: a refused status change (409) shows why and keeps the status', () => {
  it('marking a Waaiio-delivered order shipped shows W-D24', async () => {
    refusal = WDJ_COPY.deliveredByWaaiio;
    const box = await openOrderAndPick('Shipped');
    expect((await within(box).findByRole('alert')).textContent).toBe('This order is being delivered by Waaiio.');
    expect(posts).toHaveLength(1);
    // Kept: the current status stays selected (its button is the disabled one).
    expect((within(box).getByRole('button', { name: 'Confirmed' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('moving it back to pending has its own words', async () => {
    refusal = WDJ_COPY.noBackToPending;
    const box = await openOrderAndPick('Pending');
    expect((await within(box).findByRole('alert')).textContent).toBe('A paid Waaiio Delivery order can’t go back to pending.');
    await waitFor(() => expect((within(box).getByRole('button', { name: 'Confirmed' }) as HTMLButtonElement).disabled).toBe(true));
  });

  it('the route maps each database refusal to its words', () => {
    expect(waaiioDeliveryRefusalMessage({ message: "A paid Waaiio Delivery order can't go back to pending." })).toBe(WDJ_COPY.noBackToPending);
    expect(waaiioDeliveryRefusalMessage({ message: 'This order is being delivered by Waaiio.' })).toBe(WDJ_COPY.deliveredByWaaiio);
    expect(waaiioDeliveryRefusalMessage({ message: 'something else' })).toBeNull();
  });
});
