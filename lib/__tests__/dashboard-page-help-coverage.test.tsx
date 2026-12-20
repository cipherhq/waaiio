// @vitest-environment jsdom
/// <reference types="vite/client" />
/**
 * Every merchant dashboard page shows a help banner (PageHelp), or is on the
 * explicit, reasoned exclusion list below. Owner request 2026-12-14: all pages,
 * especially new ones, have a help guide — so a new page that ships without a
 * banner fails here.
 *
 * Each app/dashboard/** /page.tsx is really rendered inside the real
 * DashboardProvider with a business that has every capability, with the
 * network and Supabase stubbed to return empty results. PageHelp is replaced
 * by a marker so the test sees it even when a banner was dismissed before.
 */
import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { CAPABILITY_IDS } from '@/shared/capabilities';
import type { VerifyAccess } from '@/lib/genuine/types';

const nav = vi.hoisted(() => ({ pathname: '/dashboard' }));
// Rows the Supabase stand-in returns, by table, for the page being rendered.
const db = vi.hoisted(() => ({ tables: {} as Record<string, unknown[]> }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), back: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => nav.pathname,
  useSearchParams: () => new URLSearchParams(),
  useParams: () => ({ id: 'id-1' }),
  redirect: vi.fn(),
  notFound: vi.fn(),
}));
vi.mock('next/image', () => ({ default: (p: { alt?: string }) => <span>{p.alt}</span> }));
vi.mock('next/dynamic', () => ({ default: () => () => null }));
vi.mock('@/components/dashboard/PageHelp', () => ({
  PageHelp: ({ pageKey }: { pageKey: string }) => <div data-testid="page-help" data-page-key={pageKey} />,
}));

// A Supabase stand-in: every query chain resolves to the page's fixture rows
// for that table, or to an empty result.
vi.mock('@/lib/supabase/client', () => {
  const chain = (table: string): any => {
    const rows = () => db.tables[table] ?? [];
    const q: any = new Proxy(function () {}, {
      get(_t, prop) {
        if (prop === 'then') return (r: any, j: any) => Promise.resolve({ data: rows(), error: null, count: rows().length }).then(r, j);
        if (prop === 'single' || prop === 'maybeSingle') {
          return () => ({ then: (r: any, j: any) => Promise.resolve({ data: rows()[0] ?? null, error: null }).then(r, j) });
        }
        return () => q;
      },
      apply() { return q; },
    });
    return q;
  };
  const channel: any = { on: () => channel, subscribe: () => channel, unsubscribe: () => undefined };
  const client = {
    from: (table: string) => chain(table),
    rpc: () => chain('rpc'),
    channel: () => channel,
    removeChannel: () => undefined,
    auth: {
      getUser: async () => ({ data: { user: { id: 'user-1', email: 'owner@example.test', app_metadata: {} } }, error: null }),
      getSession: async () => ({ data: { session: null }, error: null }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => undefined } } }),
    },
    storage: { from: () => ({ upload: async () => ({ data: null, error: null }), getPublicUrl: () => ({ data: { publicUrl: '' } }), remove: async () => ({}) }) },
  };
  return { createClient: () => client };
});

import { DashboardProvider, type Business } from '@/components/dashboard/DashboardProvider';

/**
 * Pages that intentionally have no PageHelp banner. Each entry says why.
 * Keep this list short: a new merchant page belongs here only if a banner
 * would get in the way of what the page is for.
 */
export const PAGE_HELP_EXCLUSIONS: Record<string, string> = {
  '/': 'The overview already shows the setup checklist and up to eight status banners; another banner would push the shop\'s numbers further down. The floating help button covers it.',
  '/claim-credit': 'A one-off phone verification step that explains itself in its own card, reached from the setup checklist.',
  '/events/scan': 'A phone-first ticket scanner used over and over at the door; a banner would push the camera view down.',
  '/help': 'This is the Help page itself; a help banner on it would only repeat it.',
  '/impersonate': 'An admin-only redirect while an admin opens a shop\'s dashboard; merchants never see it.',
  '/integrations': 'Webhook settings that do not work end to end today (the page and its API disagree), so a banner would describe features that do not work. Add one when the page is fixed.',
  '/pages': 'Edits Waaiio\'s own site pages; only Waaiio admins can save there and no merchant link leads to it.',
  '/whatsapp/connect': 'A step-by-step setup flow for a shop\'s own number that explains each state in place ("How it works", "What you need"), and shows Coming soon while the switch is off.',
};

const BUSINESS: Business = {
  id: 'biz-1', owner_id: 'user-1', name: 'Test Shop', slug: 'test-shop', description: null, category: 'retail',
  flow_type: 'ordering', subscription_tier: 'business', address: '1 Road', city: 'Lagos', neighborhood: 'Yaba',
  phone: '+2348000000000', email: 'owner@example.test', status: 'active',
  operating_hours: null, deposit_per_guest: 0, rating_avg: 0, rating_count: 0, total_bookings: 0,
  logo_url: null, cover_photo_url: null, bot_code: 'TEST1', wa_method: 'shared', assigned_channel_id: null,
  whatsapp_channel_id: null, is_whitelabel: false, verification_level: null, timezone: 'Africa/Lagos',
  trial_ends_at: '2026-12-01T00:00:00Z', feature_trial_ends_at: null, country_code: 'NG', payment_gateway: 'paystack',
  whatsapp_catalog_id: null, payout_mode: 'manual', recurring_enabled: false, metadata: {}, created_at: '2026-11-01T00:00:00Z',
  capabilities: [...CAPABILITY_IDS], capabilityOverrides: [],
};

/** JSON the stubbed fetch returns, by path. Anything else gets an empty object. */
const API_JSON: Record<string, unknown> = {
  '/api/capabilities/menu-order': { items: [], unavailable: [], revision: '74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b' },
  '/api/custom-flows': { flows: [] },
  '/api/custom-flows/responses': { flows: [], responses: null, canDelete: false },
  '/api/promotions/detail': {
    campaign: {
      id: 'id-1', name: 'Summer Instant Win', description: null, status: 'draft', integrity_locked: false,
      start_at: '2026-12-01T00:00:00Z', end_at: '2026-12-31T00:00:00Z', timezone: 'Africa/Lagos', code_entry_mode: 'keyword', keyword: 'WIN',
      total_codes: 0, verified_codes: 0, unused_codes: 0, winners_count: 0, fulfilled_count: 0, pending_fulfillment: 0, invalid_attempts: 0,
    },
    prizes: [],
    batches: [],
  },
  '/api/riders': { enabled: true, planOk: true, riders: [], settings: { dispatch_enabled: false, prep_minutes: null, lead_minutes: 10 } },
  '/api/reseller/analytics': { accounts: [], monthly_trend: [], top_accounts: [] },
  '/api/translations': { overrides: [], platformOverrides: [], allowedLanguages: ['en', 'yo'], allKeys: [], editableKeys: [] },
};

/**
 * Pages whose banner belongs to their main view, which needs a row to exist
 * first (an event to invite to, the property being viewed, accepted payout terms).
 */
const PAGE_TABLES: Record<string, Record<string, unknown[]>> = {
  '/events/invites': { events: [{ id: 'ev-1', name: 'Launch party', event_date: '2026-12-31', status: 'published' }] },
  '/payouts': { payout_terms_acceptance: [{ id: 'terms-1', payout_mode: 'platform_managed', accepted_at: '2026-12-01T00:00:00Z' }] },
  '/properties/[id]': { properties: [{ id: 'id-1', business_id: 'biz-1', name: 'Room 1', property_type: 'room', nightly_rate: 10000, max_guests: 2, amenities: [], photos: [], is_active: true }] },
};

const pages = import.meta.glob('../../app/dashboard/**/page.tsx');
const routes = Object.keys(pages)
  .map(file => ({ file, route: file.replace('../../app/dashboard', '').replace(/\/page\.tsx$/, '') || '/' }))
  .sort((a, b) => a.route.localeCompare(b.route));

beforeAll(() => {
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const path = url.replace(/^https?:\/\/[^/]+/, '').split('?')[0];
    if (path === '/api/genuine-check') {
      const op = new URL(url, 'https://fixture.test').searchParams.get('op');
      const access: VerifyAccess = {
        active_contract: true, has_history: false, owner: true, can_create_line: true,
        can_generate: true, can_manage_existing: false, can_export: false,
      };
      if (op === 'access' || op === 'lines') {
        return new Response(JSON.stringify({ data: op === 'access' ? access : [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ error: 'Unexpected Verify operation' }), { status: 400, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify(API_JSON[path] ?? {}), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));
  vi.stubGlobal('scrollTo', vi.fn());
  if (!window.matchMedia) {
    Object.defineProperty(window, 'matchMedia', { value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }) });
  }
  if (!(globalThis as any).IntersectionObserver) {
    (globalThis as any).IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  }
  if (!(globalThis as any).ResizeObserver) {
    (globalThis as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  }
});
afterEach(() => cleanup());
afterAll(() => vi.unstubAllGlobals());

describe('every dashboard page has a help banner (PageHelp) or a reasoned exclusion', () => {
  it('finds the dashboard pages', () => {
    expect(routes.length).toBeGreaterThan(90);
  });

  it('lists only exclusions that still exist, each with a reason', () => {
    const known = new Set(routes.map(r => r.route));
    for (const [route, reason] of Object.entries(PAGE_HELP_EXCLUSIONS)) {
      expect(known.has(route), `${route} is excluded but no longer exists`).toBe(true);
      expect(reason.trim().length, `${route} needs a reason`).toBeGreaterThan(20);
    }
  });

  it('the riders banner waits until riders are confirmed available, so it never flashes before the redirect', async () => {
    const saved = API_JSON['/api/riders'];
    API_JSON['/api/riders'] = { enabled: false };
    try {
      nav.pathname = '/dashboard/riders';
      db.tables = {};
      const mod: any = await pages['../../app/dashboard/riders/page.tsx']();
      render(<DashboardProvider business={BUSINESS} userId="user-1"><mod.default /></DashboardProvider>);
      await new Promise(r => setTimeout(r, 50));
      expect(screen.queryByTestId('page-help')).toBeNull();
    } finally {
      API_JSON['/api/riders'] = saved;
    }
  });

  it('the riders banner is not shown when the plan does not allow riders', async () => {
    const saved = API_JSON['/api/riders'];
    API_JSON['/api/riders'] = { ...(saved as object), planOk: false };
    try {
      nav.pathname = '/dashboard/riders';
      db.tables = {};
      const mod: any = await pages['../../app/dashboard/riders/page.tsx']();
      const { container } = render(<DashboardProvider business={BUSINESS} userId="user-1"><mod.default /></DashboardProvider>);
      await waitFor(() => expect(container.querySelector('section[aria-label]')).not.toBeNull(), { timeout: 8000 });
      expect(screen.queryByTestId('page-help')).toBeNull();
    } finally {
      API_JSON['/api/riders'] = saved;
    }
  });

  it.each(routes.filter(r => !(r.route in PAGE_HELP_EXCLUSIONS)))('$route renders PageHelp', async ({ file, route }) => {
    nav.pathname = `/dashboard${route === '/' ? '' : route}`;
    db.tables = PAGE_TABLES[route] ?? {};
    const mod: any = await pages[file]();
    const Page = mod.default;
    render(
      <DashboardProvider business={BUSINESS} userId="user-1">
        <Page params={{ id: 'id-1' }} searchParams={{}} />
      </DashboardProvider>,
    );
    await waitFor(() => expect(screen.getAllByTestId('page-help').length).toBeGreaterThan(0), { timeout: 8000 });
    if (route === '/whatsapp') {
      await screen.findByText('No menu options available yet.');
    }
    if (route === '/genuine-check') {
      expect(screen.getByTestId('page-help').getAttribute('data-page-key')).toBe('genuine-check');
      await waitFor(() => expect(screen.getByText('Create product line')).toBeTruthy());
    }
  }, 60000);
});
