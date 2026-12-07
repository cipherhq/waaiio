/**
 * #1108 follow-up: reseller amounts are stored in major units and shown in their
 * own currency. Totals are per currency and never summed across currencies.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import Financials from '../pages/ResellerFinancials';
import Payouts from '../pages/ResellerPayouts';

const m = vi.hoisted(() => ({ read: vi.fn(), fetch: vi.fn() }));
vi.mock('@/components/AdminLayout', () => ({ useAdminSession: () => ({ role: 'admin' }) }));
vi.mock('@/lib/supabase', () => ({
  supabase: { auth: { getSession: async () => ({ data: { session: { access_token: 't' } }, error: null }) } },
  adminDb: { from: (table: string) => {
    let columns = '';
    const query = {
      select: (value: string) => { columns = value; return query; },
      in: () => query, eq: () => query, gte: () => query, lt: () => query, order: () => query,
      then: (resolve: (v: unknown) => void, reject: (e: unknown) => void) =>
        Promise.resolve().then(() => m.read(table, columns)).then(resolve, reject),
    };
    return query;
  } },
}));

const text = (value: string) => (_: string, el: Element | null) => el?.textContent === value && el.children.length === 0;

describe('Reseller Financials', () => {
  beforeEach(() => {
    m.read.mockImplementation((table: string) => {
      if (table === 'resellers') return { data: [{ id: 'a', company_name: 'Alpha', status: 'active', tier: 'starter', commission_percentage: 10 }], error: null };
      if (table === 'businesses') return { data: [], error: null };
      if (table === 'reseller_payouts') return { data: [{ reseller_id: 'a', net_amount: 0.1, currency: 'USD' }], error: null };
      return { data: [
        { reseller_id: 'a', transaction_amount: 500000, reseller_commission: 1500, payments: { currency: 'NGN' } },
        { reseller_id: 'a', transaction_amount: 100, reseller_commission: 0.3, payments: { currency: 'USD' } },
      ], error: null };
    });
  });
  afterEach(cleanup);

  it('shows major units per currency and never adds naira to dollars', async () => {
    render(<Financials />);
    await screen.findByText('Alpha');
    // Revenue: ₦500,000 and $100 (old code showed $5,001.00 as one USD number)
    expect(screen.getAllByText(text('₦500,000 · $100')).length).toBeGreaterThan(0);
    // Earned: ₦1,500 and $0.30; owed: USD 0.30 - 0.10 paid = $0.20, naira untouched
    expect(screen.getAllByText(text('₦1,500 · $0.30')).length).toBeGreaterThan(0);
    expect(screen.getAllByText(text('$0.10')).length).toBeGreaterThan(0);
    expect(screen.getAllByText(text('₦1,500 · $0.20')).length).toBeGreaterThan(0);
    expect(screen.queryByText(/1,500\.30|15\.00/)).not.toBeInTheDocument();
  });
});

describe('Reseller Payouts', () => {
  const payout = (id: string, currency: string, net: number, status: string) => ({
    id, reseller_id: 'r1', company_name: `Co-${id}`, period_start: '2026-01-01', period_end: '2026-02-01',
    gross_commission: net, holdback: 0, deductions: 0, net_amount: net, currency, status,
    notes: null, created_at: '2026-02-01', approved_by: null, paid_at: null,
  });
  let fees: unknown[] = [];
  beforeEach(() => {
    vi.stubGlobal('fetch', m.fetch);
    m.fetch.mockImplementation(async () => new Response(JSON.stringify({ payouts: [
      payout('p1', 'NGN', 1500, 'pending'), payout('p2', 'USD', 12.5, 'pending'),
    ] })));
    m.read.mockImplementation((table: string) => table === 'resellers'
      ? { data: [{ id: 'r1', company_name: 'Alpha', commission_percentage: 10, created_at: '2020-01-01' }], error: null }
      : { data: fees, error: null });
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  async function preview() {
    render(<Payouts />);
    await screen.findByText('Co-p1');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Generate Payout' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Generate Payout' }));
    fireEvent.change(screen.getByLabelText('Reseller'), { target: { value: 'r1' } });
    fireEvent.change(screen.getByLabelText('Period Start'), { target: { value: '2026-01-01' } });
    fireEvent.change(screen.getByLabelText('Period End'), { target: { value: '2026-02-01' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview Commission (estimate)' }));
    await screen.findByText('Preview only — server calculates final amounts');
  }

  it('rows use their own currency in major units; pending total is per currency', async () => {
    fees = [];
    render(<Payouts />);
    await screen.findByText('Co-p1');
    expect(screen.getAllByText(text('₦1,500')).length).toBeGreaterThan(0);
    expect(screen.getAllByText(text('$12.50')).length).toBeGreaterThan(0);
    expect(screen.getAllByText(text('₦1,500 · $12.50')).length).toBeGreaterThan(0);
  });

  it('single-currency preview estimates in that currency', async () => {
    fees = [{ reseller_commission: 1000, payments: { currency: 'NGN' } }, { reseller_commission: 500.5, payments: { currency: 'NGN' } }];
    await preview();
    expect(screen.getAllByText(text('₦1,500.50')).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: /Create Payout \(est\. ₦/ })).toBeInTheDocument();
  });

  it.each([
    ['NGN and USD', [{ reseller_commission: 1000, payments: { currency: 'NGN' } }, { reseller_commission: 2, payments: { currency: 'USD' } }]],
    ['unknown currency', [{ reseller_commission: 1000, payments: null }]],
  ])('%s in one period: shown per currency, payout cannot be created', async (_label, rows) => {
    fees = rows;
    await preview();
    expect(screen.getByRole('alert')).toHaveTextContent('more than one currency');
    expect(screen.getByRole('button', { name: /Create Payout/ })).toBeDisabled();
  });
});
