// @vitest-environment jsdom
/**
 * First-login dashboard tour (Owner 2026-12-14: "Short: 5–6 stops",
 * "Skippable, restart from Help").
 *
 * Rendered with the real Sidebar, FloatingHelp and DashboardProvider, so the
 * stops come from what a shop really sees: the Sidebar only links features
 * the shop has, and the tour skips stops whose link is missing.
 */
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CapabilityId } from '@/lib/capabilities/types';

const nav = vi.hoisted(() => ({ pathname: '/dashboard', replace: vi.fn(), push: vi.fn() }));
vi.mock('next/navigation', () => ({
  usePathname: () => nav.pathname,
  useRouter: () => ({ push: nav.push, replace: nav.replace, refresh: vi.fn(), prefetch: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('next/image', () => ({ default: (p: { alt?: string }) => <span>{p.alt}</span> }));
vi.mock('@/hooks/useChatUnreadCount', () => ({ useChatUnreadCount: () => 0 }));
vi.mock('@/hooks/useAlertUnreadCount', () => ({ useAlertUnreadCount: () => 0 }));
vi.mock('@/lib/rider-dispatch/visibility', () => ({ useRiderDispatchOn: () => false }));
vi.mock('@/lib/supabase/client', () => {
  const q: any = new Proxy(function () {}, {
    get(_t, prop) {
      if (prop === 'then') return (r: any) => Promise.resolve({ data: [], error: null, count: 0 }).then(r);
      return () => q;
    },
    apply() { return q; },
  });
  const channel: any = { on: () => channel, subscribe: () => channel };
  return { createClient: () => ({ from: () => q, rpc: () => q, channel: () => channel, removeChannel: () => undefined }) };
});

import { DashboardProvider, type Business } from '@/components/dashboard/DashboardProvider';
import { Sidebar } from '@/components/dashboard/Sidebar';
import { FloatingHelp } from '@/components/dashboard/FloatingHelp';
import { DashboardTour } from '@/components/dashboard/DashboardTour';
import HelpPage from '@/app/dashboard/help/page';
import { OWNER_EDITABLE_METADATA_KEYS } from '@/lib/business-metadata/merge';
import { TOUR_AUTO_START_FROM, TOUR_METADATA_KEY, shouldAutoStartTour, tourSeenStorageKey } from '@/lib/dashboard-tour';

const NEW_SHOP = '2026-12-20T10:00:00Z';
const OLD_SHOP = '2026-10-01T10:00:00Z';

function business(over: Partial<Business> = {}): Business {
  return {
    id: 'biz-1', owner_id: 'user-1', name: 'Ada Foods', slug: 'ada-foods', description: null, category: 'restaurant',
    flow_type: 'ordering', subscription_tier: 'free', address: '', city: 'Lagos', neighborhood: '', phone: '', email: null,
    status: 'active', operating_hours: null, deposit_per_guest: 0, rating_avg: 0, rating_count: 0, total_bookings: 0,
    logo_url: null, cover_photo_url: null, bot_code: 'ADA1', wa_method: 'shared', assigned_channel_id: null,
    whatsapp_channel_id: null, is_whitelabel: false, verification_level: null, timezone: 'Africa/Lagos',
    trial_ends_at: NEW_SHOP, feature_trial_ends_at: null, country_code: 'NG', payment_gateway: 'paystack',
    whatsapp_catalog_id: null, payout_mode: 'platform_managed', recurring_enabled: false, metadata: {},
    created_at: NEW_SHOP, capabilities: ['ordering', 'payment'] as CapabilityId[], capabilityOverrides: [],
    ...over,
  };
}

/** The dashboard home as the tour sees it: the Sidebar, the home page anchors and the Help button. */
function Dashboard({ biz, impersonating = false, checklist = true }: { biz: Business; impersonating?: boolean; checklist?: boolean }) {
  return (
    <DashboardProvider business={biz} userId="user-1" isImpersonating={impersonating}>
      <Sidebar />
      <main>
        <button data-tour="shop-link">Share WhatsApp Link</button>
        <div data-tour="checklist">{checklist && <section>Get started checklist</section>}</div>
        <div data-tour="test-bot">Your WhatsApp Bot</div>
        <FloatingHelp />
        <DashboardTour />
      </main>
    </DashboardProvider>
  );
}

const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response('{}', { status: 200 }));
beforeEach(() => {
  nav.pathname = '/dashboard';
  nav.replace.mockReset();
  window.history.replaceState(null, '', '/dashboard');
  localStorage.clear();
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const dialog = () => screen.queryByRole('dialog', { name: /./ });
const stepTitles = async () => {
  const titles: string[] = [];
  for (;;) {
    const d = await screen.findByRole('dialog');
    titles.push(d.querySelector('h2')!.textContent!);
    const next = screen.queryByRole('button', { name: 'Next' });
    if (!next) break;
    fireEvent.click(next);
  }
  return titles;
};
const tourSaves = () => fetchMock.mock.calls.filter(([url]) => url === '/api/business/metadata');

describe('first-login dashboard tour', () => {
  it('opens on a new shop\'s first visit to the dashboard home with the Owner\'s six stops, in order', async () => {
    render(<Dashboard biz={business()} />);
    expect(await screen.findByText('Step 1 of 6')).toBeTruthy();
    expect(await stepTitles()).toEqual(['Your setup checklist', 'Your menu', 'Get your shop link', 'Test your bot', 'Get paid', 'Help is here']);
    expect(screen.getByRole('button', { name: 'Done' })).toBeTruthy();
  });

  it('records that it was shown, on the server and in this browser', async () => {
    render(<Dashboard biz={business()} />);
    await screen.findByRole('dialog');
    await waitFor(() => expect(tourSaves()).toHaveLength(1));
    const body = JSON.parse(String((tourSaves()[0][1] as RequestInit).body));
    expect(body.business_id).toBe('biz-1');
    expect(Object.keys(body.set)).toEqual([TOUR_METADATA_KEY]);
    expect(typeof body.set[TOUR_METADATA_KEY].shown_at).toBe('string');
    expect(localStorage.getItem(tourSeenStorageKey('biz-1'))).toBeTruthy();
    // The save route only accepts listed keys; the tour's key is listed.
    expect(OWNER_EDITABLE_METADATA_KEYS).toContain(TOUR_METADATA_KEY);
  });

  it('has Skip, Next, Back and Done, and Skip closes it', async () => {
    render(<Dashboard biz={business()} />);
    await screen.findByText('Step 1 of 6');
    expect(screen.queryByRole('button', { name: 'Back' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByText('Step 2 of 6')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Skip tour' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByText('Step 1 of 6')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Skip tour' }));
    expect(dialog()).toBeNull();
  });

  it('does not open again after Skip, on the server record or the browser record alone', async () => {
    const first = render(<Dashboard biz={business()} />);
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByRole('button', { name: 'Skip tour' }));
    first.unmount();

    // Next login: the layout loads the saved metadata.
    localStorage.clear();
    render(<Dashboard biz={business({ metadata: { [TOUR_METADATA_KEY]: { shown_at: '2026-12-20T10:01:00Z' } } })} />);
    await act(() => new Promise(r => setTimeout(r, 50)));
    expect(dialog()).toBeNull();
    cleanup();

    // The server save failed but this browser remembers.
    localStorage.setItem(tourSeenStorageKey('biz-1'), '2026-12-20T10:01:00Z');
    render(<Dashboard biz={business()} />);
    await act(() => new Promise(r => setTimeout(r, 50)));
    expect(dialog()).toBeNull();
  });

  it('does not open again after Done', async () => {
    const first = render(<Dashboard biz={business()} />);
    await screen.findByRole('dialog');
    await stepTitles();
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(dialog()).toBeNull();
    first.unmount();
    render(<Dashboard biz={business({ metadata: { [TOUR_METADATA_KEY]: { shown_at: '2026-12-20T10:01:00Z' } } })} />);
    await act(() => new Promise(r => setTimeout(r, 50)));
    expect(dialog()).toBeNull();
  });

  it('Escape closes it, and each stop takes keyboard focus for screen readers', async () => {
    render(<Dashboard biz={business()} />);
    await screen.findByText('Step 1 of 6');
    const d = screen.getByRole('dialog');
    expect(d.getAttribute('aria-labelledby')).toBeTruthy();
    expect(document.activeElement?.textContent).toBe('Your setup checklist');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Your menu'));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(dialog()).toBeNull();
  });

  it('"Take the tour" on the Help page restarts it for a shop that has seen it', async () => {
    render(<DashboardProvider business={business()} userId="user-1"><HelpPage /></DashboardProvider>);
    const link = screen.getByRole('link', { name: 'Take the tour' });
    expect(link.getAttribute('href')).toBe('/dashboard?tour=1');
    cleanup();

    window.history.replaceState(null, '', '/dashboard?tour=1');
    const seen = business({ created_at: OLD_SHOP, metadata: { [TOUR_METADATA_KEY]: { shown_at: '2026-12-01T00:00:00Z' } } });
    localStorage.setItem(tourSeenStorageKey('biz-1'), 'x');
    render(<Dashboard biz={seen} />);
    expect(await screen.findByText('Step 1 of 6')).toBeTruthy();
    expect(nav.replace).toHaveBeenCalledWith('/dashboard');
    expect(tourSaves()).toHaveLength(0); // a restart does not rewrite the record
  });

  it('skips stops for features the shop does not have', async () => {
    // A booking-only shop: no ordering or payments, so no Payouts link and a services menu.
    render(<Dashboard biz={business({ category: 'salon', flow_type: 'scheduling', capabilities: ['scheduling'] as CapabilityId[] })} />);
    const titles = await stepTitles();
    expect(titles).not.toContain('Get paid');
    expect(titles).toEqual(['Your setup checklist', 'Your menu', 'Get your shop link', 'Test your bot', 'Help is here']);
    cleanup();

    // A finished or dismissed checklist is skipped too.
    localStorage.clear();
    render(<Dashboard biz={business()} checklist={false} />);
    await act(() => new Promise(r => setTimeout(r, 1700)));
    expect(screen.getByText('Step 1 of 5')).toBeTruthy();
    expect(screen.getByRole('dialog').querySelector('h2')!.textContent).toBe('Your menu');
  });

  it('names the menu items the shop actually has', async () => {
    render(<Dashboard biz={business()} />);
    await screen.findByText('Step 1 of 6');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    const body = screen.getByRole('dialog').textContent!;
    // The Sidebar's own words for this shop's category (customers show as "Users" for a restaurant).
    const labels = Array.from(document.querySelectorAll('[data-tour="menu-item"]')).map(a => a.textContent!.trim());
    expect(labels).toEqual(['Users', 'Products', 'Orders']);
    expect(body).toContain('Users, Products and Orders are where');
  });

  it('never opens during admin impersonation, even from the Help link', async () => {
    window.history.replaceState(null, '', '/dashboard?tour=1');
    render(<Dashboard biz={business()} impersonating />);
    await act(() => new Promise(r => setTimeout(r, 50)));
    expect(dialog()).toBeNull();
    expect(tourSaves()).toHaveLength(0);
  });

  it('opens only on the dashboard home', async () => {
    nav.pathname = '/dashboard/orders';
    render(<Dashboard biz={business()} />);
    await act(() => new Promise(r => setTimeout(r, 50)));
    expect(dialog()).toBeNull();
  });
});

describe('who gets the tour by itself', () => {
  const base = { isImpersonating: false, pathname: '/dashboard', seenInThisBrowser: false };
  it('every shop, existing ones included, gets it once (Owner 2026-12-14, "Every shop, once")', () => {
    expect(TOUR_AUTO_START_FROM).toBeNull();
    expect(shouldAutoStartTour({ ...base, business: { created_at: NEW_SHOP, metadata: {} } })).toBe(true);
    expect(shouldAutoStartTour({ ...base, business: { created_at: OLD_SHOP, metadata: {} } })).toBe(true);
    expect(shouldAutoStartTour({ ...base, business: { created_at: null, metadata: {} } })).toBe(true);
    expect(shouldAutoStartTour({ ...base, business: { created_at: OLD_SHOP, metadata: { [TOUR_METADATA_KEY]: { shown_at: 'x' } } } })).toBe(false);
  });
  it('a sign-up cut-off, if ever set, limits the automatic tour to newer shops', () => {
    const autoStartFrom = '2026-12-14T00:00:00Z';
    expect(shouldAutoStartTour({ ...base, autoStartFrom, business: { created_at: NEW_SHOP, metadata: {} } })).toBe(true);
    expect(shouldAutoStartTour({ ...base, autoStartFrom, business: { created_at: OLD_SHOP, metadata: {} } })).toBe(false);
  });
});
