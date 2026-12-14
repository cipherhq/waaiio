// @vitest-environment jsdom
/**
 * Owner decision 2026-12-14: "Add your delivery riders" on the overview checklist, for shops that take
 * orders only, with "Set up" (the Riders page) and Skip; done once the shop has invited a rider.
 * Rendered: the real OnboardingChecklist; route: the real checklist route. Only fetch, the Supabase
 * clients, the dashboard provider and auth are doubles.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  business: {} as Record<string, unknown>,
  capabilities: [] as string[],
  refresh: vi.fn(),
  updates: [] as unknown[],
  metadata: {} as Record<string, unknown>,
  /** Row count every browser-client count query answers (1 makes the other items done). */
  count: 0,
}));
vi.mock('@/components/dashboard/DashboardProvider', () => ({
  useBusiness: () => h.business,
  useCapabilities: () => ({ hasCapability: (cap: string) => h.capabilities.includes(cap) }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: h.refresh }) }));
vi.mock('next/link', () => ({ default: ({ children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => <a {...props}>{children}</a> }));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    from: () => {
      const q: any = {};
      for (const m of ['select', 'eq', 'is', 'gt']) q[m] = () => q;
      q.then = (r: (v: unknown) => unknown) => r({ count: h.count, error: null });
      q.maybeSingle = async () => ({ data: null, error: null });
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
      q.update = (v: { metadata: Record<string, unknown> }) => {
        const chain: any = { eq: () => chain };
        chain.select = async () => { h.updates.push([table, v]); h.metadata = v.metadata; return { data: [{ id: 'biz' }], error: null }; };
        return chain;
      };
      q.maybeSingle = async () => ({ data: table === 'businesses' ? { id: 'biz', metadata: h.metadata, updated_at: 't1' } : null, error: null });
      return q;
    },
  }),
}));
import { OnboardingChecklist } from '@/components/dashboard/OnboardingChecklist';
import { POST as checklistRoute } from '@/app/api/onboarding/checklist/route';

const LABEL = 'Add your delivery riders';
const biz = '11111111-1111-4111-8111-111111111111';
// The other "finish later" items are skipped so only the riders item carries a Skip button here.
const OTHERS_SKIPPED = { alerts: 'x', address: 'x', plan: 'x', features: 'x', greeting: 'x' };
const fetcher = vi.fn();
const json = (data: unknown, ok = true, status = ok ? 200 : 500) => Promise.resolve({ ok, status, json: async () => data });
type RidersAnswer = { enabled: boolean; riders?: Array<{ status: string }> } | { failStatus: number } | 'throw';
let riders: RidersAnswer;

beforeEach(() => {
  vi.clearAllMocks(); localStorage.clear();
  h.business = { id: biz, bot_code: 'MAMA', address: '', subscription_tier: 'free', metadata: { onboarding_checklist: { skipped: { ...OTHERS_SKIPPED } } } };
  h.capabilities = ['ordering'];
  h.updates = []; h.metadata = { other: 1 }; h.count = 0;
  riders = { enabled: true, riders: [] };
  vi.stubGlobal('fetch', fetcher);
  fetcher.mockImplementation((url: string) => {
    const u = String(url);
    if (u.startsWith('/api/trial-credit')) return json({ phone_verified: false });
    if (u.startsWith('/api/riders')) {
      if (riders === 'throw') return Promise.reject(new TypeError('Failed to fetch'));
      if ('failStatus' in riders) return json({ error: 'x' }, false, riders.failStatus);
      return json(riders);
    }
    return json({ saved: true });
  });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function settled() { await screen.findByRole('heading', { name: 'Getting started with Waaiio' }); }
const isDone = (label: string) => screen.getByText(label, { exact: true }).classList.contains('line-through');

describe('Owner 2026-12-14: "Add your delivery riders" checklist item', () => {
  it('an ordering shop sees it right after "Add your products", with Set up to the Riders page and Skip', async () => {
    render(<OnboardingChecklist />);
    expect(await screen.findByText(LABEL)).toBeTruthy();
    expect(isDone(LABEL)).toBe(false);
    const setUp = screen.getByRole('link', { name: `Set up: ${LABEL}` });
    expect(setUp.getAttribute('href')).toBe('/dashboard/riders');
    expect(screen.getByText(LABEL).closest('a')?.getAttribute('href')).toBe('/dashboard/riders');
    expect(screen.getByRole('button', { name: `Skip: ${LABEL}` })).toBeTruthy();
    // Order: claim credit, products, riders, then the rest.
    const labels = Array.from(document.querySelectorAll('p.text-sm')).map(p => p.textContent);
    expect(labels.indexOf(LABEL)).toBe(labels.indexOf('Add your products') + 1);
    // The done-state read goes to the owner-only riders route for this business.
    expect(fetcher.mock.calls.some(([url]) => url === `/api/riders?businessId=${encodeURIComponent(biz)}`)).toBe(true);
  });

  it('a shop that does not take orders never sees it, and its riders are not read', async () => {
    h.capabilities = ['appointment'];
    render(<OnboardingChecklist />);
    await settled();
    expect(screen.queryByText(LABEL)).toBeNull();
    expect(fetcher.mock.calls.some(([url]) => String(url).startsWith('/api/riders'))).toBe(false);
  });

  it('is ticked once the shop has invited one rider', async () => {
    riders = { enabled: true, riders: [{ status: 'invited' }] };
    render(<OnboardingChecklist />);
    await screen.findByText(LABEL);
    expect(isDone(LABEL)).toBe(true);
    // A done item has no Set up / Skip buttons (same as the other finish-later items).
    expect(screen.queryByRole('button', { name: `Skip: ${LABEL}` })).toBeNull();
  });

  it.each(['active', 'paused'])('is ticked with one %s rider', async status => {
    riders = { enabled: true, riders: [{ status }] };
    render(<OnboardingChecklist />);
    await screen.findByText(LABEL);
    expect(isDone(LABEL)).toBe(true);
  });

  it('declined or left riders do not tick it', async () => {
    riders = { enabled: true, riders: [{ status: 'declined' }, { status: 'left' }] };
    render(<OnboardingChecklist />);
    await screen.findByText(LABEL);
    expect(isDone(LABEL)).toBe(false);
  });

  it('is not shown while rider dispatch is switched off, or when the riders read is refused (403)', async () => {
    riders = { enabled: false };
    render(<OnboardingChecklist />);
    await settled();
    expect(screen.queryByText(LABEL)).toBeNull();
    cleanup(); localStorage.clear();
    riders = { failStatus: 403 };
    render(<OnboardingChecklist />);
    await settled();
    expect(screen.queryByText(LABEL)).toBeNull();
  });

  it.each([
    ['a 5xx answer', { failStatus: 500 } as RidersAnswer],
    ['a thrown fetch', 'throw' as RidersAnswer],
  ])('%s from the riders read shows the item as not done (never hidden)', async (_name, answer) => {
    riders = answer;
    render(<OnboardingChecklist />);
    expect(await screen.findByText(LABEL)).toBeTruthy();
    expect(isDone(LABEL)).toBe(false);
    expect(screen.getByRole('button', { name: `Skip: ${LABEL}` })).toBeTruthy();
  });

  it('a skipped item is not read at all', async () => {
    h.business = { ...h.business, metadata: { onboarding_checklist: { skipped: { ...OTHERS_SKIPPED, riders: '2026-12-14' } } } };
    render(<OnboardingChecklist />);
    await settled();
    expect(screen.queryByText(LABEL)).toBeNull();
    expect(fetcher.mock.calls.some(([url]) => String(url).startsWith('/api/riders'))).toBe(false);
  });

  it('Skip is saved on the server, hides the item, and it stays hidden on the next load', async () => {
    render(<OnboardingChecklist />);
    await screen.findByText(LABEL);
    fireEvent.click(screen.getByRole('button', { name: `Skip: ${LABEL}` }));
    await waitFor(() => expect(screen.queryByText(LABEL)).toBeNull());
    const post = fetcher.mock.calls.find(([url]) => url === '/api/onboarding/checklist')!;
    expect(JSON.parse(String(post[1].body))).toEqual({ business_id: biz, item: 'riders', action: 'skip' });
    expect(h.refresh).toHaveBeenCalledTimes(1);

    // The real route accepts and stores the riders skip, keeping the rest of metadata.
    const res = await checklistRoute(new NextRequest('https://www.waaiio.com/api/onboarding/checklist', {
      method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://www.waaiio.com' },
      body: JSON.stringify({ business_id: biz, item: 'riders', action: 'skip' }),
    }));
    expect(res.status).toBe(200);
    const stored = h.metadata as { other: number; onboarding_checklist: { skipped: Record<string, string> } };
    expect(stored.other).toBe(1);
    expect(typeof stored.onboarding_checklist.skipped.riders).toBe('string');
    // "Email only" stays an alerts-only choice.
    expect((await checklistRoute(new NextRequest('https://www.waaiio.com/api/onboarding/checklist', {
      method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://www.waaiio.com' },
      body: JSON.stringify({ business_id: biz, item: 'riders', action: 'email_only' }),
    }))).status).toBe(400);

    // Next load (any device): the stored skip keeps it hidden.
    cleanup(); localStorage.clear();
    h.business = { ...h.business, metadata: { onboarding_checklist: { skipped: { ...OTHERS_SKIPPED, riders: '2026-12-14' } } } };
    render(<OnboardingChecklist />);
    await settled();
    expect(screen.queryByText(LABEL)).toBeNull();
  });
});

describe('auto-dismiss with the riders item in each state (every other item done or skipped)', () => {
  const dismissKey = `waaiio-checklist-dismissed-${biz}`;
  beforeEach(() => {
    // Claim credit verified, products/test/payout counts 1, bot_code set, the five finish-later items skipped.
    h.count = 1;
    fetcher.mockImplementation((url: string) => {
      const u = String(url);
      if (u.startsWith('/api/trial-credit')) return json({ phone_verified: true });
      if (u.startsWith('/api/riders')) {
        if (riders === 'throw') return Promise.reject(new TypeError('Failed to fetch'));
        if ('failStatus' in riders) return json({ error: 'x' }, false, riders.failStatus);
        return json(riders);
      }
      return json({ saved: true });
    });
  });
  async function checksDone() {
    await waitFor(() => expect(fetcher.mock.calls.some(([url]) => String(url).startsWith('/api/trial-credit'))).toBe(true));
    // Let every check settle before reading the outcome.
    await waitFor(() => expect(localStorage.getItem(dismissKey) === 'true' || !!screen.queryByRole('heading', { name: 'Getting started with Waaiio' })).toBe(true));
  }

  it.each([
    ['done (one invited rider)', { enabled: true, riders: [{ status: 'invited' }] } as RidersAnswer],
    ['hidden (dispatch switched off)', { enabled: false } as RidersAnswer],
    ['hidden (read refused, 403)', { failStatus: 403 } as RidersAnswer],
  ])('dismisses when the item is %s', async (_name, answer) => {
    riders = answer;
    render(<OnboardingChecklist />);
    await checksDone();
    expect(localStorage.getItem(dismissKey)).toBe('true');
    expect(screen.queryByRole('heading', { name: 'Getting started with Waaiio' })).toBeNull();
  });

  it('dismisses when the item is skipped, without reading riders', async () => {
    h.business = { ...h.business, metadata: { onboarding_checklist: { skipped: { ...OTHERS_SKIPPED, riders: '2026-12-14' } } } };
    riders = { failStatus: 500 };
    render(<OnboardingChecklist />);
    await checksDone();
    expect(localStorage.getItem(dismissKey)).toBe('true');
    expect(fetcher.mock.calls.some(([url]) => String(url).startsWith('/api/riders'))).toBe(false);
  });

  it.each([
    ['not done (no riders)', { enabled: true, riders: [] } as RidersAnswer],
    ['not done after a 5xx read', { failStatus: 500 } as RidersAnswer],
    ['not done after a thrown fetch', 'throw' as RidersAnswer],
  ])('does not dismiss when the item is %s', async (_name, answer) => {
    riders = answer;
    render(<OnboardingChecklist />);
    expect(await screen.findByText(LABEL)).toBeTruthy();
    expect(isDone(LABEL)).toBe(false);
    expect(localStorage.getItem(dismissKey)).toBeNull();
    expect(screen.getByText('5 of 6 steps completed')).toBeTruthy();
  });
});
