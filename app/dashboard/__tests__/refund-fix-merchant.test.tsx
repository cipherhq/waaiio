// @vitest-environment jsdom
/**
 * AT-22b / AT-23b (refund fix PR 6b, R3–R5), rendered: the shop owner's Payouts
 * page, payout History and Financials show the approved words and true figures.
 *
 * The pages are rendered with React Testing Library. Their fetches are answered
 * by the real route handlers (app/api/payouts/balance and /history), which read
 * an in-memory table fake through the mocked Supabase clients, so each rendered
 * figure comes through the route's own code. The one-sum figures
 * (svc_payout_figures) are a fixture here; the database function itself is
 * covered by lib/__tests__/payout-one-sum.pg.test.ts.
 *
 * - R3: N3 "Waiting to be paid" counts pending, held, approved, processing and
 *   review_required on both routes; W6 is shown for a shop that owes money,
 *   hidden for a split shop and in the unanswered manual-bank case (W16);
 *   booking refunds come off total revenue once.
 * - R4: W7 on every payout; W8, W9, N16, N4; a marked payout never shows
 *   "No further reason recorded.".
 * - R5: the "Provider fees" card (Waaiio-held sales only, per sale) and Net
 *   Earnings; booking refunds are not subtracted twice; N3 with every open status.
 */
import type { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

type Row = Record<string, any>;
const db = vi.hoisted(() => ({
  biz: {} as Record<string, any>,
  tables: {} as Record<string, Array<Record<string, any>>>,
  figures: {} as Record<string, unknown>,
  revenue: {} as Record<string, number>,
  figureCalls: 0,
  /** Tables whose reads fail (the API answers with an error and no rows). */
  failReads: [] as string[],
}));

/** A PostgREST-shaped read over db.tables: eq / in / is filters, range, head counts. */
function query(table: string) {
  const filters: Array<(r: Row) => boolean> = [];
  let head = false;
  let range: [number, number] | null = null;
  const q: Record<string, any> = {};
  // Like PostgREST: payments and orders are linked by two foreign keys (M002
  // orders.payment_id, M167 payments.order_id), so an embed of orders from
  // payments without naming one is ambiguous and the whole read fails (PGRST201).
  let ambiguous = false;
  q.select = (columns: string, opts?: { head?: boolean }) => {
    head = !!opts?.head;
    ambiguous = /payments\([^)]*\borders\(/.test(columns ?? '');
    return q;
  };
  q.eq = (k: string, v: unknown) => { filters.push(r => r[k] === v); return q; };
  q.in = (k: string, vs: unknown[]) => { filters.push(r => vs.includes(r[k])); return q; };
  q.is = (k: string, v: unknown) => { filters.push(r => (r[k] ?? null) === v); return q; };
  // not(key, 'is', null): the value is present. A key may name a JSON field (metadata->>x).
  q.not = (k: string) => {
    const [col, field] = k.split('->>');
    filters.push(r => (field ? (r[col] as Row | null | undefined)?.[field] : r[col]) != null);
    return q;
  };
  q.order = () => q;
  q.limit = () => q;
  q.range = (a: number, b: number) => { range = [a, b]; return q; };
  const run = () => {
    if (db.failReads.includes(table)) return { data: null, count: null, error: { message: 'read failed' } };
    if (ambiguous) return { data: null, count: null, error: { code: 'PGRST201', message: 'Could not embed because more than one relationship was found' } };
    const rows = (table === 'businesses' ? [db.biz] : db.tables[table] ?? []).filter(r => filters.every(f => f(r)));
    // Like the API (max_rows = 1000): a read without a range gets at most 1,000 rows.
    return { data: head ? null : range ? rows.slice(range[0], range[1] + 1) : rows.slice(0, 1000), count: rows.length, error: null };
  };
  q.single = async () => { const r = run(); return { data: r.data?.[0] ?? null, error: r.data?.length ? null : { message: 'not found' } }; };
  q.maybeSingle = async () => ({ data: run().data?.[0] ?? null, error: null });
  q.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => Promise.resolve(run()).then(resolve, reject);
  return q;
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'owner-1' } } }) }, from: query }),
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => ({ from: query }) }));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    from: query,
    rpc: async (name: string) => (name === 'get_business_revenue_totals' ? { data: [db.revenue], error: null } : { data: [], error: null }),
  }),
}));
vi.mock('@/lib/payouts/accounting-hold', () => ({ getMerchantAccountingHold: async () => false }));
vi.mock('@/lib/payouts/one-sum', async (orig) => ({
  ...(await orig() as object),
  heldSaleCurrencies: async () => new Map([['NGN', { oldest: '2026-11-02T10:00:00Z' }]]),
  payoutFigures: async () => { db.figureCalls++; return db.figures; },
}));
vi.mock('@/lib/countries', () => ({ loadCountries: async () => undefined, getCountry: () => ({ payment_gateway: 'paystack' }) }));
vi.mock('@/lib/constants', async (orig) => ({
  ...(await orig() as object),
  getCurrencyCode: () => 'NGN',
  formatCurrency: (value: number) => 'NGN ' + Number(value).toFixed(2),
  formatCurrencyCode: (value: number, currency: string) => currency + ' ' + Number(value).toFixed(2),
}));
vi.mock('@/lib/getPlatformFees', () => ({ getPlatformFees: async () => ({ feePercentage: 10 }) }));
vi.mock('@/lib/trial-status', () => ({ resolveTrialStatus: async () => false }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock('@/lib/dashboard-i18n', () => ({ t: (key: string) => key }));
vi.mock('@/components/dashboard/DashboardProvider', () => ({ useDashboard: () => ({ business: db.biz, userId: 'owner-1' }), useBusiness: () => db.biz }));
vi.mock('@/components/dashboard/PageHelp', () => ({ PageHelp: () => null }));
vi.mock('@/components/dashboard/CsvExportButton', () => ({ CsvExportButton: () => null }));
vi.mock('@/hooks/useCategoryConfig', () => ({ useCategoryConfig: () => ({ labels: { personLabel: 'Customer', quantityLabel: 'qty' } }) }));

import { GET as balanceGET } from '@/app/api/payouts/balance/route';
import { GET as historyGET } from '@/app/api/payouts/history/route';
import { readMerchantRecordedFees } from '@/lib/payments/merchant-recorded-report';
import type { SupabaseClient } from '@supabase/supabase-js';
import PayoutsPage from '../payouts/page';
import PayoutHistoryPage from '../payouts/history/page';
import FinancialsPage from '../financials/page';

const N3 = 'Waiting to be paid';
const W6 = (amount: string) => `You owe ${amount} from refunds. It comes out of your next sales. You do not need to do anything.`;
const W7 = 'Refunds and earlier amounts';
const W8 = 'Stopped because of a refund. The correct payout replaces it.';
const W9 = 'Not paid. This money goes into your next payout once the problem is fixed.';
const N16 = 'Not paid. Waaiio is reviewing this payout and will contact you.';
const N4 = 'Waiting for a check by Waaiio before it is sent.';
const NO_CONTEXT = 'No further reason recorded.';
const PROVIDER_FEES = 'Provider fees';

const FIGURES = { sales: 100000, platform_fees: 3000, gateway_fees: 1600, owed_now: 95400, owed_now_without_payout: 95400, debt_view: 0, hold_back: 0, withheld: 0, outside_refunds: 0, lines: 0, payouts: 0 };

/** One payout of each status, net 1, 2, 4, … so every sum names its statuses. */
const STATUS_NETS: Array<[string, number]> = [
  ['pending', 1], ['held', 2], ['approved', 4], ['processing', 8], ['review_required', 16], ['paid', 32], ['rejected', 64], ['failed', 128],
];
function payout(id: string, extra: Row = {}): Row {
  return {
    id, business_id: 'b1', currency: 'NGN', period_start: '2026-11-02', period_end: '2026-11-08', created_at: '2026-11-10T10:00:00Z',
    gross_amount: 1000, platform_fee: 30, gateway_fee: 16, net_amount: 954, status: 'pending', transfer_method: null,
    transfer_reference: null, notes: null, paid_at: null, payout_account_id: null, flags: [],
    hold_reason: null, stopped_by_refund_id: null, stopped_by_outside_event_id: null, withheld_at: null, released_at: null,
    ...extra,
  };
}
// net 854 = 1000 − 30 − 16 − 100, so W7 is −100 on each of these.
const MARKED: Row[] = [
  payout('p-stopped', { status: 'rejected', stopped_by_refund_id: 'r1', net_amount: 854 }),
  payout('p-withheld', { status: 'rejected', withheld_at: '2026-11-11T10:00:00Z', net_amount: 854 }),
  payout('p-rejected', { status: 'rejected', net_amount: 854 }),
  payout('p-held', { status: 'held', hold_reason: 'first_payout_new_sum', net_amount: 854 }),
  payout('p-outside', { status: 'rejected', stopped_by_outside_event_id: 'e1', net_amount: 854 }),
  payout('p-failed', { status: 'failed', net_amount: 854 }),
  payout('p-released', { status: 'rejected', withheld_at: '2026-11-11T10:00:00Z', released_at: '2026-11-12T10:00:00Z', net_amount: 854 }),
];

const req = (url: string) => ({ nextUrl: new URL(url, 'https://example.invalid') }) as unknown as NextRequest;
async function balance() {
  const res = await balanceGET(req('/api/payouts/balance?business_id=b1'));
  return { status: res.status, body: await res.json() };
}
async function history(query = 'business_id=b1&all=true') {
  const res = await historyGET(req('/api/payouts/history?' + query));
  return (await res.json()).payouts as Row[];
}

beforeEach(() => {
  db.biz = { id: 'b1', owner_id: 'owner-1', country_code: 'NG', payout_mode: 'platform_managed', subscription_tier: 'free', category: 'retail', payment_gateway: 'paystack', custom_fee_percentage: null, custom_fee_flat: null };
  db.tables = {
    payout_accounts: [{ id: 'acct-1', business_id: 'b1', is_active: true, gateway: 'paystack', bank_name: 'Bank', account_number_last4: '6789', account_name: 'Shop', verified_at: '2026-11-01' }],
    payout_terms_acceptance: [{ id: 'terms', business_id: 'b1', payout_mode: 'platform_managed', accepted_at: '2026-11-01' }],
  };
  db.figures = { ...FIGURES };
  db.revenue = { booking_revenue: 0, order_revenue: 0, invoice_revenue: 0, total_revenue: 0 };
  db.figureCalls = 0;
  db.failReads = [];
  window.history.replaceState({}, '', '/dashboard/payouts');
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    const url = new URL(input, 'https://example.invalid');
    if (url.pathname === '/api/payments/recorded-fees') {
      try { return Response.json({ summary: await readMerchantRecordedFees({ from: query } as unknown as SupabaseClient, 'b1', 'NGN', db.biz.payout_mode === 'direct_split') }); }
      catch { return Response.json({ error: 'Recorded fee read failed' }, { status: 503 }); }
    }
    if (url.pathname === '/api/payouts/balance') return balanceGET(req(input));
    if (url.pathname === '/api/payouts/history') return historyGET(req(input));
    if (url.pathname === '/api/payouts/banks') return Response.json({ banks: [] });
    throw new Error('Unexpected request ' + input);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

/** The figure printed next to a card/label (its sibling under the same parent). */
function figureFor(label: string) {
  return screen.getByText(label).parentElement?.textContent?.replace(label, '').trim();
}

// ── R3: Payouts page ─────────────────────────────────────────────────────────
describe('R3 payouts balance route', () => {
  beforeEach(() => { db.tables.business_payouts = STATUS_NETS.map(([status, net]) => payout('s-' + status, { status, net_amount: net })); });

  it('N3 counts pending, held, approved, processing and review_required (platform-managed)', async () => {
    const { status, body } = await balance();
    expect(status).toBe(200);
    expect(body.pending_payouts).toBe(1 + 2 + 4 + 8 + 16);
  });

  it('N3 counts the same statuses for a split shop; historical held balance remains canonical', async () => {
    db.biz.payout_mode = 'direct_split';
    db.tables.bookings = [{ id: 'bk', business_id: 'b1', deposit_status: 'paid', deposit_amount: 10000, total_amount: 10000, status: 'completed' }];
    const { body } = await balance();
    expect(body.pending_payouts).toBe(31);
    // Unchanged split figure: 10,000 − 10% fee − paid out (paid 32 + processing 8) − (pending 1 + approved 4).
    expect(body.net_available).toBe(FIGURES.owed_now);
    expect(body.owed).toBe(0);
    expect(db.figureCalls).toBe(1);
  });

  it('W6 amount is what the shop owes from the one sum', async () => {
    db.figures = { ...FIGURES, owed_now: -97000, debt_view: -97000 };
    expect((await balance()).body.owed).toBe(97000);
  });

  it('W6 is 0 when the debt exists only because an approved manual-bank payout is counted (W16 unanswered)', async () => {
    db.figures = { ...FIGURES, owed_now: -97000, debt_view: -97000 };
    db.tables.business_payouts.push(payout('bank', { status: 'approved', transfer_method: 'manual_bank', net_amount: 97000 }));
    expect((await balance()).body.owed).toBe(0);
  });

  it('W6 still shows the whole debt when approved manual-bank payouts explain only part of it', async () => {
    db.figures = { ...FIGURES, owed_now: -97000, debt_view: -97000 };
    db.tables.business_payouts.push(payout('bank', { status: 'approved', transfer_method: 'manual_bank', net_amount: 50000 }));
    // An approved Paystack payout is not the W16 case.
    db.tables.business_payouts.push(payout('auto', { status: 'approved', transfer_method: 'paystack_transfer', net_amount: 47000 }));
    expect((await balance()).body.owed).toBe(97000);
  });

  it('booking refunds come off total revenue once: a booking dropped as refunded is not subtracted again', async () => {
    db.tables.bookings = [
      { id: 'bk-paid', business_id: 'b1', deposit_status: 'paid', deposit_amount: 10000, total_amount: 10000, status: 'completed' },
      { id: 'bk-refunded', business_id: 'b1', deposit_status: 'refunded', deposit_amount: 5000, total_amount: 5000, status: 'completed' },
      { id: 'bk-partial', business_id: 'b1', deposit_status: 'paid', deposit_amount: 8000, total_amount: 8000, status: 'completed' },
    ];
    db.tables.refunds = [
      { business_id: 'b1', status: 'success', amount: 5000, payments: { booking_id: 'bk-refunded' } },
      { business_id: 'b1', status: 'success', amount: 3000, payments: { booking_id: 'bk-partial' } },
      { business_id: 'b1', status: 'success', amount: 2000, payments: { booking_id: null } },
      { business_id: 'b1', status: 'failed', amount: 9999, payments: { booking_id: null } },
    ];
    // 10,000 + 8,000 − 3,000 (part refund of a counted booking) − 2,000 (not a booking).
    expect((await balance()).body.total_revenue).toBe(13000);
  });
});

describe('R3 payouts page, rendered', () => {
  beforeEach(() => { db.tables.business_payouts = STATUS_NETS.map(([status, net]) => payout('s-' + status, { status, net_amount: net })); });

  it('shows N3 "Waiting to be paid" with every open status, never "Pending Payouts"', async () => {
    render(<PayoutsPage />);
    expect(await screen.findByText(N3)).toBeTruthy();
    expect(figureFor(N3)).toBe('NGN 31.00');
    expect(screen.queryByText('Pending Payouts')).toBeNull();
  });

  it('shows W6 with the amount owed', async () => {
    db.figures = { ...FIGURES, owed_now: -97000, debt_view: -97000 };
    render(<PayoutsPage />);
    expect(await screen.findByText(W6('NGN 97000.00'))).toBeTruthy();
  });

  it('hides W6 for a split shop', async () => {
    db.figures = { ...FIGURES, owed_now: -97000, debt_view: -97000 };
    db.biz.payout_mode = 'direct_split';
    db.tables.payout_terms_acceptance[0].payout_mode = 'direct_split';
    render(<PayoutsPage />);
    await screen.findByText('Direct Split (Provider)');
    await waitFor(() => expect(screen.getByText('Total Revenue')).toBeTruthy());
    expect(screen.queryByText(/You owe/)).toBeNull();
  });

  it('hides W6 when an approved manual-bank payout is the only reason for the debt', async () => {
    db.figures = { ...FIGURES, owed_now: -97000, debt_view: -97000 };
    db.tables.business_payouts.push(payout('bank', { status: 'approved', transfer_method: 'manual_bank', net_amount: 97000 }));
    render(<PayoutsPage />);
    expect(await screen.findByText(N3)).toBeTruthy();
    expect(screen.queryByText(/You owe/)).toBeNull();
  });

  it('hides W6 on the page for a split shop even if an amount arrived', async () => {
    db.biz.payout_mode = 'direct_split';
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      if (input.startsWith('/api/payouts/balance')) return Response.json({ settlement_held: false, total_revenue: 100, gross: 100, fees: 10, net_available: 90, owed: 50, paid_out: 0, pending_payouts: 0, pending_order_revenue: 0, pending_booking_revenue: 0, total_orders: 0, total_bookings: 0 });
      if (input.startsWith('/api/payouts/history')) return Response.json({ payouts: [] });
      throw new Error('Unexpected request ' + input);
    }));
    render(<PayoutsPage />);
    await screen.findByText('Total Revenue');
    expect(screen.queryByText(/You owe/)).toBeNull();
  });

  it('total revenue on the page counts a refunded booking once', async () => {
    db.tables.bookings = [
      { id: 'bk-paid', business_id: 'b1', deposit_status: 'paid', deposit_amount: 10000, total_amount: 10000, status: 'completed' },
      { id: 'bk-refunded', business_id: 'b1', deposit_status: 'refunded', deposit_amount: 5000, total_amount: 5000, status: 'completed' },
    ];
    db.tables.refunds = [{ business_id: 'b1', status: 'success', amount: 5000, payments: { booking_id: 'bk-refunded' } }];
    render(<PayoutsPage />);
    expect(await screen.findByText('Total Revenue')).toBeTruthy();
    await waitFor(() => expect(figureFor('Total Revenue')).toBe('NGN 10000.00'));
  });
});

// ── Order-revenue fix: paid order statuses and their refunds ──────────────────
describe('order revenue (Payouts and Financials)', () => {
  const order = (id: string, status: string, total: number) => ({ id, business_id: 'b1', status, total_amount: total });
  const refund = (amount: number, orderId: string | null, status: string | null, bookingId: string | null = null) => ({
    business_id: 'b1', status: 'success', amount,
    payments: { booking_id: bookingId, order_id: orderId, orders: orderId ? { status } : null },
  });
  beforeEach(() => {
    db.tables.orders = [
      order('o-confirmed', 'confirmed', 1000),
      order('o-processing', 'processing', 2000),
      order('o-shipped', 'shipped', 3000),
      order('o-ready', 'ready', 4000),
      order('o-delivered', 'delivered', 5000),
      order('o-draft', 'draft', 100),
      order('o-pending', 'pending', 200),
      order('o-approval', 'paid_pending_approval', 300),
      order('o-cancelled', 'cancelled', 600),
    ];
  });

  it('A1/A4: every paid order status counts; draft, pending, awaiting approval and cancelled do not', async () => {
    const { body } = await balance();
    expect(body.total_revenue).toBe(15000);
    expect(body.total_orders).toBe(5);
  });

  it('A2/A3/A4/A6: only refunds of counted orders come off; booking and other refunds as before', async () => {
    db.tables.bookings = [
      { id: 'bk-paid', business_id: 'b1', deposit_status: 'paid', deposit_amount: 10000, total_amount: 10000, status: 'completed' },
      { id: 'bk-refunded', business_id: 'b1', deposit_status: 'refunded', deposit_amount: 700, total_amount: 700, status: 'completed' },
    ];
    db.tables.refunds = [
      refund(600, 'o-cancelled', 'cancelled'), // A2: refunded, then cancelled: nets 0
      refund(1500, 'o-delivered', 'delivered'), // A3: part refund of a counted order
      refund(200, 'o-pending', 'pending'), // A4: order not counted, nor its refund
      refund(700, null, null, 'bk-refunded'), // A6: dropped booking, not again (6b R3)
      refund(250, null, null), // A6: no order, no booking: comes off as before
    ];
    // 15,000 orders + 10,000 booking − 1,500 − 250.
    expect((await balance()).body.total_revenue).toBe(23250);
  });

  it('a refund whose order comes back empty (unreadable) still comes off, as before: never overstated', async () => {
    db.tables.orders = [order('o-delivered', 'delivered', 5000)];
    db.tables.refunds = [
      { business_id: 'b1', status: 'success', amount: 400, payments: { booking_id: null, order_id: 'o-hidden', orders: null } },
      refund(1500, 'o-delivered', 'delivered'),
    ];
    expect((await balance()).body.total_revenue).toBe(5000 - 400 - 1500);
    db.revenue = { booking_revenue: 0, order_revenue: 5000, invoice_revenue: 0, total_revenue: 5000 };
    db.tables.platform_fees = [];
    render(<FinancialsPage />);
    await screen.findByText(PROVIDER_FEES);
    await waitFor(() => expect(figureFor('Net Earnings')).toBe('—'));
  });

  it('A5: a split shop\'s gross follows the same total; a platform-managed shop\'s figures do not change', async () => {
    db.tables.refunds = [refund(600, 'o-cancelled', 'cancelled'), refund(1500, 'o-delivered', 'delivered')];
    const managed = (await balance()).body;
    expect(managed.total_revenue).toBe(13500);
    expect(managed.net_available).toBe(FIGURES.owed_now);
    expect(managed.owed).toBe(0);
    db.biz.payout_mode = 'direct_split';
    const split = (await balance()).body;
    expect(split.gross).toBe(FIGURES.sales);
    expect(split.total_revenue).toBe(13500);
    expect(db.figureCalls).toBe(2);
  });

  it('Payouts page, rendered: Total Revenue counts a shipped order and leaves out a cancelled order\'s refund', async () => {
    db.tables.orders = [order('o-shipped', 'shipped', 3000), order('o-cancelled', 'cancelled', 600)];
    db.tables.refunds = [refund(600, 'o-cancelled', 'cancelled')];
    render(<PayoutsPage />);
    expect(await screen.findByText('Total Revenue')).toBeTruthy();
    await waitFor(() => expect(figureFor('Total Revenue')).toBe('NGN 3000.00'));
  });

  it('Financials, rendered: a cancelled order\'s refund is not taken off Net Earnings again; a counted order\'s is', async () => {
    // The revenue RPC (M529) counts the five paid statuses only: here 5,000.
    db.revenue = { booking_revenue: 0, order_revenue: 5000, invoice_revenue: 0, total_revenue: 5000 };
    db.tables.orders = []; db.tables.payments = []; db.tables.platform_fees = []; db.tables.refunds = [];
    recordedSale('cancelled', 600, 0, 0, { status: 'cancelled', refund: 600 });
    recordedSale('delivered', 5000, 0, 0, { status: 'delivered', refund: 1500 });
    render(<FinancialsPage />);
    await screen.findByText(PROVIDER_FEES);
    await waitFor(() => expect(figureFor('Total Refunds')).toBe('NGN 2100.00'));
    expect(figureFor('Net Earnings')).toBe('NGN 3500.00');
  });
});

// ── R4: History ──────────────────────────────────────────────────────────────
describe('R4 payout history route', () => {
  beforeEach(() => {
    db.tables.business_payouts = [
      ...MARKED,
      payout('p-held-plain', { status: 'held' }),
      payout('p-paid', { status: 'paid', net_amount: 1100 }),
    ];
  });
  const byId = (rows: Row[]): Record<string, Row> => Object.fromEntries(rows.map(r => [r.id, r]));

  it('gives each payout its mark', async () => {
    const rows = byId(await history());
    expect(rows['p-stopped'].payout_mark).toBe(W8);
    expect(rows['p-outside'].payout_mark).toBe(W8);
    expect(rows['p-rejected'].payout_mark).toBe(W9);
    expect(rows['p-failed'].payout_mark).toBe(W9);
    expect(rows['p-released'].payout_mark).toBe(W9);
    expect(rows['p-withheld'].payout_mark).toBe(N16);
    expect(rows['p-held'].payout_mark).toBe(N4);
    expect(rows['p-held-plain'].payout_mark).toBeNull();
    expect(rows['p-paid'].payout_mark).toBeNull();
  });

  it('a held payout of a split shop is N4 even without a hold reason', async () => {
    db.biz.payout_mode = 'direct_split';
    expect(byId(await history())['p-held-plain'].payout_mark).toBe(N4);
  });

  it('W7 = net − (gross − Waaiio fee − provider fee) on every payout', async () => {
    const rows = byId(await history());
    expect(rows['p-stopped'].refunds_and_earlier).toBe(-100);
    expect(rows['p-held-plain'].refunds_and_earlier).toBe(0);
    expect(rows['p-paid'].refunds_and_earlier).toBe(146); // 1,100 − 954: an earlier amount joined this payout
    for (const r of Object.values(rows)) expect(typeof r.refunds_and_earlier).toBe('number');
  });

  it('a marked payout never says "No further reason recorded.", and keeps a real recorded reason', async () => {
    db.tables.business_payouts[3] = { ...db.tables.business_payouts[3], flags: [{ type: 'currency_review', message: 'private' }] };
    const rows = byId(await history());
    for (const id of MARKED.map(p => p.id)) expect(rows[id].recorded_context, id).not.toContain(NO_CONTEXT);
    expect(rows['p-held'].recorded_context).toEqual(['Payout currency required manual review.']);
    // An unmarked payout keeps the old neutral context.
    expect(rows['p-paid'].recorded_context).toEqual([NO_CONTEXT]);
  });

  it('returns the payout currency', async () => {
    expect((await history())[0].currency).toBe('NGN');
  });
});

describe('R4 payout history, rendered', () => {
  beforeEach(() => { db.tables.business_payouts = MARKED.map(p => ({ ...p })); });

  it('History shows W7 on every row, and W8, W9, N16, N4', async () => {
    render(<PayoutHistoryPage />);
    expect(await screen.findAllByText(W8)).toHaveLength(2);
    expect(screen.getAllByText(W9)).toHaveLength(3);
    expect(screen.getAllByText(N16)).toHaveLength(1);
    expect(screen.getAllByText(N4)).toHaveLength(1);
    expect(screen.getByText(W7, { selector: 'th' })).toBeTruthy();
    expect(screen.getAllByText('NGN -100.00')).toHaveLength(MARKED.length);
  });

  it('opening any marked payout never shows "No further reason recorded."', async () => {
    render(<PayoutHistoryPage />);
    await screen.findAllByText(W8);
    for (const mark of [W8, W9, N16, N4]) {
      for (const el of screen.getAllByText(mark, { selector: 'td p' })) {
        fireEvent.click(el.closest('tr')!);
        await screen.findByText('Payout Details');
        expect(screen.getAllByText(mark).length).toBeGreaterThan(1); // the row and the details
        expect(screen.getAllByText(W7).length).toBe(2); // the column and the details
        expect(document.body.textContent).not.toContain(NO_CONTEXT);
        fireEvent.click(screen.getByText('Close'));
      }
    }
  });

  it('the Payouts page recent list shows the marks and W7, never "No further reason recorded."', async () => {
    render(<PayoutsPage />);
    await screen.findAllByText(W8);
    expect(screen.getByText(N16)).toBeTruthy();
    expect(screen.getByText(W9)).toBeTruthy();
    expect(screen.getByText(N4)).toBeTruthy();
    expect(screen.getAllByText(`${W7}: NGN -100.00`)).toHaveLength(5);
    expect(document.body.textContent).not.toContain(NO_CONTEXT);
  });
});


/** Exact ledger/payment/entity fixtures, including provider fee proof. */
function recordedSale(id: string, amount: number, platform: number, gateway: number, options: { booking?: boolean; status?: string; refund?: number; refundedFee?: boolean; waived?: boolean; direct?: boolean; outside?: boolean } = {}) {
  const business_id = 'b1';
  const booking_id = options.booking ? id : null;
  const order_id = options.booking || options.outside ? null : id;
  const payment_id = `payment-${id}`;
  const refunded = options.refund ?? 0;
  const status = options.status ?? 'confirmed';
  (db.tables.payments ??= []).push({ id: payment_id, business_id, booking_id, order_id, currency: 'NGN', amount, gateway: 'paystack', metadata: {}, fee_basis: { payment_routing: options.direct ? 'byo' : 'platform' }, status: 'success', refund_amount: refunded, gateway_fee: gateway, verified_gateway_fee: gateway, gateway_fee_contract_version: 1, gateway_fee_claim_snapshot: gateway, gateway_fee_claim_sealed_at: '2026-11-01', created_at: '2026-11-01', dva_sale_visible: true });
  (db.tables.platform_fees ??= []).push({ id: `fee-${id}`, payment_id, business_id, booking_id, order_id, transaction_amount: amount, fee_total: platform, fee_percentage: platform ? 3 : 0, gateway_fee: gateway, is_direct_transfer: !!options.direct, waived: !!options.waived, refunded_at: options.refundedFee ? '2026-11-10' : null });
  if (booking_id) (db.tables.bookings ??= []).push({ id, business_id, status, total_amount: amount });
  if (order_id) (db.tables.orders ??= []).push({ id, business_id, status, total_amount: amount, deleted_at: null });
  if (refunded) (db.tables.refunds ??= []).push({ id: `refund-${id}`, payment_id, business_id, status: 'success', amount: refunded, payments: { booking_id, order_id, orders: order_id ? { status } : null } });
}

// ── R5: Financials ───────────────────────────────────────────────────────────
describe('R5 financials, rendered', () => {
  beforeEach(() => {
    db.revenue = { booking_revenue: 60000, order_revenue: 40000, invoice_revenue: 0, total_revenue: 100000 };
    recordedSale('booking', 69000, 3000, 1600, { booking: true, refund: 9000 });
    recordedSale('cancelled', 1000, 500, 400, { booking: true, status: 'cancelled', refund: 1000, refundedFee: true });
    recordedSale('waived', 10000, 100, 50, { waived: true });
    recordedSale('byo', 30000, 200, 300, { direct: true, refund: 5000 });
    db.tables.business_payouts = STATUS_NETS.map(([status, net]) => payout('s-' + status, { status, net_amount: net }));
  });

  it('shows actual provider fees for both routes and takes them off Net Earnings; booking refunds come off once', async () => {
    render(<FinancialsPage />);
    expect(await screen.findByText(PROVIDER_FEES)).toBeTruthy();
    expect(figureFor(PROVIDER_FEES)).toBe('NGN 2350.00');
    expect(figureFor('Platform Fees')).toBe('NGN 3200.00');
    expect(figureFor('Total Refunds')).toBe('NGN 15000.00');
    // 100,000 − 3,200 − 2,350 − 5,000 (the 10,000 booking refund is already in revenue).
    expect(figureFor('Net Earnings')).toBe('NGN 89450.00');
  });

  it('counts provider fees of every held sale past the API\'s 1,000-row page', async () => {
    for (let i = 0; i < 2500; i++) {
      recordedSale(`extra-${i}`, 100, 0, 1, { outside: true });
    }
    render(<FinancialsPage />);
    await screen.findByText(PROVIDER_FEES);
    expect(figureFor(PROVIDER_FEES)).toBe('NGN 4850.00');
  });

  it('a failed provider-fee read shows no Provider fees or Net Earnings figure, never 0', async () => {
    db.failReads = ['platform_fees'];
    render(<FinancialsPage />);
    await screen.findByText(PROVIDER_FEES);
    expect(figureFor(PROVIDER_FEES)).toBe('—');
    expect(figureFor('Net Earnings')).toBe('—');
    expect(figureFor('Total Refunds')).toBe('NGN 15000.00');
  });

  it('a failed refunds read shows no Total Refunds or Net Earnings figure', async () => {
    db.failReads = ['refunds'];
    render(<FinancialsPage />);
    await screen.findByText(PROVIDER_FEES);
    expect(figureFor('Total Refunds')).toBe('—');
    expect(figureFor('Net Earnings')).toBe('—');
    expect(figureFor(PROVIDER_FEES)).toBe('NGN 2350.00');
  });

  it('decides provider fees per sale, not from the shop\'s current mode (a shop now on split)', async () => {
    db.biz.payout_mode = 'direct_split';
    render(<FinancialsPage />);
    await screen.findByText(PROVIDER_FEES);
    expect(figureFor(PROVIDER_FEES)).toBe('NGN 2350.00');
    expect(figureFor('Net Earnings')).toBe('NGN 89450.00');
  });

  it('shows N3 "Waiting to be paid" with every open status, never "Pending Payouts"', async () => {
    render(<FinancialsPage />);
    await screen.findByText(N3);
    expect(figureFor(N3)).toBe('NGN 31.00');
    expect(screen.queryByText('Pending Payouts')).toBeNull();
  });
});

// ── Bank transfers (M694) ────────────────────────────────────────────────────
describe('a confirmed 5,000 naira bank transfer, rendered', () => {
  function bankSale(recordedAmount: number) {
    recordedSale('bank', 5000, 0, 0, { booking: true, direct: true });
    Object.assign(db.tables.payments[0], { gateway: 'direct', payment_method: 'bank_transfer' });
    Object.assign(db.tables.platform_fees[0], { transaction_amount: recordedAmount });
    db.revenue = { booking_revenue: 5000, order_revenue: 0, invoice_revenue: 0, total_revenue: 5000 };
  }
  const INCOMPLETE = /Recorded fee totals may be incomplete/;
  const UNVERIFIED = 'Recorded earnings cannot be fully verified for these payments.';

  it('Financials and Payouts show its fee and earnings', async () => {
    bankSale(5000);
    const view = render(<FinancialsPage />);
    await waitFor(() => expect(figureFor('Net Earnings')).toBe('NGN 5000.00'));
    expect(figureFor('Total Revenue')).toBe('NGN 5000.00');
    expect(figureFor('Platform Fees')).toBe('NGN 0.00');
    expect(screen.queryByText(INCOMPLETE)).toBeNull();
    view.unmount();

    render(<PayoutsPage />);
    const card = () => screen.getByRole('region', { name: 'Direct-to-account earnings' }).textContent;
    await waitFor(() => expect(card()).toContain('Recorded grossNGN 5000.00'));
    expect(card()).toContain('Waaiio feesNGN 0.00');
    expect(card()).toContain('Net EarnedNGN 5000.00');
    expect(screen.queryByText(UNVERIFIED)).toBeNull();
  });

  it('a sale recorded in kobo does not match its payment, so neither page guesses', async () => {
    bankSale(500000);
    const view = render(<FinancialsPage />);
    expect(await screen.findByText(INCOMPLETE)).toBeTruthy();
    expect(figureFor('Platform Fees')).toBe('—');
    expect(figureFor('Net Earnings')).toBe('—');
    view.unmount();

    render(<PayoutsPage />);
    expect(await screen.findByText(UNVERIFIED)).toBeTruthy();
    expect(figureFor('Net Earned')).toBe('—');
  });
});

// ── 375 px ───────────────────────────────────────────────────────────────────
describe('at 375 px (phone)', () => {
  /*
   * jsdom has no layout, so these checks prove presence and phone visibility
   * classes only, not real pixel layout. Each approved text must be in the
   * document with no ancestor that hides it below the sm breakpoint (a bare
   * `hidden` class, `sr-only`, the hidden attribute or display:none): a
   * `hidden sm:block` wrapper is desktop-only and fails. None of these pages
   * use matchMedia; it is stubbed to match (max-width: 640px) anyway so a later
   * use sees a phone. Real 375 px layout is the e2e spec's job.
   */
  beforeEach(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 375 });
    window.dispatchEvent(new Event('resize'));
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: /max-width:\s*640px/.test(q), media: q, onchange: null,
      addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
    }));
  });
  function phoneVisible(el: Element) {
    for (let n: Element | null = el; n; n = n.parentElement) {
      const cls = (n.getAttribute('class') || '').split(/\s+/);
      if (cls.includes('hidden') || cls.includes('sr-only')) return false;
      if ((n as HTMLElement).hidden || (n as HTMLElement).style?.display === 'none') return false;
    }
    return true;
  }
  function expectOnPhone(text: string) {
    const els = screen.getAllByText(text);
    expect(els.length, text).toBeGreaterThan(0);
    for (const el of els) expect(phoneVisible(el), text).toBe(true);
  }

  it('Payouts page: N3, W6, W7 and the marks', async () => {
    db.figures = { ...FIGURES, owed_now: -97000, debt_view: -97000 };
    db.tables.business_payouts = MARKED.map(p => ({ ...p }));
    render(<PayoutsPage />);
    await screen.findAllByText(W8);
    for (const t of [N3, W6('NGN 97000.00'), `${W7}: NGN -100.00`, W8, W9, N16, N4]) expectOnPhone(t);
    expectOnPhone(figureFor(N3)!);
  });

  it('History: W7, W8, W9, N16, N4 in the list and in the details', async () => {
    db.tables.business_payouts = MARKED.map(p => ({ ...p }));
    render(<PayoutHistoryPage />);
    await screen.findAllByText(W8);
    for (const t of [W7, 'NGN -100.00', W8, W9, N16, N4]) expectOnPhone(t);
    fireEvent.click(screen.getByText(N16).closest('tr')!);
    await screen.findByText('Payout Details');
    for (const t of [W7, N16]) expectOnPhone(t);
  });

  it('Financials: the "Provider fees" card label and figure, and N3', async () => {
    db.revenue = { booking_revenue: 0, order_revenue: 10000, invoice_revenue: 0, total_revenue: 10000 };
    recordedSale('phone', 10000, 300, 160);
    render(<FinancialsPage />);
    await screen.findByText(PROVIDER_FEES);
    expectOnPhone(PROVIDER_FEES);
    expectOnPhone('NGN 160.00');
    expectOnPhone(N3);
  });
});
