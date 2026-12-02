// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Owner 2026-11-28: special requests are asked only for table and section
// reservations; the Settings switch says so and starts OFF when never saved,
// matching what the bot does.
const writes = vi.hoisted(() => [] as Array<{ table: string; payload: any }>);
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    from: (table: string) => {
      const chain: Record<string, any> = {};
      for (const key of ['select', 'eq', 'neq', 'order', 'limit']) chain[key] = () => chain;
      chain.maybeSingle = () => Promise.resolve({ data: null, error: null });
      chain.update = (payload: unknown) => { writes.push({ table, payload }); return chain; };
      chain.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(resolve);
      return chain;
    },
  }),
}));
vi.mock('@/hooks/useCategoryConfig', () => ({ useCategoryConfig: () => ({ labels: { personLabel: 'guest', entityNamePlural: 'bookings' } }) }));
vi.mock('@/components/auth/PhoneInput', () => ({ PhoneInput: () => null }));
vi.mock('@/components/ui/PlacesAutocomplete', () => ({ default: () => null }));
vi.mock('next/image', () => ({ default: () => null }));

import { BusinessTab } from '@/app/dashboard/settings/tabs/BusinessTab';

// Booking settings are saved through /api/business/metadata (only their own keys).
function recordMetadataSaves() {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: { body: string }) => {
    if (url === '/api/business/metadata') writes.push({ table: 'businesses', payload: { metadata: JSON.parse(init.body).set } });
    return { ok: true, json: async () => ({ saved: true }) };
  }));
}
beforeEach(() => { writes.length = 0; recordMetadataSaves(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function renderTab(metadata: Record<string, unknown>) {
  const props = {
    business: { id: 'business-1', name: 'Citadel', slug: 'citadel', bot_code: 'CITADEL', status: 'active', address: '', city: '', phone: '', email: '', description: '', subscription_tier: 'growth', category: 'restaurant', flow_type: 'scheduling', metadata },
    capabilities: ['scheduling'], country: 'NG', curr: 'NGN', saving: false, saved: false,
    setSaving: vi.fn(), setSaved: vi.fn(), openSections: ['booking'], toggleSection: vi.fn(),
  } as unknown as React.ComponentProps<typeof BusinessTab>;
  render(<BusinessTab {...props} />);
  return screen.getByRole('switch', { name: 'Special Requests' });
}

describe('Settings: Special Requests switch', () => {
  it('says it is asked only for table and section reservations', () => {
    renderTab({});
    expect(screen.getByText(/Asked only for table and section reservations/)).toBeTruthy();
  });

  it('starts OFF when never saved (the bot does not ask then)', () => {
    const sw = renderTab({});
    expect(sw.getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByText('Custom Options')).toBeNull();
  });

  it('shows ON when switched on, and OFF when switched off', () => {
    expect(renderTab({ special_requests_enabled: true }).getAttribute('aria-checked')).toBe('true');
    cleanup();
    expect(renderTab({ special_requests_enabled: false }).getAttribute('aria-checked')).toBe('false');
  });

  it('shows ON for the older require flag, unless switched off', () => {
    expect(renderTab({ require_special_requests: true }).getAttribute('aria-checked')).toBe('true');
    cleanup();
    expect(renderTab({ require_special_requests: true, special_requests_enabled: false }).getAttribute('aria-checked')).toBe('false');
  });

  it('saving without touching the switch keeps it off', async () => {
    renderTab({});
    fireEvent.click(screen.getByRole('button', { name: 'Save Booking Settings' }));
    await waitFor(() => expect(writes.length).toBe(1));
    expect(writes[0].payload.metadata.special_requests_enabled).toBe(false);
  });

  it('turning it on and saving stores it on', async () => {
    const sw = renderTab({});
    fireEvent.click(sw);
    expect(sw.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Save Booking Settings' }));
    await waitFor(() => expect(writes.length).toBe(1));
    expect(writes[0].payload.metadata.special_requests_enabled).toBe(true);
  });
});
