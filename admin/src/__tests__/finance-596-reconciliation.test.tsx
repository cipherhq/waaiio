/**
 * #596 Finance UI reconciliation tests; item 2 PR-2 (SF-1): the Finance page's
 * money comes from GET /api/admin/finance (M594), one server sum per the
 * money's own currency. Shop and plan counts still come from the businesses
 * and subscriptions reads.
 *
 * Validates:
 * 1. A failed or malformed read → degraded banner, not zeros; CSV disabled
 * 2. Money only from the route (no payments, fees, payouts or refunds reads);
 *    currencies never combined; "Currency not recorded" shown as such
 * 3. Default window (last 12 months), date and country filters drive the route;
 *    owed now is read once and never filtered
 * 4. Honest labels (reviewer P2s): Outstanding, Provider refunds, monthly
 *    gross − refunds − fees with its month rule
 * 4b. PR-2 reviewer P2s: filters stay on the error screen, a start date after
 *    the end date is stopped before any request, a date that cannot be read
 *    shows the error, a newer answer wins a race, every month is shown, an
 *    empty card shows "—", labelled inputs and an announced "Updating…"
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

import Finance, { defaultDateFrom, financeQuery } from '../pages/Finance';
import { CategoryPaymentValue } from '../pages/Dashboard';
import Payouts from '../pages/Payouts';

// ── Sources: businesses and subscriptions are table reads; money is the route ──
const sourceNames = ['businesses', 'subscriptions'];
type SourceResponse = { data: unknown[] | null; error: unknown };
const plan: Record<string, () => Promise<SourceResponse>> = {};
const selected: Record<string, string[]> = {};

const NG = 'business-ng';
const US = 'business-us';
const businesses = [
  { id: NG, category: 'retail', country_code: 'NG', subscription_tier: 'growth' },
  { id: US, category: 'healthcare', country_code: 'US', subscription_tier: 'growth' },
];

/** The route's answer (major units). */
const FIGURES = {
  currencies: [
    { currency: 'NGN', fees: 30, reseller_share: 0, plans: 0, customer_payments: 75, fees_direct: 10, fees_gateway: 20, provider_fees: 2, gross: 100, payments: 1, refunded_on_payments: 25, refunds: 25 },
    { currency: 'USD', fees: 1, reseller_share: 0, plans: 0, customer_payments: 20, fees_direct: 0, fees_gateway: 1, provider_fees: 0, gross: 20, payments: 1, refunded_on_payments: 0, refunds: 0 },
    { currency: null, fees: 0, reseller_share: 0, plans: 0, customer_payments: 7, fees_direct: 0, fees_gateway: 0, provider_fees: 0, gross: 7, payments: 1, refunded_on_payments: 0, refunds: 0 },
  ],
  payouts: [{ currency: 'USD', paid_out: 40, outstanding: 18 }, { currency: 'NGN', paid_out: 900, outstanding: 0 }],
  months: [
    { month: '2026-10-01', currency: 'NGN', transactions: 0, gross: 0, refunds: 25, fees: 0 },
    { month: '2026-09-01', currency: 'NGN', transactions: 1, gross: 100, refunds: 0, fees: 3 },
    { month: '2026-09-01', currency: null, transactions: 1, gross: 7, refunds: 0, fees: 0 },
  ],
  payment_status: [
    { status: 'success', currency: 'NGN', count: 1, amount: 100 },
    { status: 'failed', currency: 'NGN', count: 2, amount: 900 },
  ],
  payout_status: [{ status: 'paid', currency: 'USD', count: 1, amount: 40 }, { status: 'pending', currency: 'USD', count: 1, amount: 18 }],
  gateways: [{ gateway: 'paystack', currency: 'NGN', count: 1, amount: 100 }, { gateway: 'stripe', currency: 'USD', count: 1, amount: 20 }],
  categories: [{ category: 'retail', currency: 'NGN', count: 1, amount: 100 }, { category: 'retail', currency: 'USD', count: 1, amount: 20 }],
  countries: [{ country: 'NG', currency: 'NGN', count: 1, amount: 100 }, { country: 'US', currency: 'USD', count: 1, amount: 20 }],
};
const money = { status: 200, body: FIGURES as unknown, reject: false };
const financeUrls = () => h.fetch.mock.calls.map(([u]) => String(u)).filter(u => u.includes('/api/admin/finance?')).map(u => new URL(u, 'https://x.test'));
let owed: unknown = { currencies: {}, refused: [] };
let owedStatus = 200;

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
  money.status = 200; money.body = FIGURES; money.reject = false;
  owed = { currencies: {}, refused: [] }; owedStatus = 200;
  h.from.mockImplementation(buildQuery);
  h.getSession.mockResolvedValue({ data: { session: { access_token: 'fake-test-token' } } });
  h.fetch.mockImplementation(async (url: string) => {
    const u = String(url);
    if (u.endsWith('/api/admin/payouts/owed-summary')) return new Response(JSON.stringify(owed), { status: owedStatus });
    if (u.includes('/api/admin/finance?')) {
      if (money.reject) throw new Error('network lost');
      return new Response(JSON.stringify(money.body), { status: money.status });
    }
    return new Response(JSON.stringify({ payouts: [], total_pages: 1 }), { status: 200 });
  });
  vi.stubGlobal('fetch', h.fetch);
});

const card = (label: string) => screen.getByText(label).parentElement!;
function monthCells(month: string, currency = 'NGN') {
  const row = screen.getAllByText(month).map(c => c.closest('tr')!).find(r => within(r).queryByText(currency))!;
  return within(row).getAllByRole('cell').map(c => c.textContent);
}

// ═══════════════════════════════════════════════════════════
// 1. A failed read → degraded state, not zeros
// ═══════════════════════════════════════════════════════════
describe('#596 Finance: a failed read → degraded state', () => {
  it.each([['an error answer', () => { money.status = 503; money.body = { error: 'Unable to load finance figures. Please retry.' }; }],
    ['a malformed answer', () => { money.body = { currencies: [] }; }]])('the route: %s shows the banner, never zeros', async (_n, set) => {
    set();
    render(<Finance />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed sources: finance figures');
    expect(screen.queryByText('Platform Fees Earned')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Export CSV' })).toBeDisabled();
  });

  it.each(sourceNames)('shows error banner on failed %s query', async table => {
    setSource(table, { data: null, error: { code: '42501', message: 'permission denied' } });
    render(<Finance />);
    expect(await screen.findByRole('alert')).toHaveTextContent('source queries failed');
    expect(screen.queryByText('Platform Fees Earned')).not.toBeInTheDocument();
  });

  it('surfaces a network failure and retries successfully', async () => {
    money.reject = true;
    render(<Finance />);
    expect(await screen.findByRole('alert')).toHaveTextContent('finance figures (network)');
    money.reject = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry finance data' }));
    expect(await screen.findByText('Platform Fees Earned')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('renders true empty without degraded banner', async () => {
    money.body = Object.fromEntries(Object.keys(FIGURES).map(k => [k, []]));
    render(<Finance />);
    expect(await screen.findByText('Platform Fees Earned')).toBeInTheDocument();
    expect(screen.getByText('No payment data')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Export CSV' })).toBeDisabled();
  });

  it('denies support roles before reading anything', () => {
    h.role.current = 'support';
    render(<Finance />);
    expect(screen.getByText('Access Restricted')).toBeInTheDocument();
    expect(h.from).not.toHaveBeenCalled();
    expect(financeUrls()).toHaveLength(0);
  });
});

// ═══════════════════════════════════════════════════════════
// 2. Money only from the route; currencies never combined
// ═══════════════════════════════════════════════════════════
describe('Finance SF-1: money from the one server sum (M594)', () => {
  it('reads no payment, fee, payout or refund table: only businesses and subscriptions', async () => {
    render(<Finance />);
    await screen.findByText('Platform Fees Earned');
    expect([...new Set(h.from.mock.calls.map(([t]) => t))].sort()).toEqual(['businesses', 'subscriptions']);
    expect(financeUrls()).toHaveLength(1);
  });

  it('each figure in its own currency; "Currency not recorded" shown as such; never summed', async () => {
    render(<Finance />);
    expect(await screen.findByText('Volume (NGN)')).toBeInTheDocument();
    expect(card('Volume (USD)')).toHaveTextContent('$20');
    expect(card('Volume (Currency not recorded)')).toHaveTextContent('7 (Currency not recorded)');
    expect(card('Platform Fees Earned')).toHaveTextContent('₦30');
    expect(card('Platform Fees Earned')).toHaveTextContent('$1');
    expect(card('Platform Fees Earned')).not.toHaveTextContent('31');
    expect(card('Fees on merchant-held payments (not deducted from payouts)')).toHaveTextContent('₦10');
    expect(card('Gateway Revenue')).toHaveTextContent('₦20');
    expect(card('Paid Out')).toHaveTextContent('$40');
    expect(card('Paid Out')).toHaveTextContent('₦900');
    expect(card('Outstanding (pending, approved or being sent)')).toHaveTextContent('$18');
    expect(card('Outstanding (pending, approved or being sent)')).not.toHaveTextContent('₦');
  });

  it('status, gateway, category and country sections from the route', async () => {
    setSource('businesses', { data: businesses, error: null });
    render(<Finance />);
    await screen.findByText('Payment Status Breakdown');
    expect(card('Payment Status Breakdown')).toHaveTextContent('failed');
    expect(card('Payment Status Breakdown')).toHaveTextContent('₦900');
    expect(card('Payout Status Breakdown')).toHaveTextContent('pending');
    expect(card('Payment Gateway Breakdown')).toHaveTextContent('1 payments');
    const category = card('Payment Volume by Business Category');
    expect(within(category).getByText('2 tx')).toBeInTheDocument();
    expect(within(category).getByText(/₦100.*\$20/)).toBeInTheDocument();
    expect(card('Businesses and Payment Volume by Country')).toHaveTextContent('₦100');
    expect(card('Businesses and Payment Volume by Country')).toHaveTextContent('$20');
  });
});

// ═══════════════════════════════════════════════════════════
// 3. Default window, date and country filters drive the route
// ═══════════════════════════════════════════════════════════
describe('Finance SF-1: filters drive the route', () => {
  it('opens on the last 12 months on the viewer\'s clock (reviewer P2)', async () => {
    render(<Finance />);
    await screen.findByText('Platform Fees Earned');
    const [u] = financeUrls();
    expect(u.searchParams.get('from')).toBe(new Date(`${defaultDateFrom()}T00:00:00`).toISOString());
    expect(u.searchParams.get('to')).toBeNull();
    expect(u.searchParams.get('tz')).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect(u.searchParams.get('country')).toBeNull();
    expect(defaultDateFrom(new Date(2026, 11, 8))).toBe('2026-01-01');
    expect(defaultDateFrom(new Date(2026, 0, 31))).toBe('2025-02-01');
  });

  it('dates are whole local days [from, day after to); Clear all reads all time', async () => {
    render(<Finance />);
    await screen.findByText('Platform Fees Earned');
    const [from, to] = document.querySelectorAll('input[type="date"]');
    fireEvent.change(from, { target: { value: '2026-09-01' } });
    fireEvent.change(to, { target: { value: '2026-09-30' } });
    await waitFor(() => expect(financeUrls().at(-1)!.searchParams.get('to')).toBe(new Date('2026-10-01T00:00:00').toISOString()));
    expect(financeUrls().at(-1)!.searchParams.get('from')).toBe(new Date('2026-09-01T00:00:00').toISOString());
    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }));
    await waitFor(() => expect(financeUrls().at(-1)!.searchParams.has('from')).toBe(false));
    expect(financeUrls().at(-1)!.searchParams.has('to')).toBe(false);
  });

  it('the country filter is sent as shops of that country; owed now is read once and not filtered', async () => {
    owed = { currencies: { NGN: { owed_now: 152000, owed_by_shops: 97000, shops: 2 } }, refused: [] };
    setSource('businesses', { data: businesses, error: null });
    render(<Finance />);
    await waitFor(() => expect(card('Owed now (not filtered by date)')).toHaveTextContent('152,000'));
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'US' } });
    await waitFor(() => expect(financeUrls().at(-1)!.searchParams.get('country')).toBe('US'));
    expect(card('Owed now (not filtered by date)')).toHaveTextContent('152,000');
    expect(h.fetch.mock.calls.filter(([url]) => String(url).endsWith('/api/admin/payouts/owed-summary'))).toHaveLength(1);
  });

  it('financeQuery: no dates, no country', () => {
    const u = new URL(financeQuery('', '', 'all'), 'https://x.test');
    expect([...u.searchParams.keys()]).toEqual(['tz']);
  });
});

// ═══════════════════════════════════════════════════════════
// 4. Honest labels (PR-1 reviewer P2s)
// ═══════════════════════════════════════════════════════════
describe('Finance: honest labels (PR-1 reviewer P2s)', () => {
  it('Outstanding names its statuses; the old "Outstanding Liability" and client-rows notices are gone', async () => {
    render(<Finance />);
    expect(await screen.findByText('Outstanding (pending, approved or being sent)')).toBeInTheDocument();
    expect(screen.queryByText('Outstanding Liability')).not.toBeInTheDocument();
    expect(screen.queryByText(/client-loaded/)).not.toBeInTheDocument();
    expect(screen.getByText(/Every figure is in the money's own currency/)).toBeInTheDocument();
  });

  it('refunds are provider refunds, with the note that shop- or admin-settled ones are not included', async () => {
    render(<Finance />);
    expect(card(await screen.findByText('Provider refunds (NGN)').then(e => e.textContent!))).toHaveTextContent('₦25');
    expect(screen.getByText('Refunds settled by the shop or by an admin are not included.')).toBeInTheDocument();
    expect(screen.queryByText('Refunds (NGN)')).not.toBeInTheDocument();
  });

  it('Waaiio Delivery refunds are their own card, never inside the provider refunds (M609, X8 = B)', async () => {
    money.body = { ...FIGURES, waaiio_delivery_refunds: [{ currency: 'NGN', count: 1, amount: 2500 }] };
    try {
      render(<Finance />);
      expect(card(await screen.findByText('Waaiio Delivery refunds (NGN)').then(e => e.textContent!))).toHaveTextContent('₦2,500');
      expect(card(screen.getByText('Provider refunds (NGN)').textContent!)).toHaveTextContent('₦25');
    } finally { money.body = FIGURES; }
  });

  it('no Waaiio Delivery refunds card when there are none (or an older server sends no line)', async () => {
    render(<Finance />);
    await screen.findByText('Provider refunds (NGN)');
    // No card (the monthly table keeps its column heading, shown as '—' for months without one).
    expect(screen.queryByText(/^Waaiio Delivery refunds \(/)).not.toBeInTheDocument();
  });

  it('monthly: gross − refunds − Waaiio Delivery refunds − fees, each in its own month, not recorded labelled', async () => {
    render(<Finance />);
    await screen.findByText('Monthly Rollup');
    expect(screen.getByText('Gross − refunds − Waaiio Delivery refunds − fees')).toBeInTheDocument();
    expect(screen.queryByText('Net')).not.toBeInTheDocument();
    expect(screen.getByText(/sales by payment date, refunds by refund date, fees by fee date/)).toBeInTheDocument();
    expect(monthCells('Sep 2026')).toEqual(['Sep 2026', 'NGN', '1', '₦100', '—', '—', '₦3', '₦97']);
    expect(monthCells('Oct 2026')).toEqual(['Oct 2026', 'NGN', '0', '₦0', '₦25', '—', '₦0', '-₦25']);
    expect(monthCells('Sep 2026', 'Currency not recorded')).toEqual(['Sep 2026', 'Currency not recorded', '1',
      '7 (Currency not recorded)', '—', '—', '0 (Currency not recorded)', '7 (Currency not recorded)']);
  });

  it('review A-P2-2 tie-out: a Waaiio Delivery refund comes off the monthly net (gross counts the whole payment)', async () => {
    // One ₦1,250 payment (₦1,000 goods + ₦250 delivery), fee ₦15: the goods refunded (₦1,000) and the delivery refunded (₦250).
    money.body = { ...FIGURES, months: [{ month: '2026-11-01', currency: 'NGN', transactions: 1, gross: 1250, refunds: 1000, delivery_refunds: 250, fees: 15 }],
      waaiio_delivery_refunds: [{ currency: 'NGN', count: 1, amount: 250 }] };
    try {
      render(<Finance />);
      await screen.findByText('Monthly Rollup');
      expect(monthCells('Nov 2026')).toEqual(['Nov 2026', 'NGN', '1', '₦1,250', '₦1,000', '₦250', '₦15', '-₦15']);
    } finally { money.body = FIGURES; }
  });
});

// ═══════════════════════════════════════════════════════════
// 4b. PR-2 reviewer P2s (#1294)
// ═══════════════════════════════════════════════════════════
describe('Finance: PR-2 reviewer P2s (#1294)', () => {
  const dates = () => [screen.getByLabelText('From date'), screen.getByLabelText('To date')];

  it('a start date after the end date sends no request and keeps the filters; fixing it reads again', async () => {
    render(<Finance />);
    await screen.findByText('Platform Fees Earned');
    const sent = financeUrls().length;
    const [from, to] = dates();
    fireEvent.change(to, { target: { value: '2026-03-01' } });
    fireEvent.change(from, { target: { value: '2026-04-01' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('The start date is after the end date.');
    expect(screen.queryByText('Platform Fees Earned')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Country')).toBeInTheDocument();
    await new Promise(r => setTimeout(r, 20));
    expect(financeUrls().length).toBe(sent + 1); // only the to-date change (from 12 months back to 1 Mar) was sent
    expect(financeUrls().at(-1)!.searchParams.get('from')).toBe(new Date(`${defaultDateFrom()}T00:00:00`).toISOString());
    fireEvent.change(from, { target: { value: '2026-02-01' } });
    expect(await screen.findByText('Platform Fees Earned')).toBeInTheDocument();
    expect(financeUrls().at(-1)!.searchParams.get('from')).toBe(new Date('2026-02-01T00:00:00').toISOString());
  });

  it('an error after a filter change keeps the filters on screen, and changing them recovers', async () => {
    setSource('businesses', { data: businesses, error: null });
    render(<Finance />);
    await screen.findByText('Platform Fees Earned');
    money.status = 400; money.body = { error: 'Invalid dates' };
    fireEvent.change(screen.getByLabelText('Country'), { target: { value: 'US' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed sources: finance figures');
    expect(screen.queryByText('Platform Fees Earned')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Country')).toHaveValue('US');
    expect(dates()).toHaveLength(2);
    money.status = 200; money.body = FIGURES;
    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }));
    expect(await screen.findByText('Platform Fees Earned')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(financeUrls().at(-1)!.searchParams.has('country')).toBe(false);
  });

  it('a request race: an older answer that lands last never replaces the newer one', async () => {
    setSource('businesses', { data: businesses, error: null });
    render(<Finance />);
    await screen.findByText('Platform Fees Earned');
    let releaseOld!: () => void;
    const oldAnswer = { ...FIGURES, currencies: [{ ...FIGURES.currencies[0], currency: 'GBP' }] };
    h.fetch.mockImplementationOnce(() => new Promise(res => { releaseOld = () => res(new Response(JSON.stringify(oldAnswer), { status: 200 })); }));
    fireEvent.change(screen.getByLabelText('Country'), { target: { value: 'NG' } });
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Updating…'));
    fireEvent.change(screen.getByLabelText('Country'), { target: { value: 'US' } });
    await waitFor(() => expect(financeUrls().at(-1)!.searchParams.get('country')).toBe('US'));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(''));
    releaseOld();
    await new Promise(r => setTimeout(r, 20));
    expect(screen.getByText('Volume (NGN)')).toBeInTheDocument();
    expect(screen.queryByText('Volume (GBP)')).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('');
  });

  it('a date the browser accepts but cannot read shows the error, not "Updating…" forever', async () => {
    render(<Finance />);
    await screen.findByText('Platform Fees Earned');
    fireEvent.change(dates()[1], { target: { value: '275760-09-14' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed sources: finance figures');
    expect(screen.getByRole('status')).toHaveTextContent('');
    expect(() => financeQuery('', '275760-09-14', 'all')).toThrow();
  });

  it('every month of the chosen window is shown (no 24-row cap)', async () => {
    const months = Array.from({ length: 36 }, (_, i) => ({
      month: `${2026 - Math.floor(i / 12)}-${String(12 - (i % 12)).padStart(2, '0')}-01`,
      currency: i % 2 ? 'USD' : 'NGN', transactions: 1, gross: 10, refunds: 0, fees: 1 }));
    money.body = { ...FIGURES, months };
    render(<Finance />);
    await screen.findByText('Monthly Rollup');
    expect(screen.getByText('Monthly Rollup').closest('div')!.querySelectorAll('tbody tr')).toHaveLength(36);
  });

  it('an empty money card shows "—", never "₦0"', async () => {
    money.body = { ...FIGURES, payouts: [], currencies: FIGURES.currencies.map(c => ({ ...c, fees: 0, fees_direct: 0, fees_gateway: 0 })) };
    render(<Finance />);
    await screen.findByText('Platform Fees Earned');
    for (const label of ['Platform Fees Earned', 'Gateway Revenue', 'Paid Out', 'Outstanding (pending, approved or being sent)']) {
      expect(card(label)).toHaveTextContent('—');
      expect(card(label)).not.toHaveTextContent('₦0');
    }
  });

  it('the country and date inputs are labelled; "Updating…" is a live status', async () => {
    render(<Finance />);
    await screen.findByText('Platform Fees Earned');
    expect(screen.getByRole('combobox', { name: 'Country' })).toBeInTheDocument();
    expect(dates()).toHaveLength(2);
    expect(screen.getByRole('status')).toHaveAttribute('aria-live', 'polite');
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
