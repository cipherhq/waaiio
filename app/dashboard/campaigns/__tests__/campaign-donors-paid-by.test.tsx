// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';

// Owner 2026-12-06, option A: the shop's donor list says how each donation was paid.
const s = vi.hoisted(() => ({ donationSelect: '' }));
const CAMPAIGN = {
  id: 'camp-1', title: 'Roof Fund', description: null, goal_amount: 100000, raised_amount: 10000, currency: 'NGN',
  start_date: null, end_date: null, status: 'active', donor_count: 3, min_donation: null, max_donation: null,
  allow_after_end_date: true, allow_after_goal_met: true, created_at: '2026-12-01T00:00:00Z',
};
const DONATIONS = [
  { id: 'd1', donor_name: 'Transfer Donor', donor_phone: '+2348000000001', amount: 5000, currency: 'NGN', status: 'success', reference_code: 'TRF-1', created_at: '2026-12-06T00:00:00Z', payment: { payment_method: 'bank_transfer', gateway: 'direct' } },
  { id: 'd2', donor_name: 'Online Donor', donor_phone: '+2348000000002', amount: 5000, currency: 'NGN', status: 'success', reference_code: 'DON-2', created_at: '2026-12-05T00:00:00Z', payment: { payment_method: null, gateway: 'paystack' } },
  { id: 'd3', donor_name: 'Unlinked Donor', donor_phone: '+2348000000003', amount: 1000, currency: 'NGN', status: 'pending', reference_code: 'DON-3', created_at: '2026-12-04T00:00:00Z', payment: null },
];

vi.mock('@/components/dashboard/DashboardProvider', () => ({ useBusiness: () => ({ id: 'biz-1', country_code: 'NG', name: 'Shop' }) }));
vi.mock('@/components/dashboard/PageHelp', () => ({ PageHelp: () => null }));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    from: (table: string) => {
      const data = table === 'campaigns' ? [CAMPAIGN] : table === 'campaign_donations' ? DONATIONS : [];
      const q: Record<string, unknown> = {};
      for (const m of ['eq', 'is', 'order', 'limit', 'in', 'neq']) q[m] = () => q;
      q.select = (cols: string) => { if (table === 'campaign_donations') s.donationSelect = cols; return q; };
      q.then = (res: (v: unknown) => unknown) => Promise.resolve({ data, error: null }).then(res);
      return q;
    },
  }),
}));
import CampaignsPage from '../page';

afterEach(cleanup);

it('shows "Paid by" for each donor: Bank transfer, Online payment, or — without a payment', async () => {
  render(<CampaignsPage />);
  fireEvent.click(await screen.findByText('Roof Fund'));
  await screen.findByText('Transfer Donor');
  expect(s.donationSelect).toContain('payment:payments(payment_method, gateway)');
  expect(screen.getByRole('columnheader', { name: /Paid by/ })).toBeTruthy();
  const row = (name: string) => within(screen.getByText(name).closest('tr') as HTMLElement);
  expect(row('Transfer Donor').getAllByText(/Bank transfer/).length).toBeGreaterThan(0);
  expect(row('Online Donor').getAllByText(/Online payment/).length).toBeGreaterThan(0);
  expect(row('Unlinked Donor').getAllByText(/—/).length).toBeGreaterThan(0);
});
