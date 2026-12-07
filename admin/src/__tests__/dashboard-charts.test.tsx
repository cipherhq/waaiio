/**
 * Admin Dashboard PR-2b (requirements r5: F44, F18, F45, F46, F47, S9, S18),
 * rendered against a fake GET /api/admin/dashboard-summary, for every role.
 *
 *   F44  weekly revenue chart: one currency at a time from the server's
 *        weekly series, currency buttons (aria-pressed, remembered on this
 *        computer), "last N weeks" / "last 53 weeks", a text summary
 *   F18  payments per week: successful and failed counts, a text summary
 *   F45  top shops in the chart's currency, admin and finance only; admin's
 *        names open Accounts, finance's names have no link; empty text
 *   F46  latest payments for every role: shop, time on the viewer's clock,
 *        plain status, amount; a row opens that payment in Payments; "See all
 *        payments"; "No recent payments to show"; no customer field shown
 *   F47  support and operations: Latest payments only, full width, no charts
 *   S9   plain SVG (recharts measured 106.07 kB gzip, over C4's 100 kB): no
 *        file in the admin app imports recharts
 *
 * The real SVG is rendered; bars carry their series and value as data
 * attributes (dashboard-weekly-chart.test.tsx covers the drawing itself).
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const h = vi.hoisted(() => ({
  role: 'admin' as string,
  fetch: vi.fn(),
  body: {} as Record<string, unknown>,
  opened: [] as Array<Record<string, unknown>>,
}));
vi.mock('@/lib/supabase', () => ({
  supabase: { auth: { getSession: async () => ({ data: { session: { access_token: 'synthetic-token' } } }) } },
  adminDb: {},
}));
vi.mock('@/components/AdminLayout', () => ({ useAdminSession: () => ({ userId: 'u', email: 'e@example.test', role: h.role }) }));
vi.mock('@/lib/searchHandoff', async importOriginal => {
  const real = await importOriginal<typeof import('@/lib/searchHandoff')>();
  return { ...real, requestOpen: (o: Record<string, unknown>) => { h.opened.push(o); } };
});

import Dashboard, { CHART_CURRENCY_KEY, paymentsSummary, revenueSummary } from '../pages/Dashboard';

const WEEKS = Array.from({ length: 12 }, (_, i) => new Date(Date.UTC(2026, 8, 14 + 7 * i)).toISOString().slice(0, 10));
const week = (w: string, total = 0) => ({ week: w, total, fees: total, plans: 0, customer_payments: total * 10 });
const series = (c: string) => WEEKS.map((w, i) => week(w, c === 'NGN' && i === 11 ? 48200 : c === 'GBP' && i === 10 ? 12.5 : 0));
const line = (currency: string) => ({
  currency, total: 0, fees: 0, plans: 0, messaging: null, reseller_share: 0, reseller_share_basis: 'recorded_before_refunds',
  customer_payments: 0, previous: null, trend: { total: { direction: 'none' } },
});
const counted = (count: number) => ({ count, previous: 0, trend: { direction: 'none' } });
const latestRow = (i: number, o: Record<string, unknown> = {}) => ({
  id: `pay-${i}`, created_at: '2026-12-07T09:30:00.000Z', status: 'success', amount: 1500, refund_amount: 0,
  currency: 'NGN', business_id: 'shop-a', business_name: `Shop ${i}`, ...o,
});

function fixtures(role: string): Record<string, unknown> {
  const money = role === 'admin' || role === 'finance';
  const at = new Date().toISOString();
  return {
    counts: {
      updated_at: at,
      shops: { total: 2, live: 2, suspended: 0, new: counted(0), active_in_period: counted(1) },
      bookings: counted(1), orders: counted(0), tickets_open: 0, booking_channels: { whatsapp: 1, web: 0 }, alerts_recent: [],
    },
    action: { updated_at: at, items: { failed_payments_today: { count: 0, capped: false } } },
    kept: { updated_at: at, by_category: [] },
    latest: {
      updated_at: at, more: true,
      data: [
        latestRow(1),
        latestRow(2, { status: 'failed', amount: 25.5, currency: 'GBP' }),
        latestRow(3, { status: 'refunded', currency: null, amount: 70 }),
        latestRow(4, { status: 'pending', currency: 'CAD', amount: 5 }),
      ],
    },
    ...(money ? {
      money: {
        updated_at: at,
        currencies: ['NGN', 'USD', 'GBP', 'CAD'].map(line), other_currencies: [line('GHS')], not_recorded: null,
        payouts_waiting: { pending: [], held: 0, flagged: 0 }, refunds_waiting: { count: 0, by_currency: [] },
        weekly: {
          from: '2026-09-13T23:00:00.000Z', weeks: WEEKS,
          series: { NGN: series('NGN'), USD: series('USD'), GBP: series('GBP'), CAD: series('CAD') },
          payment_counts: WEEKS.map((w, i) => ({ week: w, success: i === 11 ? 5 : 2, failed: i === 11 ? 1 : 0 })),
        },
        top_shops: {
          NGN: [
            { business_id: 'shop-a', name: 'Mama Put', revenue: 48200, fees: 48200, plans: 0, customer_payments: 3210000 },
            { business_id: 'shop-b', name: 'Glow Salon', revenue: 900, fees: 400, plans: 500, customer_payments: 40000 },
          ],
          USD: [], GBP: [{ business_id: 'shop-c', name: 'London Cuts', revenue: 12.5, fees: 12.5, plans: 0, customer_payments: 625 }], CAD: [],
        },
      },
      owed: { updated_at: at, currencies: {}, refused: [], refused_count: 0 },
    } : {}),
  };
}

const partOf = (url: string) => new URL(url).searchParams.get('part') as string;
const calls = (part: string) => h.fetch.mock.calls.map(([u]) => String(u)).filter(u => partOf(u) === part);
const text = (el: Element | null) => (el?.textContent || '').replace(/ /g, ' ');

beforeEach(() => {
  h.role = 'admin'; h.body = {}; h.opened = [];
  window.localStorage.clear();
  h.fetch.mockReset().mockImplementation(async (url: string) => {
    const part = partOf(url);
    const body = (h.body[part] ?? fixtures(h.role)[part]) as unknown;
    if (body === undefined) return new Response(JSON.stringify({ error: 'Admins and finance only' }), { status: 403 });
    return new Response(JSON.stringify(body), { status: 200 });
  });
  vi.stubGlobal('fetch', h.fetch);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const show = async () => {
  render(
    <MemoryRouter initialEntries={['/dashboard']}>
      <Routes>
        <Route path="/dashboard" element={<Dashboard />} />
        <Route path="/payments" element={<p>Payments page</p>} />
        <Route path="/businesses" element={<p>Accounts page</p>} />
      </Routes>
    </MemoryRouter>,
  );
  await screen.findByTestId('count-shops');
};
/** The values the chart drew for one series, bar by bar. */
const bars = (kind: string, series: string) => [...document.querySelectorAll(`[data-testid="weekly-chart-${kind}"] rect[data-series="${series}"]`)]
  .map(r => Number(r.getAttribute('data-value')));
const titles = (kind: string) => [...document.querySelectorAll(`[data-testid="weekly-chart-${kind}"] rect title`)].map(t => text(t));

describe('weekly revenue chart (F44) for admin and finance', () => {
  for (const role of ['admin', 'finance']) it(`${role}: NGN first, one currency at a time, last 12 weeks, a text summary`, async () => {
    h.role = role; await show();
    const card = await screen.findByTestId('weekly-revenue');
    expect(text(card)).toContain('Waaiio revenue per week — NGN');
    expect(text(card)).toContain('Fees and plans · last 12 weeks · weeks start Monday');
    await screen.findByTestId('weekly-chart-revenue');
    expect(bars('revenue', 'revenue')).toEqual(series('NGN').map(p => p.total));
    expect(titles('revenue')[0]).toMatch(/^Week of 14 Sept?: ₦0$/); // "Sep" or "Sept", by ICU version
    expect(titles('revenue')[11]).toBe('Week of 30 Nov: ₦48,200');
    expect(text(screen.getByTestId('weekly-revenue-summary')))
      .toBe('Waaiio revenue in NGN, last 12 weeks: ₦48,200 in all. Best week: 30 Nov, ₦48,200. 11 weeks with none.');
  });

  it('currency buttons: a labelled group with aria-pressed; switching draws only that currency and is remembered', async () => {
    await show();
    const group = await screen.findByRole('group', { name: 'Chart currency' });
    const buttons = within(group).getAllByRole('button');
    expect(buttons.map(b => b.textContent)).toEqual(['NGN', 'USD', 'GBP', 'CAD']);
    expect(buttons.map(b => b.getAttribute('aria-pressed'))).toEqual(['true', 'false', 'false', 'false']);
    expect(within(group).queryByRole('button', { name: 'GHS' })).toBeNull(); // Other currencies: no button
    fireEvent.click(within(group).getByRole('button', { name: 'GBP' }));
    expect(within(group).getByRole('button', { name: 'GBP' }).getAttribute('aria-pressed')).toBe('true');
    await waitFor(() => expect(bars('revenue', 'revenue')).toEqual(series('GBP').map(p => p.total)));
    expect(titles('revenue')[10]).toBe('Week of 23 Nov: £12.50');
    expect(text(screen.getByTestId('weekly-revenue-summary'))).toContain('Waaiio revenue in GBP, last 12 weeks: £12.50 in all.');
    expect(window.localStorage.getItem(CHART_CURRENCY_KEY)).toBe('GBP');
    cleanup();
    await show();
    const again = await screen.findByRole('group', { name: 'Chart currency' });
    expect(within(again).getByRole('button', { name: 'GBP' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('a currency with nothing says so; "last 53 weeks" for a 53-week range; Other currencies say "no chart"', async () => {
    const f = fixtures('admin').money as any;
    const weeks53 = Array.from({ length: 53 }, (_, i) => new Date(Date.UTC(2025, 11, 1 + 7 * i)).toISOString().slice(0, 10));
    h.body.money = { ...f, weekly: { ...f.weekly, weeks: weeks53, series: { NGN: weeks53.map(w => week(w)), USD: [], GBP: [], CAD: [] }, payment_counts: weeks53.map(w => ({ week: w, success: 0, failed: 0 })) } };
    await show();
    expect(text(await screen.findByTestId('weekly-revenue'))).toContain('last 53 weeks');
    expect(text(screen.getByTestId('weekly-revenue-summary'))).toBe('No Waaiio revenue in NGN in the last 53 weeks.');
    expect(text(screen.getByTestId('other-currencies'))).toContain('No chart for these.');
  });

  it('never two currencies on one chart: every drawn revenue series is one currency\'s own values', async () => {
    await show();
    await screen.findByTestId('weekly-chart-revenue');
    for (const c of ['USD', 'CAD', 'NGN']) {
      fireEvent.click(screen.getByRole('button', { name: c }));
      await waitFor(() => expect(bars('revenue', 'revenue')).toEqual(series(c).map(p => p.total)));
      // One series only, and one bar per week.
      expect(document.querySelectorAll('[data-testid="weekly-chart-revenue"] rect')).toHaveLength(12);
    }
  });
});

describe('chart axis labels (F30): money with its currency sign, counts as plain numbers', () => {
  const axis = (kind: string) => [...document.querySelectorAll(`[data-testid="weekly-chart-${kind}"] > g > text`)].map(t => text(t));
  it('NGN and CAD revenue axes show the currency sign (CAD as "CA$"); the payments axis stays plain; the charts are images described by their summaries', async () => {
    const f = fixtures('admin').money as any;
    const cad = WEEKS.map((w, i) => week(w, i === 3 ? 5000 : 0));
    h.body.money = { ...f, weekly: { ...f.weekly, series: { ...f.weekly.series, CAD: cad } } };
    await show();
    await screen.findByTestId('weekly-chart-revenue');
    expect(axis('revenue')).toEqual(['₦0', '₦24.1K', '₦48.2K']);
    fireEvent.click(screen.getByRole('button', { name: 'CAD' }));
    await waitFor(() => expect(axis('revenue')).toEqual(['CA$0', 'CA$2.5K', 'CA$5K']));
    expect(axis('payments')).toEqual(['0', '2.5', '5']);
    const revenue = screen.getByTestId('weekly-chart-revenue');
    expect(revenue.getAttribute('role')).toBe('img');
    expect(revenue.getAttribute('aria-label')).toBe('Waaiio revenue per week in CAD');
    expect(document.getElementById(revenue.getAttribute('aria-describedby')!)).toBe(screen.getByTestId('weekly-revenue-summary'));
    const payments = screen.getByTestId('weekly-chart-payments');
    expect(payments.getAttribute('role')).toBe('img');
    expect(document.getElementById(payments.getAttribute('aria-describedby')!)).toBe(screen.getByTestId('weekly-payments-summary'));
  });
});

describe('payments per week (F18) for admin and finance', () => {
  for (const role of ['admin', 'finance']) it(`${role}: successful and failed counts per week, all currencies, a text summary`, async () => {
    h.role = role; await show();
    const card = await screen.findByTestId('weekly-payments');
    expect(text(card)).toContain('Payments per week');
    expect(text(card)).toContain('all currencies · last 12 weeks');
    await screen.findByTestId('weekly-chart-payments');
    const want = (fixtures(role).money as any).weekly.payment_counts;
    expect(bars('payments', 'success')).toEqual(want.map((w: any) => w.success));
    expect(bars('payments', 'failed')).toEqual(want.map((w: any) => w.failed));
    expect(text(screen.getByTestId('weekly-payments-summary')))
      .toBe('Payments in every currency, last 12 weeks: 27 successful and 1 failed. This week: 5 successful and 1 failed.');
  });

  it('summaries are plain words (unit)', () => {
    expect(paymentsSummary([])).toBe('Payments in every currency, last 0 weeks: 0 successful and 0 failed.');
    expect(revenueSummary([{ week: '2026-11-30', total: 5 }], 'CAD')).toBe('Waaiio revenue in CAD, last 1 week: CA$5 in all. Best week: 30 Nov, CA$5. No week without revenue.');
  });
});

describe('top shops (F45)', () => {
  it('admin: top shops in the chart currency, revenue and customer payments; a name opens that shop in Accounts', async () => {
    await show();
    const card = await screen.findByTestId('top-shops');
    expect(text(card)).toContain('Top shops — this month');
    expect(text(card)).toContain('Waaiio revenue in NGN (fees and plans)');
    await within(card).findAllByTestId('top-shop');
    const rows = within(card).getAllByTestId('top-shop').map(text);
    expect(rows[0]).toContain('Mama Put');
    expect(rows[0]).toContain('₦48,200');
    expect(rows[0]).toContain('Customer payments ₦3,210,000');
    expect(rows[1]).toContain('Glow Salon');
    fireEvent.click(within(card).getByRole('link', { name: 'Mama Put' }));
    expect(h.opened).toEqual([{ page: 'businesses', id: 'shop-a' }]);
    await screen.findByText('Accounts page');
  });

  it('follows the chart currency, never mixed; empty text per currency and period', async () => {
    await show();
    await within(await screen.findByTestId('top-shops')).findAllByTestId('top-shop');
    fireEvent.click(screen.getByRole('button', { name: 'GBP' }));
    const card = screen.getByTestId('top-shops');
    expect(within(card).getAllByTestId('top-shop').map(text)).toEqual([expect.stringContaining('London Cuts')]);
    expect(text(card)).not.toContain('Mama Put');
    fireEvent.click(screen.getByRole('button', { name: 'USD' }));
    expect(text(screen.getByTestId('top-shops'))).toContain('No revenue in USD this month');
  });

  it('finance: names without links (finance cannot open Accounts)', async () => {
    h.role = 'finance'; await show();
    const card = await screen.findByTestId('top-shops');
    await within(card).findAllByTestId('top-shop');
    expect(text(card)).toContain('Mama Put');
    expect(within(card).queryAllByRole('link')).toHaveLength(0);
  });

  for (const role of ['support', 'operations']) it(`${role}: no top shops, no charts, no money request (Q4 A, F47)`, async () => {
    h.role = role; await show();
    await screen.findByTestId('latest-payments');
    expect(screen.queryByTestId('top-shops')).toBeNull();
    expect(screen.queryByTestId('weekly-revenue')).toBeNull();
    expect(screen.queryByTestId('weekly-payments')).toBeNull();
    expect(calls('money')).toHaveLength(0);
    expect(document.querySelector('svg[data-testid^="weekly-chart-"]')).toBeNull();
  });
});

describe('latest payments (F46, F47, S18) for every role', () => {
  for (const role of ['admin', 'finance', 'support', 'operations']) it(`${role}: shop, time on the viewer's clock, plain status, amount; "See all payments"`, async () => {
    h.role = role; await show();
    const card = await screen.findByTestId('latest-payments');
    const rows = (await within(card).findAllByTestId('latest-payment')).map(text);
    expect(rows).toHaveLength(4);
    expect(rows[0]).toContain('Shop 1');
    expect(rows[0]).toContain('Paid');
    expect(rows[0]).toContain('₦1,500');
    expect(rows[1]).toContain('Failed');
    expect(rows[1]).toContain('£25.50');
    expect(rows[2]).toContain('Refunded');
    expect(rows[2]).toContain('70'); // currency not recorded: a plain number, never a guessed sign
    expect(rows[2]).not.toMatch(/₦|\$|£/);
    expect(rows[3]).toContain('Waiting for payment');
    expect(rows[3]).toContain('CA$5');
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const when = new Date('2026-12-07T09:30:00.000Z').toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: tz });
    expect(rows[0]).toContain(when);
    expect(within(card).getByRole('link', { name: 'See all payments' }).getAttribute('href')).toBe('/payments');
    // Full width for support and operations (no Top shops beside it).
    expect(screen.getByTestId('bottom-row').className.includes('lg:grid-cols-2')).toBe(role === 'admin' || role === 'finance');
  });

  it('a row opens that payment in Payments', async () => {
    h.role = 'support'; await show();
    const card = await screen.findByTestId('latest-payments');
    const [first] = await within(card).findAllByTestId('latest-payment');
    fireEvent.click(within(first).getByRole('link'));
    expect(h.opened).toEqual([{ page: 'payments', id: 'pay-1' }]);
    await screen.findByText('Payments page');
  });

  it('nothing found (e.g. 5 pages of donations for support): "No recent payments to show" and the link, never a fake list', async () => {
    h.role = 'operations';
    h.body.latest = { updated_at: new Date().toISOString(), data: [], more: true };
    await show();
    const card = await screen.findByTestId('latest-payments');
    expect(await within(card).findByText('No recent payments to show')).toBeTruthy();
    expect(within(card).queryAllByTestId('latest-payment')).toHaveLength(0);
    expect(within(card).getByRole('link', { name: 'See all payments' })).toBeTruthy();
  });

  it('a failed read shows the error and Retry, never an empty list', async () => {
    h.body.latest = undefined;
    const base = h.fetch.getMockImplementation()!;
    h.fetch.mockImplementation(async (url: string) => partOf(url) === 'latest'
      ? new Response(JSON.stringify({ error: 'x' }), { status: 503 }) : base(url));
    await show();
    const card = await screen.findByTestId('latest-payments');
    expect(await within(card).findByText("Couldn't load this. Try again.")).toBeTruthy();
    expect(within(card).queryByText('No recent payments to show')).toBeNull();
  });

  it('shows only the dashboard fields: no customer name, email, phone, user id or provider reference', async () => {
    h.body.latest = {
      updated_at: new Date().toISOString(), more: false,
      // A field the server must never send; even if it did, the page shows none of it.
      data: [{ ...latestRow(1), user_id: 'u-secret', gateway_reference: 'pi_secret', customer: { email: 'x@y.z' } }],
    };
    await show();
    const card = await screen.findByTestId('latest-payments');
    await within(card).findAllByTestId('latest-payment');
    expect(text(card)).not.toMatch(/u-secret|pi_secret|x@y\.z/);
  });

  it('loads on the 60 s cadence with the counts (a bounded read)', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      await show();
      await waitFor(() => expect(calls('latest')).toHaveLength(1));
      vi.advanceTimersByTime(60_000);
      await waitFor(() => expect(calls('latest')).toHaveLength(2));
    } finally { vi.useRealTimers(); }
  });
});

describe('charts are plain SVG (S9, C4 fallback)', () => {
  it('no file in the admin app imports recharts (it measured 106.07 kB gzip, over the 100 kB limit)', () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) { if (name !== '__tests__') walk(full); } else if (/\.(t|j)sx?$/.test(name)) files.push(full);
      }
    };
    walk(resolve(__dirname, '..'));
    expect(files.length).toBeGreaterThan(50);
    expect(files.filter(f => /from ['"]recharts/.test(readFileSync(f, 'utf8')))).toEqual([]);
  });
});
