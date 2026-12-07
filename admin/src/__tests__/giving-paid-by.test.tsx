import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';

// Owner 2026-12-06, option A: every donation says how it was paid.
const mocks = vi.hoisted(() => ({ records: [] as unknown[], csv: [] as Array<{ rows: Array<Record<string, unknown>>; name: string }> }));
vi.mock('@/lib/supabase', () => ({ supabase: {}, adminDb: {} }));
vi.mock('@/lib/adminApi', async () => {
  const actual = await vi.importActual<typeof import('@/lib/adminApi')>('@/lib/adminApi');
  return { ...actual, adminApiGet: async () => new Response(JSON.stringify({ records: mocks.records }), { status: 200 }) };
});
vi.mock('@/lib/csv', () => ({ downloadCSV: (rows: Array<Record<string, unknown>>, name: string) => { mocks.csv.push({ rows, name }); } }));
import Giving from '../pages/Giving';

const base = {
  source: 'crowdfunding', business_id: 'b', business_name: 'Roof Org', business_category: 'ngo', country_code: 'NG', currency: 'NGN',
  giver_id: null, giver_email: null, giver_phone: '1', purpose: 'Roof Fund', amount: 5000, refunded_amount: 0, status: 'success',
  reference_code: null, notes: null, gateway_ref: null, created_at: '2026-12-06T00:00:00Z',
};

beforeEach(() => {
  mocks.csv = [];
  mocks.records = [
    { ...base, id: 'd1', giver_name: 'Transfer Donor', payment_method: 'bank_transfer', gateway: 'direct' },
    { ...base, id: 'd2', giver_name: 'Online Donor', payment_method: null, gateway: 'paystack' },
    { ...base, id: 'd3', giver_name: 'Unlinked Donor', payment_method: null, gateway: null, status: 'pending' },
    { ...base, id: 'd4', giver_name: 'Paystack Transfer Donor', payment_method: 'bank_transfer', gateway: 'paystack' },
  ];
});
afterEach(cleanup);

it('lists "Paid by" for every donation and exports it', async () => {
  render(<Giving />);
  await screen.findByText('Transfer Donor');
  expect(screen.getByRole('columnheader', { name: /Paid by/ })).toBeInTheDocument();
  const label = (name: string) => within(screen.getByText(name).closest('tr') as HTMLElement);
  expect(label('Transfer Donor').getByText('Bank transfer')).toBeInTheDocument();
  expect(label('Online Donor').getByText('Online payment')).toBeInTheDocument();
  expect(label('Unlinked Donor').getByText('—')).toBeInTheDocument();
  expect(label('Paystack Transfer Donor').getByText('Online payment')).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
  const byGiver = Object.fromEntries(mocks.csv[0].rows.map(r => [r.giver, r.paid_by]));
  expect(byGiver).toEqual({ 'Transfer Donor': 'Bank transfer', 'Online Donor': 'Online payment', 'Unlinked Donor': '—', 'Paystack Transfer Donor': 'Online payment' });
});
