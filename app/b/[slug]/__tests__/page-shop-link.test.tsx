// @vitest-environment jsdom
/**
 * #1201 web shop step 1: /b/<slug> links to /s/<slug> only when the shop page exists
 * (same loadPublicShop rule as /s/; that rule is tested in app/s/[slug]/__tests__/page.test.tsx).
 */
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ shop: { kind: 'unavailable' } as unknown, calledWith: null as unknown }));

vi.mock('../BookingForm', () => ({ default: () => null }));
vi.mock('@/lib/supabase/safe-view-query', () => ({
  queryBusinessesPublic: vi.fn(async () => ({
    data: { id: 'biz-1', name: 'Citadel', slug: 'citadel', logo_url: null, description: null, address: null, operating_hours: null, country_code: 'NG', bot_code: 'CITADEL' },
    error: null,
  })),
}));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => { const c: any = { select: () => c, eq: () => c, order: async () => ({ data: [], error: null }) }; return c; },
    rpc: async () => ({ data: [], error: null }),
  }),
}));
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({ from: () => { const c: any = { select: () => c, eq: () => c, maybeSingle: async () => ({ data: null, error: null }) }; return c; } }),
}));
vi.mock('@/lib/shop/public-shop', async (orig) => ({
  ...(await orig<typeof import('@/lib/shop/public-shop')>()),
  loadPublicShop: vi.fn(async (_db: unknown, business: unknown) => { state.calledWith = business; return state.shop; }),
}));

import PublicBookingPage from '../page';

afterEach(cleanup);

async function renderPage() {
  render(await PublicBookingPage({ params: Promise.resolve({ slug: 'citadel' }) }));
}

describe('/b/<slug> → /s/<slug> link', () => {
  it('shows "See our products →" to /s/<slug> when the shop page exists', async () => {
    state.shop = { kind: 'ok', sections: [], orderUrl: 'https://www.waaiio.com/m/CITADEL/order' };
    await renderPage();
    const link = screen.getByRole('link', { name: 'See our products →' });
    expect(link.getAttribute('href')).toBe('/s/citadel');
    expect((state.calledWith as { bot_code: string }).bot_code).toBe('CITADEL');
  });

  it('no link when the business has no shop page', async () => {
    state.shop = { kind: 'unavailable' };
    await renderPage();
    expect(screen.queryByRole('link', { name: 'See our products →' })).toBeNull();
  });
});
