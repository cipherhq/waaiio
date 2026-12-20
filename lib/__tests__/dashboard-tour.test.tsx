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
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
import { OnboardingChecklist } from '@/components/dashboard/OnboardingChecklist';
import HelpPage from '@/app/dashboard/help/page';
import { OWNER_EDITABLE_METADATA_KEYS } from '@/lib/business-metadata/merge';
import {
  TOUR_AUTO_START_FROM, TOUR_METADATA_KEY, buildTourStops, placeTourCard, recordTourShown, shouldAutoStartTour, tourSeenStorageKey, visibleTourTarget,
} from '@/lib/dashboard-tour';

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

/**
 * The dashboard home as the tour sees it: the Sidebar, the home page anchors and
 * the Help button. Like the real page, the checklist wrapper carries
 * data-tour-ready once the page and the checklist have finished loading.
 */
function Dashboard({ biz, impersonating = false, checklist = true, ready = true, startWaitMs }: {
  biz: Business; impersonating?: boolean; checklist?: boolean; ready?: boolean; startWaitMs?: number;
}) {
  return (
    <DashboardProvider business={biz} userId="user-1" isImpersonating={impersonating}>
      <Sidebar />
      <main>
        <button data-tour="shop-link">Share WhatsApp Link</button>
        <div data-tour="checklist" data-tour-ready={ready ? 'true' : undefined}>{checklist && <section>Get started checklist</section>}</div>
        <div data-tour="test-bot">Your WhatsApp Bot</div>
        <FloatingHelp />
        <DashboardTour startWaitMs={startWaitMs} />
      </main>
    </DashboardProvider>
  );
}

/**
 * A home page that loads like the real one: a spinner first (no anchors at all),
 * then the page, with a checklist that renders nothing until its own checks
 * finish (longer than the old 1.5s wait), then calls onSettled.
 */
function SlowChecklist({ onSettled, after }: { onSettled: () => void; after: number }) {
  const [loading, setLoading] = React.useState(true);
  React.useEffect(() => { const t = setTimeout(() => setLoading(false), after); return () => clearTimeout(t); }, [after]);
  React.useEffect(() => { if (!loading) onSettled(); }, [loading, onSettled]);
  return loading ? null : <section>Get started checklist</section>;
}
function SlowHome({ pageAfter = 200, checklistAfter = 1800 }: { pageAfter?: number; checklistAfter?: number }) {
  const [loading, setLoading] = React.useState(true);
  const [settled, setSettled] = React.useState(false);
  const onSettled = React.useCallback(() => setSettled(true), []);
  React.useEffect(() => { const t = setTimeout(() => setLoading(false), pageAfter); return () => clearTimeout(t); }, [pageAfter]);
  if (loading) return <div role="status">Loading…</div>;
  return (
    <>
      <button data-tour="shop-link">Share WhatsApp Link</button>
      <div data-tour="checklist" data-tour-ready={settled ? 'true' : undefined}>
        <SlowChecklist onSettled={onSettled} after={checklistAfter} />
      </div>
      <div data-tour="test-bot">Your WhatsApp Bot</div>
    </>
  );
}
function SlowDashboard({ biz, checklistAfter, startWaitMs }: { biz: Business; checklistAfter?: number; startWaitMs?: number }) {
  return (
    <DashboardProvider business={biz} userId="user-1">
      <Sidebar />
      <main>
        <SlowHome checklistAfter={checklistAfter} />
        <FloatingHelp />
        <DashboardTour startWaitMs={startWaitMs} />
      </main>
    </DashboardProvider>
  );
}

function setViewport(width: number, height: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: width });
  Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: height });
}
/** jsdom lays nothing out; give chosen elements a real-looking box (one spy, many boxes). */
const boxes = new Map<string, { top: number; left: number; width: number; height: number }>();
const realRect = Element.prototype.getBoundingClientRect;
function placeAt(selector: string, box: { top: number; left: number; width: number; height: number }) {
  boxes.set(selector, box);
  if (vi.isMockFunction(Element.prototype.getBoundingClientRect)) return;
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    for (const [sel, b] of boxes) {
      if (this.matches(sel)) return { ...b, x: b.left, y: b.top, right: b.left + b.width, bottom: b.top + b.height, toJSON: () => ({}) } as DOMRect;
    }
    return realRect.call(this);
  });
}

const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response('{}', { status: 200 }));
beforeEach(() => {
  setViewport(1280, 800);
  nav.pathname = '/dashboard';
  nav.replace.mockReset();
  window.history.replaceState(null, '', '/dashboard');
  localStorage.clear();
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); boxes.clear(); });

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

  it('Escape inside the tour closes it, and each stop takes keyboard focus for screen readers', async () => {
    render(<Dashboard biz={business()} />);
    await screen.findByText('Step 1 of 6');
    const d = screen.getByRole('dialog');
    expect(d.getAttribute('aria-labelledby')).toBeTruthy();
    expect(document.activeElement?.textContent).toBe('Your setup checklist');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Your menu'));
    // Escape elsewhere on the page is not the tour's to handle.
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(dialog()).not.toBeNull();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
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
    expect(await screen.findByText('Step 1 of 5')).toBeTruthy();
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

  it('keeps the menu and payout tour stops when their desktop sections are collapsed', async () => {
    const preferences = JSON.stringify({ compact: false, collapsedSections: ['manage', 'money'] });
    localStorage.setItem('waaiio-dashboard-sidebar', preferences);
    placeAt('button[aria-controls="sidebar-desktop-manage"]', { top: 180, left: 12, width: 230, height: 30 });
    placeAt('button[aria-controls="sidebar-desktop-money"]', { top: 250, left: 12, width: 230, height: 30 });
    placeAt('a[href="/dashboard/products"]', { top: 215, left: 12, width: 230, height: 40 });
    render(<Dashboard biz={business()} />);
    await screen.findByText('Step 1 of 6');
    const manage = screen.getByRole('button', { name: 'Your Business' });
    const money = screen.getByRole('button', { name: 'Money' });
    expect(manage.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('link', { name: 'Products' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Payouts' })).toBeNull();
    expect(localStorage.getItem('waaiio-dashboard-sidebar')).toBe(preferences);

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByRole('dialog').textContent).toContain('Users, Products and Orders are where');
    expect(screen.getByRole('dialog').textContent).toContain('Expand collapsed sections');
    expect(screen.getByTestId('tour-highlight').style.top).toBe('174px');
    const menuStop = buildTourStops(document).find(s => s.id === 'menu')!;
    expect(visibleTourTarget(menuStop.target)).toBe(manage);

    // Toggling a section while the tour is open moves the highlight to the real link.
    fireEvent.click(manage);
    await waitFor(() => expect(screen.getByTestId('tour-highlight').style.top).toBe('209px'));
    fireEvent.click(manage);
    await waitFor(() => expect(screen.getByTestId('tour-highlight').style.top).toBe('174px'));

    for (let i = 0; i < 3; i++) fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByRole('heading', { name: 'Get paid' })).toBeTruthy();
    expect(screen.getByRole('dialog').textContent).toContain('Find Payouts in Money');
    expect(screen.getByTestId('tour-highlight').style.top).toBe('244px');
    expect(visibleTourTarget(buildTourStops(document).find(s => s.id === 'get-paid')!.target)).toBe(money);
    const saved = localStorage.getItem('waaiio-dashboard-sidebar');
    expect(JSON.parse(saved!).collapsedSections.sort()).toEqual(['manage', 'money']);
    fireEvent.click(screen.getByRole('button', { name: 'Skip tour' }));
    expect(localStorage.getItem('waaiio-dashboard-sidebar')).toBe(saved);
    expect(money.getAttribute('aria-expanded')).toBe('false');
  });

  it('restarts the full tour in compact rail mode without changing the saved section visibility', async () => {
    const preferences = JSON.stringify({ compact: true, collapsedSections: ['manage', 'money'] });
    localStorage.setItem('waaiio-dashboard-sidebar', preferences);
    localStorage.setItem(tourSeenStorageKey('biz-1'), 'seen');
    window.history.replaceState(null, '', '/dashboard?tour=1');
    render(<Dashboard biz={business()} />);
    await screen.findByText('Step 1 of 6');
    expect(screen.getByRole('button', { name: 'Expand sidebar' })).toBeTruthy();
    const stops = buildTourStops(document);
    const menuStop = stops.find(s => s.id === 'menu')!;
    const payoutStop = stops.find(s => s.id === 'get-paid')!;
    expect(visibleTourTarget(menuStop.target)).toBe(menuStop.target);
    expect(visibleTourTarget(payoutStop.target)).toBe(screen.getByRole('link', { name: 'Payouts' }));
    expect(await stepTitles()).toEqual(['Your setup checklist', 'Your menu', 'Get your shop link', 'Test your bot', 'Get paid', 'Help is here']);
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(localStorage.getItem('waaiio-dashboard-sidebar')).toBe(preferences);
  });

  it.each([false, true])('uses the mobile menu proxy with collapsed groups (saved rail: %s)', async compact => {
    setViewport(375, 812);
    const preferences = JSON.stringify({ compact, collapsedSections: ['manage', 'money'] });
    localStorage.setItem('waaiio-dashboard-sidebar', preferences);
    render(<Dashboard biz={business()} />);
    await screen.findByText('Step 1 of 6');
    const stops = buildTourStops(document, { phone: true });
    const menu = screen.getByRole('button', { name: 'Open menu' });
    expect(stops.find(s => s.id === 'menu')!.target).toBe(menu);
    expect(stops.find(s => s.id === 'get-paid')!.target).toBe(menu);
    expect(stops.find(s => s.id === 'get-paid')!.body).toContain('Expand Money if needed');
    fireEvent.click(screen.getByRole('button', { name: 'Skip tour' }));
    expect(localStorage.getItem('waaiio-dashboard-sidebar')).toBe(preferences);
    fireEvent.click(menu);
    const drawer = within(screen.getByRole('dialog', { name: 'Navigation menu' }));
    expect(drawer.queryByRole('link', { name: 'Payouts' })).toBeNull();
    fireEvent.click(drawer.getByRole('button', { name: 'Money' }));
    expect(drawer.getByRole('link', { name: 'Payouts' })).toBeTruthy();
  });

  it('never opens during admin impersonation, even from the Help link', async () => {
    window.history.replaceState(null, '', '/dashboard?tour=1');
    render(<Dashboard biz={business()} impersonating />);
    await act(() => new Promise(r => setTimeout(r, 50)));
    expect(dialog()).toBeNull();
    expect(tourSaves()).toHaveLength(0);
  });

  it('waits for a slow home page to settle: all six stops, the checklist included, and exactly one save', async () => {
    render(<SlowDashboard biz={business()} checklistAfter={1800} />);
    // While the spinner, and then the empty checklist, are showing: no tour, nothing saved.
    await act(() => new Promise(r => setTimeout(r, 1000)));
    expect(dialog()).toBeNull();
    expect(tourSaves()).toHaveLength(0);
    expect(await screen.findByText('Step 1 of 6', undefined, { timeout: 4000 })).toBeTruthy();
    expect(await stepTitles()).toEqual(['Your setup checklist', 'Your menu', 'Get your shop link', 'Test your bot', 'Get paid', 'Help is here']);
    await waitFor(() => expect(tourSaves()).toHaveLength(1));
    await act(() => new Promise(r => setTimeout(r, 300)));
    expect(tourSaves()).toHaveLength(1);
  });

  it('a page that never settles opens no tour and records nothing, so it tries again next visit', async () => {
    render(<Dashboard biz={business()} ready={false} startWaitMs={600} />);
    await act(() => new Promise(r => setTimeout(r, 1000)));
    expect(dialog()).toBeNull();
    expect(tourSaves()).toHaveLength(0);
    expect(localStorage.getItem(tourSeenStorageKey('biz-1'))).toBeNull();
    cleanup();
    // Next visit, the page loads: the tour opens.
    render(<Dashboard biz={business()} />);
    expect(await screen.findByText('Step 1 of 6')).toBeTruthy();
  });

  it('"Take the tour" waits for the page to settle too', async () => {
    window.history.replaceState(null, '', '/dashboard?tour=1');
    const seen = business({ metadata: { [TOUR_METADATA_KEY]: { shown_at: '2026-12-01T00:00:00Z' } } });
    render(<SlowDashboard biz={seen} checklistAfter={1800} />);
    await act(() => new Promise(r => setTimeout(r, 1000)));
    expect(dialog()).toBeNull();
    expect(await screen.findByText('Step 1 of 6', undefined, { timeout: 4000 })).toBeTruthy();
    expect(nav.replace).toHaveBeenCalledWith('/dashboard');
    expect(tourSaves()).toHaveLength(0);
  });

  it('the real setup checklist tells the page when it has finished loading', async () => {
    const onSettled = vi.fn();
    render(<DashboardProvider business={business()} userId="user-1"><OnboardingChecklist onSettled={onSettled} /></DashboardProvider>);
    await waitFor(() => expect(onSettled).toHaveBeenCalledTimes(1));
    cleanup();
    // Dismissed earlier: it renders nothing but still reports that it has settled.
    localStorage.setItem('waaiio-checklist-dismissed-biz-1', 'true');
    const onDismissed = vi.fn();
    render(<DashboardProvider business={business()} userId="user-1"><OnboardingChecklist onSettled={onDismissed} /></DashboardProvider>);
    await waitFor(() => expect(onDismissed).toHaveBeenCalledTimes(1));
  });

  it('on a phone, Menu and Get paid point at the ☰ button, and the card moves to the top for the Help button', async () => {
    setViewport(375, 812);
    placeAt('[data-tour="help"]', { top: 740, left: 315, width: 48, height: 48 });
    render(<Dashboard biz={business()} />);
    await screen.findByText('Step 1 of 6');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByRole('dialog').textContent).toContain('Tap ☰ to open the menu. Everything for your shop is there.');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByRole('dialog').textContent).toContain('Open the menu ☰, then Payouts, to set up your payout details.');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByRole('heading', { name: 'Help is here' })).toBeTruthy();
    expect(screen.getByRole('dialog').getAttribute('data-placement')).toBe('top');
    // The stops really target the visible ☰ button on a phone.
    const stops = buildTourStops(document, { phone: true });
    const menuButton = document.querySelector('[data-tour="menu-button"]');
    expect(menuButton?.getAttribute('aria-label')).toBe('Open menu');
    expect(stops.find(s => s.id === 'menu')!.target).toBe(menuButton);
    expect(stops.find(s => s.id === 'get-paid')!.target).toBe(menuButton);
  });

  it('on a computer the card sits above the Help button instead of covering it', async () => {
    placeAt('[data-tour="help"]', { top: 730, left: 1210, width: 40, height: 40 });
    render(<Dashboard biz={business()} />);
    await screen.findByText('Step 1 of 6');
    for (let i = 0; i < 5; i++) fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    const d = screen.getByRole('dialog');
    expect(d.querySelector('h2')!.textContent).toBe('Help is here');
    expect(d.getAttribute('data-placement')).toBe('above');
    // jsdom has no layout: the card is measured as 0 tall, so the 220px estimate is used.
    expect(Number.parseFloat(d.style.top) + 220).toBeLessThanOrEqual(730);
  });

  it('on a computer a target taller than the screen keeps the whole card, Next and Skip included, on screen', async () => {
    // A new shop's setup checklist can be 900px tall in an 800px window, scrolled to the centre.
    placeAt('[data-tour="checklist"]', { top: -50, left: 300, width: 700, height: 900 });
    placeAt('[role="dialog"]', { top: 0, left: 0, width: 340, height: 210 });
    render(<Dashboard biz={business()} />);
    await screen.findByText('Step 1 of 6');
    const d = screen.getByRole('dialog');
    await waitFor(() => expect(d.getAttribute('data-placement')).toBe('pinned'));
    const top = Number.parseFloat(d.style.top);
    const left = Number.parseFloat(d.style.left);
    expect(top).toBeGreaterThanOrEqual(0);
    expect(top + 210).toBeLessThanOrEqual(800);
    // Pinned to the bottom, but clear of the Help button in the bottom-right corner.
    expect(left + 340).toBeLessThanOrEqual(1280 - 56);
  });

  it('switching shop while the tour is open closes it', async () => {
    const view = render(<Dashboard biz={business()} />);
    await screen.findByText('Step 1 of 6');
    view.rerender(<Dashboard biz={business({ id: 'biz-2', metadata: { [TOUR_METADATA_KEY]: { shown_at: 'x' } } })} />);
    await waitFor(() => expect(dialog()).toBeNull());
  });

  it('opens only on the dashboard home', async () => {
    nav.pathname = '/dashboard/orders';
    render(<Dashboard biz={business()} />);
    await act(() => new Promise(r => setTimeout(r, 50)));
    expect(dialog()).toBeNull();
  });
});

describe('tour details', () => {
  it('the desktop card always fits on screen: below, above, or pinned for a very tall target', () => {
    const screenBox = { viewportWidth: 1280, viewportHeight: 800, cardHeight: 210, gap: 18 };
    const inside = (p: { top: number }) => p.top >= 12 && p.top + 210 <= 800 - 12;
    const below = placeTourCard({ ...screenBox, rect: { top: 80, left: 300, width: 300, height: 40 } });
    expect(below.placement).toBe('below');
    expect(inside(below)).toBe(true);
    const above = placeTourCard({ ...screenBox, rect: { top: 700, left: 1230, width: 40, height: 40 } });
    expect(above.placement).toBe('above');
    expect(above.top + 210).toBeLessThanOrEqual(700);
    expect(inside(above)).toBe(true);
    // Centred in the window (as scrollIntoView leaves it) or near the top: no room either side.
    for (const top of [-50, 0, 100]) {
      const tall = placeTourCard({ ...screenBox, rect: { top, left: 1200, width: 700, height: 900 } });
      expect(tall.placement).toBe('pinned');
      expect(inside(tall)).toBe(true);
      expect(tall.left + 340).toBeLessThanOrEqual(1280 - 56);
    }
  });

  it('menu names leave out unread-count badges', () => {
    document.body.innerHTML = `
      <a data-tour="menu-item"><span data-tour-label>Orders</span><span>12</span></a>
      <a data-tour="menu-item">Users 3</a>`;
    const menu = buildTourStops(document).find(s => s.id === 'menu')!;
    expect(menu.body).toContain('Orders and Users are where');
    expect(menu.body).not.toMatch(/\d/);
    document.body.innerHTML = '';
  });

  it('a save the server refuses counts as not saved, while this browser still remembers', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 500 }));
    expect(await recordTourShown('biz-9')).toBe(false);
    expect(localStorage.getItem(tourSeenStorageKey('biz-9'))).toBeTruthy();
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
    expect(await recordTourShown('biz-9')).toBe(true);
    fetchMock.mockRejectedValueOnce(new Error('offline'));
    expect(await recordTourShown('biz-9')).toBe(false);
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
