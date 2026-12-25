// @vitest-environment jsdom
/**
 * #1557 F4: the /b/<slug> booking page shows the WhatsApp-only landing (no booking form) when the
 * merchant turned the web storefront off. The off check is a service-role read of the single flag,
 * decoupled from ordering, so it also covers scheduling-only merchants.
 */
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const flag = vi.hoisted(() => ({ offRow: null as Record<string, unknown> | null }));

const BUSINESS = { id: 'biz-1', name: 'Citadel', slug: 'citadel', logo_url: null, description: null, address: null, operating_hours: null, country_code: 'NG', bot_code: 'CITADEL' };

vi.mock('@/lib/supabase/server', () => {
  const chain = (): Record<string, unknown> => {
    const c: Record<string, unknown> = {};
    for (const k of ['select', 'eq', 'order', 'in', 'limit']) c[k] = () => c;
    (c as { then: (r: (v: unknown) => unknown) => Promise<unknown> }).then = (resolve) => Promise.resolve({ data: [], error: null }).then(resolve);
    return c;
  };
  return { createClient: async () => ({ from: () => chain(), rpc: async () => ({ data: [], error: null }) }) };
});
vi.mock('@/lib/supabase/safe-view-query', () => ({ queryBusinessesPublic: async () => ({ data: BUSINESS }) }));
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: flag.offRow, error: null }) }) }) }),
  }),
}));
vi.mock('../BookingForm', () => ({ default: () => <div data-testid="booking-form" /> }));

import PublicBookingPage from '../page';

afterEach(() => { cleanup(); flag.offRow = null; });

describe('#1557 F4: /b/ storefront OFF landing', () => {
  it('renders the WhatsApp-only landing (no booking form) when the switch is off', async () => {
    flag.offRow = { status: 'active', messaging_suspended: false, web_shop_enabled: false };
    render(await PublicBookingPage({ params: Promise.resolve({ slug: 'citadel' }) }));
    expect(screen.getByText('This shop is currently accepting bookings on WhatsApp only.')).toBeTruthy();
    const link = screen.getByRole('link', { name: /Book on WhatsApp/ }) as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe('https://www.waaiio.com/m/CITADEL');
    expect(screen.queryByTestId('booking-form')).toBeNull();
  });

  it('renders the booking form (not the landing) for a booking-only merchant with the switch unset', async () => {
    flag.offRow = { status: 'active', messaging_suspended: false }; // web_shop_enabled unset = on
    render(await PublicBookingPage({ params: Promise.resolve({ slug: 'citadel' }) }));
    expect(screen.getByTestId('booking-form')).toBeTruthy();
    expect(screen.queryByText(/on WhatsApp only/)).toBeNull();
  });
});
