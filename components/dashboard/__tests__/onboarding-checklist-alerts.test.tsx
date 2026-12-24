// @vitest-environment jsdom
/**
 * #1193 slice 3: faster sign-up and the "finish later" checklist (F22–F25, W6, W7; Q6 = A, Q9b = A).
 * Rendered: the real OnboardingChecklist, StepAlerts and StepDetails; route: the real checklist
 * route. Only fetch, the Supabase clients and auth are doubles.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  business: {} as Record<string, unknown>,
  agreements: 0,
  paused: false,
  refresh: vi.fn(),
  updates: [] as unknown[],
  own: true,
  metadata: {} as Record<string, unknown>,
  updatedAt: 't1',
  /** Simulates another writer landing between the route's read and its update (once). */
  raceWith: null as null | Record<string, unknown>,
}));
vi.mock('@/components/dashboard/DashboardProvider', () => ({
  useBusiness: () => h.business,
  useCapabilities: () => ({ hasCapability: () => false }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: h.refresh }) }));
vi.mock('next/link', () => ({ default: ({ children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => <a {...props}>{children}</a> }));
vi.mock('@/components/dashboard/WhatsAppAlertsCard', () => ({ WhatsAppAlertsCard: () => <div>WhatsApp alerts card</div> }));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    from: (table: string) => {
      const q: any = {};
      for (const m of ['select', 'eq', 'is', 'gt']) q[m] = () => q;
      q.then = (r: (v: unknown) => unknown) => r({ count: table === 'merchant_alert_agreements' ? h.agreements : 0, error: null });
      q.maybeSingle = async () => ({ data: table === 'merchant_alert_settings' && h.paused ? { paused_at: '2026-11-29' } : null, error: null });
      return q;
    },
  }),
}));
vi.mock('@supabase/ssr', () => ({ createServerClient: () => ({ auth: { getUser: async () => ({ data: { user: { id: 'owner' } } }) } }) }));
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    from: (table: string) => {
      const q: any = {};
      for (const m of ['select', 'eq']) q[m] = () => q;
      // Compare-and-swap double: the update only lands while updated_at is unchanged since the read.
      q.update = (v: { metadata: Record<string, unknown> }) => {
        const where: Record<string, unknown> = {};
        const chain: any = { eq: (k: string, val: unknown) => { where[k] = val; return chain; } };
        chain.select = async () => {
          if (h.raceWith) { h.metadata = h.raceWith; h.updatedAt = 't2'; h.raceWith = null; }
          if (where.updated_at !== h.updatedAt) return { data: [], error: null };
          h.updates.push([table, v]); h.metadata = v.metadata; h.updatedAt = `${h.updatedAt}+`;
          return { data: [{ id: 'biz' }], error: null };
        };
        return chain;
      };
      q.maybeSingle = async () => ({ data: table === 'businesses' ? (h.own ? { id: 'biz', metadata: h.metadata, updated_at: h.updatedAt } : null) : null, error: null });
      return q;
    },
  }),
}));
import { OnboardingChecklist } from '@/components/dashboard/OnboardingChecklist';
import { StepAlerts } from '@/app/get-started/steps/StepAlerts';
import { StepDetails } from '@/app/get-started/steps/StepDetails';
import { POST as checklistRoute } from '@/app/api/onboarding/checklist/route';

const fetcher = vi.fn();
const json = (data: unknown, ok = true) => Promise.resolve({ ok, json: async () => data });
beforeEach(() => {
  vi.clearAllMocks(); localStorage.clear();
  h.business = { id: 'biz', bot_code: 'MAMA', address: '', subscription_tier: 'free', metadata: {} };
  h.agreements = 0; h.paused = false; h.updates = []; h.own = true; h.metadata = { other: 1 }; h.updatedAt = 't1'; h.raceWith = null;
  vi.stubGlobal('fetch', fetcher);
  fetcher.mockImplementation((url: string) => String(url).startsWith('/api/trial-credit') ? json({ phone_verified: false }) : json({ saved: true }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('#1193 W7 checklist items', () => {
  it('shows the alerts item (W7 text, Set up / Email only / Skip) and the four finish-later items with Skip', async () => {
    render(<OnboardingChecklist />);
    expect(await screen.findByText('Set up your alerts')).toBeTruthy();
    expect(screen.getByText('Email is on. Add WhatsApp or more people.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Set up: Set up your alerts' }).getAttribute('href')).toBe('/dashboard/settings?tab=features&section=notifications');
    expect(screen.getByRole('button', { name: 'Email only: Set up your alerts' })).toBeTruthy();
    // Each Skip names its item for screen readers (WCAG 2.4.6).
    for (const label of ['Set up your alerts', 'Add your business address', 'Choose your plan', 'Fine-tune your features', 'Personalise your bot greeting']) {
      expect(screen.getByText(label)).toBeTruthy();
      expect(screen.getByRole('button', { name: `Skip: ${label}` })).toBeTruthy();
    }
  });

  it('F25: Skip is saved on the server and the item disappears', async () => {
    render(<OnboardingChecklist />);
    await screen.findByText('Personalise your bot greeting');
    fireEvent.click(screen.getByRole('button', { name: 'Skip: Personalise your bot greeting' }));
    await waitFor(() => expect(screen.queryByText('Personalise your bot greeting')).toBeNull());
    const post = fetcher.mock.calls.find(([url]) => url === '/api/onboarding/checklist')!;
    expect(JSON.parse(String(post[1].body))).toEqual({ business_id: 'biz', item: 'greeting', action: 'skip' });
    // The layout's business is reloaded, so Settings saves of the whole metadata keep the skip.
    expect(h.refresh).toHaveBeenCalledTimes(1);
  });

  it('a failed save neither hides the item nor reloads the layout', async () => {
    fetcher.mockImplementation((url: string) => String(url).startsWith('/api/trial-credit') ? json({ phone_verified: false }) : json({ error: 'x' }, false));
    render(<OnboardingChecklist />);
    await screen.findByText('Personalise your bot greeting');
    fireEvent.click(screen.getByRole('button', { name: 'Skip: Personalise your bot greeting' }));
    await waitFor(() => expect(fetcher.mock.calls.some(([url]) => url === '/api/onboarding/checklist')).toBe(true));
    expect(screen.getByText('Personalise your bot greeting')).toBeTruthy();
    expect(h.refresh).not.toHaveBeenCalled();
  });

  it('F24: "Email only" marks the alerts item done', async () => {
    render(<OnboardingChecklist />);
    fireEvent.click(await screen.findByRole('button', { name: 'Email only: Set up your alerts' }));
    await waitFor(() => expect(screen.getByText('Set up your alerts').classList.contains('line-through')).toBe(true));
    const post = fetcher.mock.calls.find(([url]) => url === '/api/onboarding/checklist')!;
    expect(JSON.parse(String(post[1].body))).toEqual({ business_id: 'biz', item: 'alerts', action: 'email_only' });
    expect(h.refresh).toHaveBeenCalledTimes(1);
  });

  it('F24/F25: done and skipped state come from the server (every device): agreement, address, paid plan, skips', async () => {
    h.agreements = 1;
    h.business = { id: 'biz', bot_code: 'MAMA', address: '1 Allen Ave', subscription_tier: 'growth',
      metadata: { onboarding_checklist: { skipped: { features: '2026-11-29', greeting: '2026-11-29' } } } };
    render(<OnboardingChecklist />);
    await screen.findByText('Set up your alerts');
    for (const label of ['Set up your alerts', 'Add your business address', 'Choose your plan']) expect(screen.getByText(label).classList.contains('line-through')).toBe(true);
    expect(screen.queryByText('Fine-tune your features')).toBeNull();
    expect(screen.queryByText('Personalise your bot greeting')).toBeNull();
  });

  it('F24: agreements kept while WhatsApp alerts are switched off (Q18 pause) do not count as done', async () => {
    h.agreements = 1; h.paused = true;
    render(<OnboardingChecklist />);
    expect((await screen.findByText('Set up your alerts')).classList.contains('line-through')).toBe(false);
    expect(screen.getByRole('button', { name: 'Email only: Set up your alerts' })).toBeTruthy();
  });

  // F25 auto-dismiss with skipped items is proven in lib/__tests__/onboarding-checklist-762.test.tsx
  // ("preserves automatic dismissal": all five new items skipped, dismiss key set).
});

describe('#1193 checklist route (server-side skip state, Q9b = A)', () => {
  const req = (body: Record<string, unknown>) => new NextRequest('https://www.waaiio.com/api/onboarding/checklist',
    { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://www.waaiio.com' }, body: JSON.stringify(body) });
  const biz = '11111111-1111-4111-8111-111111111111';

  it('stores a skip in businesses.metadata.onboarding_checklist, keeping the rest of metadata', async () => {
    expect((await checklistRoute(req({ business_id: biz, item: 'address', action: 'skip' }))).status).toBe(200);
    const [, update] = (h.updates as Array<[string, { metadata: any }]>).find(([t]) => t === 'businesses')!;
    expect(update.metadata.other).toBe(1);
    expect(update.metadata.onboarding_checklist.skipped.address).toEqual(expect.any(String));
  });

  it('a concurrent metadata write between read and update is re-read and kept, not overwritten', async () => {
    h.metadata = { other: 1, onboarding_checklist: { skipped: { plan: 'earlier' } } };
    h.raceWith = { other: 1, time_format: '24h', onboarding_checklist: { skipped: { plan: 'earlier', features: 'other-tab' } } };
    expect((await checklistRoute(req({ business_id: biz, item: 'address', action: 'skip' }))).status).toBe(200);
    expect(h.updates).toHaveLength(1);
    const saved = h.metadata as any;
    expect(saved.time_format).toBe('24h');
    expect(Object.keys(saved.onboarding_checklist.skipped).sort()).toEqual(['address', 'features', 'plan']);
  });

  it('stores "Email only" for the alerts item only', async () => {
    expect((await checklistRoute(req({ business_id: biz, item: 'alerts', action: 'email_only' }))).status).toBe(200);
    expect((await checklistRoute(req({ business_id: biz, item: 'plan', action: 'email_only' }))).status).toBe(400);
  });

  it('refuses unknown items and other businesses', async () => {
    expect((await checklistRoute(req({ business_id: biz, item: 'payouts', action: 'skip' }))).status).toBe(400);
    h.own = false; h.updates = [];
    expect((await checklistRoute(req({ business_id: biz, item: 'address', action: 'skip' }))).status).toBe(403);
    expect(h.updates).toEqual([]);
  });
});

describe('#1193 F23 / W6 alerts step', () => {
  const alertsStatus = (available: boolean) => json({ available, price: available ? { cost_minor: 1300, currency: 'NGN', gate_on: true } : null });

  it('W6 wording and buttons; Skip for now continues without saving', async () => {
    fetcher.mockImplementation(() => alertsStatus(true));
    const onDone = vi.fn();
    render(<StepAlerts businessId="biz" businessName="Mama Put" onDone={onDone} />);
    expect(await screen.findByText(/Want WhatsApp alerts too\? They come from the Waaiio WhatsApp number and cost ₦13.00 each from your messaging balance./)).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Get told about new orders' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Skip for now' }));
    expect(onDone).toHaveBeenCalled();
    expect(fetcher.mock.calls.some(([url]) => url === '/api/onboarding/checklist')).toBe(false);
  });

  it('"Email only" is saved on the server, then continues', async () => {
    fetcher.mockImplementation((url: string) => String(url).startsWith('/api/settings') ? alertsStatus(true) : json({ saved: true }));
    const onDone = vi.fn();
    render(<StepAlerts businessId="biz" businessName="Mama Put" onDone={onDone} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Email only' }));
    await waitFor(() => expect(onDone).toHaveBeenCalled());
    const post = fetcher.mock.calls.find(([url]) => url === '/api/onboarding/checklist')!;
    expect(JSON.parse(String(post[1].body))).toEqual({ business_id: 'biz', item: 'alerts', action: 'email_only' });
  });

  it('"Turn on WhatsApp alerts" opens the server-checked alerts card', async () => {
    fetcher.mockImplementation(() => alertsStatus(true));
    render(<StepAlerts businessId="biz" businessName="Mama Put" onDone={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Turn on WhatsApp alerts' }));
    expect(screen.getByText('WhatsApp alerts card')).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Continue' }));
  });

  it('F34: no WhatsApp option when alerts are unavailable; email only or skip', async () => {
    fetcher.mockImplementation(() => alertsStatus(false));
    render(<StepAlerts businessId="biz" businessName="Mama Put" onDone={vi.fn()} />);
    expect(await screen.findByText(/WhatsApp alerts aren.t available for your business right now/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Turn on WhatsApp alerts' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Email only' })).toBeTruthy();
  });
});

describe('#1193 F22 short details step', () => {
  it('asks no street address, state or zip; Back goes to the category step', () => {
    const setStep = vi.fn();
    const props: any = {
      firstName: 'Ada', setFirstName: vi.fn(), lastName: 'Obi', setLastName: vi.fn(), name: 'Mama Put', handleNameChange: vi.fn(), nameCheckStatus: 'available',
      customBotCode: 'MAMA', handleBotCodeChange: vi.fn(), botCodeStatus: 'available', suggestedBotCode: 'MAMA', city: 'Lagos', setCity: vi.fn(),
      businessPhone: '+2348012345678', setBusinessPhone: vi.fn(), selectedCountry: 'NG', selectedPlan: 'free', waMethod: 'shared', setWaMethod: vi.fn(),
      ownPhone: '', setOwnPhone: vi.fn(), fbConnecting: false, setFbConnecting: vi.fn(), fbConnected: false, setFbConnected: vi.fn(), fbSdkReady: false,
      fbConnectionData: null, setFbConnectionData: vi.fn(), discoveredWabas: [], setDiscoveredWabas: vi.fn(), agreedToTerms: true, setAgreedToTerms: vi.fn(),
      agreedToDataProcessing: true, setAgreedToDataProcessing: vi.fn(), loading: false, error: '', category: 'restaurant', categoryInfo: null,
      localTiers: { free: { price: 0 }, growth: { price: 0 }, business: { price: 0 } }, launchWhatsAppSignup: vi.fn(), handleRegister: vi.fn((e: Event) => e.preventDefault()), setStep,
    };
    render(<StepDetails {...props} />);
    expect(screen.queryByText('Address *')).toBeNull();
    expect(screen.queryByPlaceholderText('State / Province')).toBeNull();
    expect(screen.queryByPlaceholderText('Zip / Postal')).toBeNull();
    expect(screen.getByText('City *')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(setStep).toHaveBeenCalledWith('category');
  });
});
