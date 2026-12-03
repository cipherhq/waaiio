/**
 * #596 Finance UI reconciliation tests.
 *
 * Validates:
 * 1. Query failure → degraded banner, not zeros; CSV disabled
 * 2. Multi-currency amounts never combined into single totals
 * 3. Country filter applied to payouts, payments, and category volume
 * 4. Payout metrics display record counts (no fake currency)
 * 5. Transfer method dropdown excludes flutterwave_transfer
 * 6. Dashboard CategoryPaymentValue renders per-currency correctly
 * 7. Settlement-state display: approved manual_bank shows Confirm Settlement
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';

// ── Hoisted mocks ──
const h = vi.hoisted(() => ({
  from: vi.fn(),
  getSession: vi.fn(),
  fetch: vi.fn(),
  role: { current: 'admin' },
}));
vi.mock('@/lib/supabase', () => ({
  adminDb: { from: h.from },
  supabase: { auth: { getSession: h.getSession } },
}));
vi.mock('@/components/AdminLayout', () => ({
  useAdminSession: () => ({ role: h.role.current, userId: 'finance-test-user' }),
}));
vi.mock('@/lib/countries', () => ({
  loadCountries: async () => {},
  getCountryCurrencyMap: () => ({ NG: 'NGN', US: 'USD' }),
  getCountryCurrencyDetailMap: () => ({}),
}));
vi.mock('@/lib/adminQuery', () => ({ adminQuery: vi.fn().mockResolvedValue({ data: [], count: 0 }) }));
vi.mock('@/components/Pagination', () => ({ Pagination: () => null }));
vi.mock('react-router', () => ({ useNavigate: () => vi.fn() }));

import Finance from '../pages/Finance';
import { CategoryPaymentValue } from '../pages/Dashboard';
import Payouts from '../pages/Payouts';

// ── Query plan helpers ──
const sourceNames = ['payments', 'platform_fees', 'business_payouts', 'refunds', 'businesses', 'subscriptions'];
type SourceResponse = { data: unknown[] | null; error: unknown };
const plan: Record<string, () => Promise<SourceResponse>> = {};
const selected: Record<string, string[]> = {};

const NG = 'business-ng';
const US = 'business-us';
const businesses = [
  { id: NG, category: 'retail', country_code: 'NG', subscription_tier: 'growth' },
  { id: US, category: 'healthcare', country_code: 'US', subscription_tier: 'growth' },
];
const payments = [
  { id: 'ng-1', amount: 100, currency: 'NGN', gateway: 'paystack', status: 'success', business_id: NG, created_at: '2026-09-20T10:00:00Z' },
  { id: 'us-1', amount: 20, currency: 'USD', gateway: 'stripe', status: 'success', business_id: US, created_at: '2026-10-04T10:00:00Z' },
];
const payouts = [
  { business_id: NG, net_amount: 900, platform_fee: 50, gateway_fee: 50, status: 'paid', created_at: '2026-09-25T10:00:00Z' },
  { business_id: US, net_amount: 18, platform_fee: 1, gateway_fee: 1, status: 'pending', created_at: '2026-10-05T10:00:00Z' },
];

function setSource(name: string, response: SourceResponse) {
  plan[name] = async () => response;
}
function buildQuery(table: string) {
  const query: any = {
    select: vi.fn((columns: string) => { (selected[table] ||= []).push(columns); return query; }),
    is: vi.fn(() => query),
    eq: vi.fn(() => query),
    then: (resolve: any, reject: any) => (plan[table] || (() => Promise.resolve({ data: [], error: null })))().then(resolve, reject),
  };
  return query;
}

beforeEach(() => {
  vi.clearAllMocks();
  h.role.current = 'admin';
  Object.keys(plan).forEach(k => delete plan[k]);
  Object.keys(selected).forEach(k => delete selected[k]);
  for (const table of sourceNames) setSource(table, { data: [], error: null });
  h.from.mockImplementation(buildQuery);
  h.getSession.mockResolvedValue({ data: { session: { access_token: 'fake-test-token' } } });
  h.fetch.mockResolvedValue(new Response(JSON.stringify({ payouts: [], total_pages: 1 }), { status: 200 }));
  vi.stubGlobal('fetch', h.fetch);
});

// ═══════════════════════════════════════════════════════════
// 1. Query failure → degraded state, not zeros
// ═══════════════════════════════════════════════════════════
describe('#596 Finance: query failure → degraded state', () => {
  it.each(sourceNames)('shows error banner on failed %s query', async table => {
    setSource(table, { data: null, error: { code: '42501', message: 'permission denied' } });
    render(<Finance />);
    expect(await screen.findByRole('alert')).toHaveTextContent('source queries failed');
    expect(screen.queryByText('Platform Fees Earned')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Export CSV' })).toBeDisabled();
  });

  it.each(sourceNames)('treats unexpected null without error as failure: %s', async table => {
    setSource(table, { data: null, error: null });
    render(<Finance />);
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByText('Platform Fees Earned')).not.toBeInTheDocument();
  });

  it('surfaces rejected network requests and retries successfully', async () => {
    plan.payments = async () => { throw new Error('network lost'); };
    render(<Finance />);
    expect(await screen.findByRole('alert')).toHaveTextContent('payments (network)');
    setSource('payments', { data: [], error: null });
    fireEvent.click(screen.getByRole('button', { name: 'Retry finance data' }));
    expect(await screen.findByText('Platform Fees Earned')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('renders true empty without degraded banner', async () => {
    render(<Finance />);
    expect(await screen.findByText('Platform Fees Earned')).toBeInTheDocument();
    expect(screen.getByText('No payment data')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Export CSV' })).toBeDisabled();
    expect(screen.getByText(/not complete or reconciled/)).toBeInTheDocument();
  });

  it('denies support roles before querying', () => {
    h.role.current = 'support';
    render(<Finance />);
    expect(screen.getByText('Access Restricted')).toBeInTheDocument();
    expect(h.from).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════
// 2. Multi-currency: never combined, always separated
// ═══════════════════════════════════════════════════════════
describe('#596 Finance: multi-currency separation', () => {
  it('requests real payout columns with amounts and the payout currency (M466, #1108)', async () => {
    setSource('business_payouts', { data: payouts, error: null });
    render(<Finance />);
    await screen.findByText('Platform Fees Earned');
    const cols = selected.business_payouts[0].split(',').map((s: string) => s.trim());
    expect(cols).toContain('business_id');
    expect(cols).toContain('net_amount');
    expect(cols).toContain('status');
    expect(cols).toContain('currency');
  });

  it('payout metric cards show business-inferred currency amounts', async () => {
    setSource('business_payouts', { data: payouts, error: null });
    setSource('businesses', { data: businesses, error: null });
    render(<Finance />);
    // Refund fix PR 5c: N10 replaces "Payouts Owed" (owed now from the one sum, not filtered by date).
    expect(await screen.findByText('Owed now (not filtered by date)')).toBeInTheDocument();
    expect(screen.queryByText('Payouts Owed')).not.toBeInTheDocument();
    expect(screen.getByText('Paid Out')).toBeInTheDocument();
    expect(screen.getByText('Outstanding Liability')).toBeInTheDocument();
  });

  it('separates NGN and USD in category volume, using count-based bar', async () => {
    setSource('payments', { data: payments, error: null });
    setSource('businesses', { data: businesses.map(b => ({ ...b, category: 'retail' })), error: null });
    render(<Finance />);
    const title = await screen.findByText('Payment Volume by Business Category');
    const card = title.parentElement!;
    expect(within(card).getByText('2 tx')).toBeInTheDocument();
    // Both currencies shown separately
    const amounts = within(card).getByText(/₦.*\$/);
    expect(amounts).toBeInTheDocument();
  });

  it('payouts use their recorded currency; only legacy rows fall back to the business country (#1108)', async () => {
    setSource('business_payouts', { data: [
      // A USD payout for a Nigerian business must show in USD, not the country's NGN.
      { business_id: NG, currency: 'USD', net_amount: 40, platform_fee: 1, gateway_fee: 1, status: 'paid', created_at: '2026-09-25T10:00:00Z' },
      // Legacy row with no recorded currency: business country (US → USD).
      { business_id: US, currency: null, net_amount: 18, platform_fee: 1, gateway_fee: 1, status: 'pending', created_at: '2026-10-05T10:00:00Z' },
    ], error: null });
    setSource('businesses', { data: businesses, error: null });
    render(<Finance />);
    const paidCard = (await screen.findByText('Paid Out')).parentElement!;
    expect(paidCard).toHaveTextContent('$40');
    expect(paidCard).not.toHaveTextContent('₦');
    expect(screen.getByText('Outstanding Liability').parentElement!).toHaveTextContent('$18');
    expect(screen.getByText('Payout Status Breakdown')).toBeInTheDocument();
  });
});

describe('Finance N10: owed now from the one sum (refund fix PR 5c)', () => {
  it('reads the owed summary once, shows owed now per currency, and the country filter does not change it', async () => {
    h.fetch.mockImplementation(async (url: string) => String(url).endsWith('/api/admin/payouts/owed-summary')
      ? new Response(JSON.stringify({ currencies: { NGN: { owed_now: 152000, owed_by_shops: 97000, shops: 2 } }, refused: [] }), { status: 200 })
      : new Response(JSON.stringify({ payouts: [], total_pages: 1 }), { status: 200 }));
    setSource('payments', { data: payments, error: null });
    setSource('businesses', { data: businesses, error: null });
    setSource('business_payouts', { data: payouts, error: null });
    render(<Finance />);
    const card = (await screen.findByText('Owed now (not filtered by date)')).parentElement!;
    await waitFor(() => expect(card).toHaveTextContent('152,000'));
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'US' } });
    expect(screen.getByText('Owed now (not filtered by date)').parentElement!).toHaveTextContent('152,000');
    expect(h.fetch.mock.calls.filter(([url]) => String(url).endsWith('/api/admin/payouts/owed-summary'))).toHaveLength(1);
  });
  it('a failed summary shows a dash and the read error, never a sum of payout rows', async () => {
    h.fetch.mockResolvedValue(new Response(JSON.stringify({ error: 'Failed to load the owed summary' }), { status: 500 }));
    setSource('business_payouts', { data: payouts, error: null });
    setSource('businesses', { data: businesses, error: null });
    render(<Finance />);
    const card = (await screen.findByText('Owed now (not filtered by date)')).parentElement!;
    await waitFor(() => expect(card).toHaveTextContent('—'));
    expect(await within(card).findByTestId('metric-notes')).toHaveTextContent('Failed to load the owed summary');
  });
  it('shops whose figures are refused are listed under N10 with N7 reason words, not counted', async () => {
    h.fetch.mockImplementation(async (url: string) => String(url).endsWith('/api/admin/payouts/owed-summary')
      ? new Response(JSON.stringify({ currencies: { NGN: { owed_now: 152000, owed_by_shops: 0, shops: 1 } },
        refused: [{ business_id: 'b9', name: 'Mama Put', currency: 'NGN', reason: 'currency_review' }, { business_id: 'b8', name: 'Suya Spot', currency: null, reason: 'old_records' }] }), { status: 200 })
      : new Response(JSON.stringify({ payouts: [], total_pages: 1 }), { status: 200 }));
    setSource('business_payouts', { data: payouts, error: null });
    setSource('businesses', { data: businesses, error: null });
    render(<Finance />);
    const card = (await screen.findByText('Owed now (not filtered by date)')).parentElement!;
    const notes = await within(card).findByTestId('metric-notes');
    expect(notes).toHaveTextContent('Mama Put, currency needs review');
    expect(notes).toHaveTextContent('Suya Spot, old records need checking');
    expect(card).toHaveTextContent('152,000');
  });
});

// ═══════════════════════════════════════════════════════════
// 3. Country + date filter applies to payouts
// ═══════════════════════════════════════════════════════════
describe('#596 Finance: filtering', () => {
  it('country filter applies to payout amounts and counts', async () => {
    setSource('payments', { data: payments, error: null });
    setSource('businesses', { data: businesses, error: null });
    setSource('business_payouts', { data: payouts, error: null });
    render(<Finance />);
    await screen.findByText('Platform Fees Earned');
    // Both countries visible initially
    expect(screen.getByText('Outstanding Liability')).toBeInTheDocument();
    expect(screen.getByText('Paid Out')).toBeInTheDocument();
    // Filter to US only — NG paid payout (₦900) disappears, only US pending ($18) remains
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'US' } });
    await waitFor(() => {
      const outstandingCard = screen.getByText('Outstanding Liability').parentElement!;
      // US has 1 pending payout ($18) — should show USD amount
      expect(within(outstandingCard).getByText(/\$18/)).toBeInTheDocument();
    });
  });

  it('date filter applies to category volume and monthly rollup', async () => {
    setSource('payments', { data: payments, error: null });
    setSource('businesses', { data: businesses, error: null });
    render(<Finance />);
    await screen.findByText('Payment Volume by Business Category');
    expect(screen.getByText('retail')).toBeInTheDocument();
    expect(screen.getByText('healthcare')).toBeInTheDocument();
    // Set date after all NG payments
    const dateInputs = document.querySelectorAll('input[type="date"]');
    fireEvent.change(dateInputs[0], { target: { value: '2026-10-06' } });
    await waitFor(() => expect(screen.queryByText('retail')).not.toBeInTheDocument());
    expect(screen.queryByText('healthcare')).not.toBeInTheDocument();
  });
});

// ═══════════════════════════════════════════════════════════
// 4. Dashboard CategoryPaymentValue component
// ═══════════════════════════════════════════════════════════
describe('#596 Dashboard: CategoryPaymentValue', () => {
  it('renders dash for all-zero amounts', () => {
    render(<CategoryPaymentValue amounts={{ NGN: 0, USD: 0 }} />);
    expect(screen.getByText('—')).toBeInTheDocument();
  });

  it('renders single currency', () => {
    render(<CategoryPaymentValue amounts={{ NGN: 100, USD: 0 }} />);
    expect(screen.getByText(/₦100/)).toBeInTheDocument();
    expect(screen.queryByText('—')).not.toBeInTheDocument();
  });

  it('renders multiple currencies separated, never summed', () => {
    const { container } = render(<CategoryPaymentValue amounts={{ NGN: 100, USD: 20 }} />);
    const text = container.textContent || '';
    expect(text).toContain('₦100');
    expect(text).toContain('$20');
    expect(text).not.toContain('120');
  });
});

// ═══════════════════════════════════════════════════════════
// 5. Payouts: transfer method dropdown
// ═══════════════════════════════════════════════════════════
describe('#596 Payouts: transfer method dropdown', () => {
  it('excludes flutterwave_transfer from approve dropdown', async () => {
    h.fetch.mockResolvedValue(new Response(JSON.stringify({
      payouts: [{
        id: 'pay-1', business_id: NG, business_name: 'Test Merchant', payout_account_id: null,
        period_start: '2026-10-01', period_end: '2026-10-08', gross_amount: 1000,
        platform_fee: 10, gateway_fee: 0, net_amount: 990, country_code: 'NG',
        status: 'pending', created_at: '2026-10-09T00:00:00Z',
      }],
      total_pages: 1,
    }), { status: 200 }));
    render(<Payouts />);
    expect(await screen.findByText('Test Merchant')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(screen.getAllByText('Approve Payout').length).toBeGreaterThanOrEqual(1);
    const options = Array.from(document.querySelectorAll('option')).map(o => o.value);
    expect(options).toContain('manual_bank');
    expect(options).toContain('paystack_transfer');
    expect(options).toContain('stripe_transfer');
    expect(options).not.toContain('flutterwave_transfer');
    expect(options).not.toContain('manual_cash');
  });
});

// ═══════════════════════════════════════════════════════════
// 6. Settlement-state display: Confirm Settlement button
// ═══════════════════════════════════════════════════════════
describe('#596 Payouts: settlement state display', () => {
  it('shows Confirm Settlement for approved manual_bank payouts', async () => {
    h.fetch.mockResolvedValue(new Response(JSON.stringify({
      payouts: [{
        id: 'pay-settle', business_id: NG, business_name: 'Settled Merchant',
        payout_account_id: 'acct-1',
        period_start: '2026-10-01', period_end: '2026-10-08', gross_amount: 5000,
        platform_fee: 50, gateway_fee: 0, net_amount: 4950, country_code: 'NG',
        status: 'approved', transfer_method: 'manual_bank',
        created_at: '2026-10-09T00:00:00Z',
      }],
      total_pages: 1,
    }), { status: 200 }));
    render(<Payouts />);
    expect(await screen.findByText('Settled Merchant')).toBeInTheDocument();
    expect(screen.getByText('Confirm Settlement')).toBeInTheDocument();
  });
});

// ═══════════════════════════════════════════════════════════
// 7. #682 Subscriptions query uses authoritative `plan` column
// ═══════════════════════════════════════════════════════════
describe('#682 Finance: subscriptions query selects plan column', () => {
  it('queries subscriptions with plan column, not tier', async () => {
    const subscriptions = [
      { id: 'sub-1', business_id: NG, plan: 'business', amount: 39999, currency: 'NGN', status: 'active', created_at: '2026-09-29T18:53:03Z' },
    ];
    setSource('subscriptions', { data: subscriptions, error: null });
    setSource('businesses', { data: businesses, error: null });
    render(<Finance />);
    await screen.findByText('Platform Fees Earned');
    // The captured select columns must contain 'plan', not 'tier'
    const cols = (selected.subscriptions?.[0] ?? '').split(',').map((s: string) => s.trim());
    expect(cols).toContain('plan');
    expect(cols).not.toContain('tier');
  });

  it('renders subscription MRR from plan field', async () => {
    const subscriptions = [
      { id: 'sub-1', business_id: NG, plan: 'business', amount: 39999, currency: 'NGN', status: 'active', created_at: '2026-09-29T18:53:03Z' },
      { id: 'sub-2', business_id: US, plan: 'growth', amount: 15000, currency: 'USD', status: 'active', created_at: '2026-10-01T10:00:00Z' },
    ];
    setSource('subscriptions', { data: subscriptions, error: null });
    setSource('businesses', { data: businesses, error: null });
    render(<Finance />);
    await screen.findByText('Platform Fees Earned');
    // MRR section renders when subscriptions have plan data — label is "Total MRR (Subscriptions)"
    expect(screen.getByText('Total MRR (Subscriptions)')).toBeInTheDocument();
    expect(screen.getByText('Active Paid Subscribers')).toBeInTheDocument();
  });

  it('counts only paid plans as paid subscribers and in ARPU (#1108)', async () => {
    // Staging shape: twelve active free plans (amount 0) and three paid Premium plans.
    const subscriptions = [
      ...Array.from({ length: 12 }, (_, i) => ({ id: `free-${i}`, business_id: NG, plan: 'free', amount: 0, currency: 'NGN', status: 'active', created_at: '2026-09-29T18:53:03Z' })),
      ...Array.from({ length: 3 }, (_, i) => ({ id: `paid-${i}`, business_id: NG, plan: 'business', amount: 39999, currency: 'NGN', status: 'active', created_at: '2026-09-29T18:53:03Z' })),
    ];
    setSource('subscriptions', { data: subscriptions, error: null });
    setSource('businesses', { data: businesses, error: null });
    render(<Finance />);
    const count = (await screen.findByText('Active Paid Subscribers')).parentElement!;
    expect(count).toHaveTextContent(/^Active Paid Subscribers3$/);
    // ARPU is 39,999 (paid plans only), not 8,000 (spread over all fifteen).
    expect(screen.getByText('Avg Revenue Per Subscriber').parentElement!).toHaveTextContent('39,999');
  });

  it('labels merchant-held fees as not deducted from payouts, not revenue (#1108)', async () => {
    setSource('businesses', { data: businesses, error: null });
    render(<Finance />);
    expect(await screen.findByText('Fees on merchant-held payments (not deducted from payouts)')).toBeInTheDocument();
    expect(screen.queryByText('Direct Transfer Revenue')).not.toBeInTheDocument();
  });

  it('subscription source failure still produces error banner', async () => {
    setSource('subscriptions', { data: null, error: { code: '42703', message: 'column "tier" does not exist' } });
    render(<Finance />);
    expect(await screen.findByRole('alert')).toHaveTextContent('source queries failed');
  });
});

describe('#762 Finance: refunded collections retain original gross', () => {
  function seed(status: string, refundAmount: number, refundDate = '2026-09-21T10:00:00Z', fee = 0) {
    setSource('businesses', { data: [businesses[0]], error: null });
    setSource('payments', { data: [{ ...payments[0], status }], error: null });
    setSource('refunds', { data: refundAmount ? [{ business_id: NG, amount: refundAmount, status: 'success', created_at: refundDate }] : [], error: null });
    setSource('platform_fees', { data: fee ? [{ business_id: NG, fee_total: fee, waived: false, refunded_at: null, is_direct_transfer: false, created_at: '2026-09-20T10:00:00Z' }] : [], error: null });
  }
  function monthCells(month: string) {
    return within(screen.getByText(month).closest('tr')!).getAllByRole('cell').map(c => c.textContent);
  }
  it.each([0, 3])('fully refunded collection contributes gross once and refund once with retained fee %s', async fee => {
    seed('refunded', 100, undefined, fee);
    render(<Finance />); await screen.findByText('Volume (NGN)');
    expect(screen.getByText('Volume (NGN)').parentElement).toHaveTextContent('₦100');
    expect(screen.getByText('Refunds (NGN)').parentElement).toHaveTextContent('₦100');
    expect(monthCells('Sep 2026')).toEqual(['Sep 2026', 'NGN', '1', '₦100', '₦100', '₦' + fee, fee ? '-₦3' : '₦0']);
    expect(screen.getByText('Payment Gateway Breakdown').parentElement).toHaveTextContent('1 payments');
    expect(screen.getByText('Payment Gateway Breakdown').parentElement).toHaveTextContent('₦100');
    expect(screen.getByText('Payment Volume by Business Category').parentElement).toHaveTextContent('1 tx');
    expect(screen.getByText('Payment Volume by Business Category').parentElement).toHaveTextContent('₦100');
    expect(screen.getByText('Businesses and Payment Volume by Country').parentElement).toHaveTextContent('₦100');
    expect(screen.getByText('Payment Status Breakdown').parentElement).toHaveTextContent('refunded');
    expect(screen.getByRole('button', { name: 'Export CSV' })).toBeDisabled();
    expect(screen.getByText(/not complete or reconciled/)).toBeInTheDocument();
  });
  it.each(['success', 'refunded'])('partial refund preserves full collection volume for %s status', async status => {
    seed(status, 25);
    render(<Finance />); await screen.findByText('Volume (NGN)');
    expect(monthCells('Sep 2026')).toEqual(['Sep 2026', 'NGN', '1', '₦100', '₦25', '₦0', '₦75']);
    expect(screen.getByText('Payment Status Breakdown').parentElement).toHaveTextContent(status);
  });
  it('excludes failed and pending amounts from every collection-volume view while preserving status buckets', async () => {
    seed('success', 0);
    setSource('payments', { data: [
      { ...payments[0], status: 'refunded' },
      { ...payments[0], id: 'failed', status: 'failed', amount: 900 },
      { ...payments[0], id: 'pending', status: 'pending', amount: 800 },
    ], error: null });
    render(<Finance />); await screen.findByText('Volume (NGN)');
    expect(screen.getByText('Volume (NGN)').parentElement).toHaveTextContent('₦100');
    expect(monthCells('Sep 2026')).toEqual(['Sep 2026', 'NGN', '1', '₦100', '—', '₦0', '₦100']);
    for (const title of ['Payment Gateway Breakdown', 'Payment Volume by Business Category', 'Businesses and Payment Volume by Country']) {
      expect(screen.getByText(title).parentElement).toHaveTextContent('₦100');
      expect(screen.getByText(title).parentElement).not.toHaveTextContent('₦900');
      expect(screen.getByText(title).parentElement).not.toHaveTextContent('₦800');
    }
    const buckets = screen.getByText('Payment Status Breakdown').parentElement!;
    expect(buckets).toHaveTextContent('refunded'); expect(buckets).toHaveTextContent('failed'); expect(buckets).toHaveTextContent('pending');
  });
  it('attributes original collection and later refund to their own months and respects date filtering', async () => {
    seed('refunded', 100, '2026-10-02T10:00:00Z');
    render(<Finance />); await screen.findByText('Volume (NGN)');
    expect(monthCells('Sep 2026')).toEqual(['Sep 2026', 'NGN', '1', '₦100', '—', '₦0', '₦100']);
    expect(monthCells('Oct 2026')).toEqual(['Oct 2026', 'NGN', '0', '₦0', '₦100', '₦0', '-₦100']);
    fireEvent.change(document.querySelectorAll('input[type="date"]')[0], { target: { value: '2026-10-01' } });
    expect(screen.queryByText('Sep 2026')).not.toBeInTheDocument();
    expect(monthCells('Oct 2026')).toEqual(['Oct 2026', 'NGN', '0', '₦0', '₦100', '₦0', '-₦100']);
  });
});
