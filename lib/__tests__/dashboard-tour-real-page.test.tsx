// @vitest-environment jsdom
/**
 * The first-login tour on the real dashboard home (app/dashboard/page.tsx),
 * with the real Sidebar, FloatingHelp, DashboardProvider and DashboardTour.
 * Only the data layer is faked, and the setup checklist is replaced by one that
 * takes a set time to load (like the real one, which runs about a dozen
 * queries), then calls onSettled exactly as the real one does.
 *
 * Review on #1390: switching shop while on /dashboard must not reuse the last
 * shop's "page ready" signal, or an unseen shop's tour starts before its own
 * checklist has loaded, drops the checklist stop and is still recorded.
 */
import React from 'react';
import type { ReactNode } from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CapabilityId } from '@/lib/capabilities/types';

// The first render loads the whole dashboard page; allow for a busy machine.
vi.setConfig({ testTimeout: 30_000 });

const state = vi.hoisted(() => ({
  /** How long each shop's checklist takes to load, in ms. */
  checklistMs: {} as Record<string, number>,
}));

vi.mock('next/navigation', () => ({
  usePathname: () => '/dashboard',
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('next/image', () => ({ default: (p: { alt?: string }) => <span>{p.alt}</span> }));
vi.mock('qrcode.react', () => ({ QRCodeCanvas: () => null }));
vi.mock('@/components/dashboard/PayoutBanner', () => ({ PayoutBanner: () => null }));
vi.mock('@/components/dashboard/UpgradeBanner', () => ({ UpgradeBanner: () => null }));
vi.mock('@/components/dashboard/AISetupCard', () => ({ AISetupCard: () => null }));
vi.mock('@/components/dashboard/DirectWhatsAppLink', () => ({ DirectWhatsAppLink: () => null }));
vi.mock('@/components/dashboard/ResponsiveTable', () => ({ ResponsiveTable: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock('@/hooks/useChatUnreadCount', () => ({ useChatUnreadCount: () => 0 }));
vi.mock('@/hooks/useAlertUnreadCount', () => ({ useAlertUnreadCount: () => 0 }));
vi.mock('@/lib/rider-dispatch/visibility', () => ({ useRiderDispatchOn: () => false }));
vi.mock('@/hooks/useCategoryConfig', async () => {
  const { CATEGORY_LABELS: labels } = await vi.importActual<typeof import('@/lib/constants')>('@/lib/constants');
  return { useCategoryConfig: (key?: string) => ({ labels: labels[(key || 'other') as keyof typeof labels] ?? labels.other }) };
});
vi.mock('@/lib/supabase/client', () => {
  const q: any = new Proxy(function () {}, {
    get(_t, prop) {
      if (prop === 'then') return (r: any) => Promise.resolve({ data: [], error: null, count: 0 }).then(r);
      if (prop === 'maybeSingle' || prop === 'single') return async () => ({ data: null, error: null });
      return () => q;
    },
    apply() { return q; },
  });
  const channel: any = { on: () => channel, subscribe: () => channel };
  return {
    createClient: () => ({
      auth: { getUser: async () => ({ data: { user: { id: 'user-1' } } }) },
      from: () => q, rpc: async () => ({ data: 0, error: null }), channel: () => channel, removeChannel: () => undefined,
    }),
  };
});
// A checklist that loads for state.checklistMs[shop] ms, remounts per shop (the real
// one is keyed by business.id) and calls onSettled when loading ends, shown or hidden.
vi.mock('@/components/dashboard/OnboardingChecklist', async () => {
  const { useBusiness } = await vi.importActual<typeof import('@/components/dashboard/DashboardProvider')>('@/components/dashboard/DashboardProvider');
  function Slow({ onSettled, ms }: { onSettled?: () => void; ms: number }) {
    const [loading, setLoading] = React.useState(true);
    React.useEffect(() => { const t = setTimeout(() => setLoading(false), ms); return () => clearTimeout(t); }, [ms]);
    React.useEffect(() => { if (!loading) onSettled?.(); }, [loading]); // eslint-disable-line react-hooks/exhaustive-deps
    return loading ? null : <section>Get started checklist</section>;
  }
  return {
    OnboardingChecklist: ({ onSettled }: { onSettled?: () => void }) => {
      const business = useBusiness();
      return <Slow key={business.id} onSettled={onSettled} ms={state.checklistMs[business.id] ?? 0} />;
    },
  };
});

import { DashboardProvider, type Business } from '@/components/dashboard/DashboardProvider';
import { Sidebar } from '@/components/dashboard/Sidebar';
import { FloatingHelp } from '@/components/dashboard/FloatingHelp';
import { DashboardTour } from '@/components/dashboard/DashboardTour';
import DashboardOverview from '@/app/dashboard/page';
import { TOUR_METADATA_KEY } from '@/lib/dashboard-tour';

function business(over: Partial<Business> = {}): Business {
  return {
    id: 'biz-1', owner_id: 'user-1', name: 'Ada Foods', slug: 'ada-foods', description: null, category: 'restaurant',
    flow_type: 'ordering', subscription_tier: 'free', address: '', city: 'Lagos', neighborhood: '', phone: '', email: null,
    status: 'active', operating_hours: null, deposit_per_guest: 0, rating_avg: 0, rating_count: 0, total_bookings: 0,
    logo_url: null, cover_photo_url: null, bot_code: 'ADA1', wa_method: 'shared', assigned_channel_id: null,
    whatsapp_channel_id: null, is_whitelabel: false, verification_level: null, timezone: 'Africa/Lagos',
    trial_ends_at: '2026-12-20T10:00:00Z', feature_trial_ends_at: null, country_code: 'NG', payment_gateway: 'paystack',
    whatsapp_catalog_id: null, payout_mode: 'platform_managed', recurring_enabled: false, metadata: {},
    created_at: '2026-12-20T10:00:00Z', capabilities: ['ordering', 'payment'] as CapabilityId[], capabilityOverrides: [],
    ...over,
  };
}

/** The dashboard as the layout renders it for an owner. */
function Dashboard({ biz }: { biz: Business }) {
  return (
    <DashboardProvider business={biz} userId="user-1">
      <Sidebar />
      <main>
        <DashboardOverview />
      </main>
      <FloatingHelp />
      <DashboardTour />
    </DashboardProvider>
  );
}

const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ recommendations: [] }));
const tourSaves = () => fetchMock.mock.calls.filter(([url]) => url === '/api/business/metadata');
const dialog = () => screen.queryByRole('dialog');
const ready = () => document.querySelector('[data-tour-ready="true"]');

beforeEach(() => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 });
  Object.defineProperty(window, 'innerHeight', { configurable: true, writable: true, value: 800 });
  localStorage.clear();
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
  state.checklistMs = {};
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('first-login tour on the real dashboard home', () => {
  it('a new shop: the tour waits for the page and its checklist, opens at the checklist, and saves once', async () => {
    state.checklistMs = { 'biz-1': 1800 };
    render(<Dashboard biz={business()} />);
    await act(() => new Promise(r => setTimeout(r, 1000)));
    expect(dialog()).toBeNull();
    expect(tourSaves()).toHaveLength(0);
    expect(await screen.findByText('Step 1 of 6', undefined, { timeout: 5000 })).toBeTruthy();
    expect(dialog()!.querySelector('h2')!.textContent).toBe('Your setup checklist');
    await waitFor(() => expect(tourSaves()).toHaveLength(1));
  });

  it('switching to a shop that has not seen the tour waits for that shop\'s own checklist, and saves once, for it', async () => {
    // Shop A has seen the tour; its checklist loads quickly and the page marks itself ready.
    state.checklistMs = { 'biz-a': 50, 'biz-b': 1800 };
    const seenA = business({ id: 'biz-a', metadata: { [TOUR_METADATA_KEY]: { shown_at: '2026-12-01T00:00:00Z' } } });
    const view = render(<Dashboard biz={seenA} />);
    await waitFor(() => expect(ready()).not.toBeNull(), { timeout: 5000 });
    expect(dialog()).toBeNull();

    // Still on /dashboard, the owner switches to shop B, whose checklist is slow.
    view.rerender(<Dashboard biz={business({ id: 'biz-b', name: 'Bisi Bakes' })} />);
    expect(ready()).toBeNull();
    await act(() => new Promise(r => setTimeout(r, 1000)));
    expect(dialog()).toBeNull();
    expect(tourSaves()).toHaveLength(0);

    expect(await screen.findByText('Step 1 of 6', undefined, { timeout: 5000 })).toBeTruthy();
    expect(dialog()!.querySelector('h2')!.textContent).toBe('Your setup checklist');
    await waitFor(() => expect(tourSaves()).toHaveLength(1));
    await act(() => new Promise(r => setTimeout(r, 300)));
    expect(tourSaves()).toHaveLength(1);
    expect(JSON.parse(String((tourSaves()[0][1] as RequestInit).body)).business_id).toBe('biz-b');
  });

  it('a quick switch back (A → B → A) does not reuse A\'s old "ready" before A\'s checklist reloads', async () => {
    state.checklistMs = { 'biz-a': 50, 'biz-b': 5000 };
    const a = business({ id: 'biz-a', metadata: { [TOUR_METADATA_KEY]: { shown_at: '2026-12-01T00:00:00Z' } } });
    const view = render(<Dashboard biz={a} />);
    await waitFor(() => expect(ready()).not.toBeNull(), { timeout: 5000 });
    view.rerender(<Dashboard biz={business({ id: 'biz-b' })} />);
    expect(ready()).toBeNull();
    state.checklistMs = { 'biz-a': 1500, 'biz-b': 5000 };
    view.rerender(<Dashboard biz={a} />);
    // A's checklist has remounted and is loading again: not ready yet.
    expect(ready()).toBeNull();
    await waitFor(() => expect(ready()).not.toBeNull(), { timeout: 5000 });
  });
});
