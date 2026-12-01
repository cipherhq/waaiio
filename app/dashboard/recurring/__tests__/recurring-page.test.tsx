// @vitest-environment jsdom
/** The merchant recurring page still lists its plans with a read-only session and shows the same buttons. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { createRecurringStore } from '@/lib/__tests__/helpers/recurring-store';

const f = vi.hoisted(() => ({ store: null as any }));
vi.mock('@/components/dashboard/DashboardProvider', () => ({
  useBusiness: () => ({ id: 'biz-1', country_code: 'NG' }), useRequireCapability: () => true,
}));
vi.mock('@/components/dashboard/PageHelp', () => ({ PageHelp: () => null }));
vi.mock('@/lib/supabase/client', () => ({ createClient: () => f.store.session }));
import RecurringDashboardPage from '../page';

const row = (id: string, status: string) => ({
  id, business_id: 'biz-1', status, customer_name: `Customer ${id}`, customer_phone: '+234', amount: 50, currency: 'NGN',
  frequency: 'monthly', service_id: null, created_at: '2026-11-01T00:00:00Z', updated_at: null, next_charge_at: null,
  last_charged_at: null, charge_count: 0, total_charged: 0, card_last_four: '4242', card_brand: 'visa',
});
beforeEach(() => {
  f.store = createRecurringStore([row('a', 'active'), row('p', 'paused'), row('c', 'cancelled'), row('d', 'past_due'), { ...row('z', 'active'), business_id: 'biz-2' }]);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('lists every plan and offers the same buttons as before', async () => {
  render(<RecurringDashboardPage />);
  const buttonsFor = async (name: string) => {
    const tr = (await screen.findByText(name)).closest('tr')!;
    return within(tr).queryAllByRole('button').map(b => b.textContent);
  };
  expect(await buttonsFor('Customer a')).toEqual(['Pause', 'Cancel']);
  expect(await buttonsFor('Customer p')).toEqual(['Resume', 'Cancel']);
  expect(await buttonsFor('Customer c')).toEqual([]);
  expect(await buttonsFor('Customer d')).toEqual([]);
  expect(screen.queryByText('Customer z')).toBeNull();
  expect(f.store.state.writes).toEqual([]);
});

it('shows the merchant the refusal when the plan changed since the page loaded', async () => {
  const message = 'This recurring payment is cancelled, so it cannot be resumed.';
  const alert = vi.fn();
  vi.stubGlobal('alert', alert);
  const fetchMock = vi.fn(async () => ({ ok: false, json: async () => ({ error: message }) }));
  vi.stubGlobal('fetch', fetchMock);
  render(<RecurringDashboardPage />);
  fireEvent.click(await screen.findByText('Resume'));
  await waitFor(() => expect(alert).toHaveBeenCalledWith(message));
  expect(fetchMock).toHaveBeenCalledWith('/api/recurring/manage', expect.objectContaining({ body: JSON.stringify({ subscriptionId: 'p', action: 'resume' }) }));
});
