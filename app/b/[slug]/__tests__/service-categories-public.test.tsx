// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const rows = vi.hoisted(() => [
  { id: 'hair-1', name: 'Haircut', category: 'Hair care', price: 1500 },
  { id: 'lash-1', name: 'Lash fill', category: 'Eye care', price: 2000 },
  { id: 'consult-1', name: 'Consultation', category: null, price: 0 },
]);
const selectedColumns = vi.hoisted(() => vi.fn());
vi.mock('@/lib/supabase/safe-view-query', () => ({ queryBusinessesPublic: async () => ({ data: {
  id: 'biz', name: 'Example salon', slug: 'salon', logo_url: null, description: null, address: null, operating_hours: null, country_code: 'NG',
}, error: null }) }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({
  from: () => {
    const query = {
      select: (columns: string) => { selectedColumns(columns); return query; },
      eq: () => query,
      order: async () => ({ data: rows.map(row => ({ ...row, deposit_amount: 0, duration_minutes: 30, metadata: {}, is_class: false, intake_form_id: null })), error: null }),
    };
    return query;
  },
  rpc: async () => ({ data: [], error: null }),
}) }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => ({ from: () => {
  const query = { select: () => query, eq: () => query, maybeSingle: async () => ({ data: null, error: null }) };
  return query;
} }) }));
vi.mock('@/lib/shop/public-shop', () => ({ loadPublicShop: async () => ({ kind: 'unavailable' }), SHOP_LINK_TEXT: 'Shop' }));
vi.mock('@/components/auth/PhoneInput', () => ({ PhoneInput: () => null }));
vi.mock('@/components/intake/IntakeFormView', () => ({ IntakeFormView: () => null }));

import PublicBookingPage from '../page';

afterEach(cleanup);

describe('public web booking service categories', () => {
  it.each(rows.map(row => row.name))('keeps %s directly available on the flat service picker', async name => {
    render(await PublicBookingPage({ params: Promise.resolve({ slug: 'salon' }) }));
    expect(screen.getByRole('heading', { name: 'Choose a service' })).toBeTruthy();
    for (const row of rows) expect(screen.getByRole('button', { name: new RegExp(row.name) })).toBeTruthy();
    expect(screen.queryByText('Hair care')).toBeNull();
    expect(screen.queryByText('Eye care')).toBeNull();
    expect(selectedColumns.mock.calls.at(-1)?.[0]).not.toContain('category');
    fireEvent.click(screen.getByRole('button', { name: new RegExp(name) }));
    expect(screen.getByRole('heading', { name: 'Pick a date' })).toBeTruthy();
    expect(screen.getByText(new RegExp(`${name} · 30 min`))).toBeTruthy();
  });
});
