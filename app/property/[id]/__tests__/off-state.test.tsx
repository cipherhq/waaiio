// @vitest-environment jsdom
/**
 * #1557 F9: the /property/[id] reservation page shows the WhatsApp-only landing when the merchant
 * turned the web storefront off, and returns not-found (no name/logo leak) for a suspended or
 * inactive business — closing a pre-existing leak where such a property page still rendered.
 */
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const property = vi.hoisted(() => ({ row: null as Record<string, unknown> | null }));

vi.mock('next/image', () => ({ default: () => null }));
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('NEXT_NOT_FOUND'); } }));
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    from: () => {
      const c: Record<string, unknown> = {};
      for (const k of ['select', 'eq', 'gte', 'in', 'limit']) c[k] = () => c;
      (c as { single: () => Promise<unknown> }).single = async () => ({ data: property.row, error: null });
      (c as { maybeSingle: () => Promise<unknown> }).maybeSingle = async () => ({ data: null, error: null });
      (c as { then: (r: (v: unknown) => unknown) => Promise<unknown> }).then = (resolve) => Promise.resolve({ data: [], error: null }).then(resolve);
      return c;
    },
  }),
}));

import PublicPropertyPage from '../page';

const PROPERTY = (bizOver: Record<string, unknown>) => ({
  id: 'prop-1', name: 'Seaside Villa', description: null, property_type: 'villa', price: 50000, deposit_amount: 0,
  max_guests: 4, bedrooms: 2, bathrooms: 1, amenities: [], photos: [], address: 'Lekki', is_active: true, business_id: 'biz-1',
  businesses: { id: 'biz-1', name: 'Citadel Stays', slug: 'citadel', logo_url: null, country_code: 'NG', bot_code: 'CITADEL', ...bizOver },
});

afterEach(() => { cleanup(); property.row = null; });

describe('#1557 F9: /property storefront OFF landing', () => {
  it('renders the WhatsApp-only landing when the switch is off', async () => {
    property.row = PROPERTY({ status: 'active', messaging_suspended: false, metadata: { web_shop_enabled: false } });
    render(await PublicPropertyPage({ params: Promise.resolve({ id: 'prop-1' }) }));
    expect(screen.getByText('This shop is currently accepting reservations on WhatsApp only.')).toBeTruthy();
    const link = screen.getByRole('link', { name: /Book on WhatsApp/ }) as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe('https://www.waaiio.com/m/CITADEL');
    expect(screen.queryByText('Seaside Villa')).toBeNull();
  });

  it('returns not-found (no name/logo leak) for a suspended business', async () => {
    property.row = PROPERTY({ status: 'active', messaging_suspended: true, metadata: { web_shop_enabled: false } });
    await expect(PublicPropertyPage({ params: Promise.resolve({ id: 'prop-1' }) })).rejects.toThrow('NEXT_NOT_FOUND');
  });

  it('returns not-found for an inactive business', async () => {
    property.row = PROPERTY({ status: 'inactive', messaging_suspended: false, metadata: {} });
    await expect(PublicPropertyPage({ params: Promise.resolve({ id: 'prop-1' }) })).rejects.toThrow('NEXT_NOT_FOUND');
  });
});
