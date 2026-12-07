/**
 * Admin Dashboard UI (requirements r5, PR-2a-2): rendered against a fake
 * GET /api/admin/dashboard-summary. The route itself (role rules, absent-not-
 * zero, donations) is proven in lib/__tests__/admin-dashboard-summary.test.ts.
 *
 * Covers: every role (Q4 A money for admin and finance only; links and quick
 * actions through canSeeTab), the action strip (F37/F22), currency cards with
 * breakdown (F16, F16b, F42, F43, F30), messaging "not checked yet" (S19),
 * trend wording and snapshot counts without trends (F38), empty and error
 * states (F25–F27, F29), the period control (F13–F15), refresh cadence (F28),
 * the header (F40, F41) and the section order (F49). The PR-2b charts, Top
 * shops and Latest payments are in dashboard-charts.test.tsx.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  role: 'admin' as string,
  fetch: vi.fn(),
  fail: new Set<string>(),
  body: {} as Record<string, unknown>,
}));
vi.mock('@/lib/supabase', () => ({
  supabase: { auth: { getSession: async () => ({ data: { session: { access_token: 'synthetic-token' } } }) } },
  adminDb: {},
}));
vi.mock('@/components/AdminLayout', () => ({ useAdminSession: () => ({ userId: 'u', email: 'e@example.test', role: h.role }) }));

import Dashboard, { greetingFor, trendText } from '../pages/Dashboard';

const up = (percent: number) => ({ direction: 'up', percent, capped: false });
const line = (currency: string | null, o: Record<string, unknown> = {}) => ({
  currency, total: 0, fees: 0, plans: 0, messaging: null, reseller_share: 0, reseller_share_basis: 'recorded_before_refunds',
  customer_payments: 0, previous: null, trend: { total: { direction: 'none' } }, ...o,
});
const counted = (count: number, trend: Record<string, unknown> = { direction: 'none' }) => ({ count, previous: 0, trend });

function fixtures(role: string): Record<string, unknown> {
  const money = role === 'admin' || role === 'finance';
  return {
    counts: {
      updated_at: new Date().toISOString(),
      shops: { total: 240, live: 210, suspended: 3, new: counted(4, up(12)), active_in_period: counted(85, { direction: 'down', percent: 8, capped: false }) },
      bookings: counted(412, { direction: 'new' }),
      orders: counted(7, { direction: 'same' }),
      ...(money ? { customers: { basis: 'records', total: 3480, new: counted(20, up(5)) } } : {}),
      tickets_open: 7,
      booking_channels: { whatsapp: 300, web: 112 },
      alerts_recent: [{ id: 'a1', severity: 'critical', title: 'Webhook failing', business_name: 'Mama Put', created_at: new Date().toISOString() }],
      ...(role === 'admin' || role === 'operations' ? { bot_sessions_active: 12 } : {}),
      ...(role === 'admin' ? { users: { total: 500, new: counted(9) } } : {}),
    },
    action: {
      updated_at: new Date().toISOString(),
      items: {
        ...(money ? { refunds_needing_approval: 2, held_payouts: 0, flagged_payouts: 1 } : {}),
        ...(role !== 'finance' ? { shops_waiting_approval: 3, unverified_live_shops: 0 } : {}),
        ...(role === 'admin' ? { pending_verification_documents: 4 } : {}),
        failed_payments_today: { count: 5, capped: false },
      },
    },
    kept: {
      updated_at: new Date().toISOString(),
      by_category: [{ category: 'salon', shops: 10, bookings: 40, ...(money ? { payments: [{ currency: 'NGN', amount: 5000 }, { currency: 'CAD', amount: 5 }] } : {}) }],
      ...(role === 'admin' || role === 'operations' ? { feature_adoption: [{ capability: 'appointment', count: 8 }], capability_overrides: { shops: 2 } } : {}),
      ...(role === 'admin' ? { ai_intent: { total: 10, llm_used: 4, average_confidence: 0.8 } } : {}),
    },
    money: {
      updated_at: new Date().toISOString(),
      currencies: [
        line('NGN', { total: 98200, fees: 48200, plans: 50000, reseller_share: 2000, customer_payments: 3210000, trend: { total: up(12) } }),
        line('USD'),
        line('GBP', { total: 62.5, fees: 12.5, plans: 50, customer_payments: 625, trend: { total: { direction: 'new' } } }),
        line('CAD'),
      ],
      other_currencies: [line('GHS', { total: 120, fees: 120, customer_payments: 1000 })],
      not_recorded: line(null, { total: 3000, fees: 3000 }),
      messaging_status: 'not_checked',
      payouts_waiting: { pending: [{ currency: 'NGN', count: 1, amount: 1000.5 }, { currency: null, count: 1, amount: 20 }], held: 0, flagged: 1 },
      refunds_waiting: { count: 1, by_currency: [{ currency: 'GBP', count: 1, amount: 30 }] },
    },
    owed: { updated_at: new Date().toISOString(), currencies: { NGN: { owed_now: 1500.5, owed_by_shops: 0, shops: 2 } }, refused: [{}], refused_count: 1 },
  };
}

const partOf = (url: string) => new URL(url).searchParams.get('part') as string;
const calls = (part: string) => h.fetch.mock.calls.map(([u]) => String(u)).filter(u => partOf(u) === part);
/** Intl may put a non-breaking space in some locales. */
const text = (el: Element | null) => (el?.textContent || '').replace(/\u00a0/g, ' ');

beforeEach(() => {
  h.role = 'admin'; h.fail = new Set(); h.body = {};
  h.fetch.mockReset().mockImplementation(async (url: string) => {
    const part = partOf(url);
    if (h.fail.has(part)) return new Response(JSON.stringify({ error: "Couldn't load this. Try again." }), { status: 503 });
    const body = (h.body[part] ?? fixtures(h.role)[part]) as unknown;
    if (body === undefined) return new Response(JSON.stringify({ error: 'Admins and finance only' }), { status: 403 });
    return new Response(JSON.stringify(body), { status: 200 });
  });
  vi.stubGlobal('fetch', h.fetch);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const show = async () => {
  render(<MemoryRouter><Dashboard /></MemoryRouter>);
  await screen.findByTestId('count-shops');
};

describe('money cards for admin and finance (F16, F16b, F42, F43, F30, Q4 A)', () => {
  for (const role of ['admin', 'finance']) it(`${role}: four currency cards in order, CAD as "CA$", 0 when empty`, async () => {
    h.role = role; await show();
    await screen.findByTestId('currency-card-NGN');
    const cards = screen.getAllByTestId(/^currency-card-/).map(c => c.getAttribute('data-testid'));
    expect(cards).toEqual(['currency-card-NGN', 'currency-card-USD', 'currency-card-GBP', 'currency-card-CAD']);
    const cad = screen.getByTestId('currency-card-CAD');
    expect(text(cad)).toContain('Waaiio revenue — CAD');
    expect(text(cad)).toContain('CA$0');
    expect(text(cad)).toContain('No payments this month');
    expect(text(screen.getByTestId('currency-card-USD'))).toContain('$0');
  });

  it('NGN card as the Owner example: total, trend, fees · plans · messaging not checked, recorded reseller share, customer payments', async () => {
    await show();
    const ngn = text(await screen.findByTestId('currency-card-NGN'));
    expect(ngn).toContain('₦98,200');
    expect(ngn).toContain('▲ 12% vs last month');
    expect(ngn).toContain('Fees ₦48,200 · Plans ₦50,000 · Messaging: not checked yet');
    expect(ngn).toContain('Recorded reseller share (before refunds) ₦2,000');
    expect(ngn).toContain('Total is fees and plans');
    expect(ngn).toContain('Customer payments ₦3,210,000');
    const gbp = text(screen.getByTestId('currency-card-GBP'));
    expect(gbp).toContain('£62.50');
    expect(gbp).toContain('new this month');
    expect(gbp).toContain('Fees £12.50 · Plans £50');
  });

  it('every card and every other-currency line carries the breakdown; never Trial or "fees waived" (F29)', async () => {
    await show();
    await screen.findByTestId('currency-card-NGN');
    expect(screen.getAllByTestId('breakdown')).toHaveLength(6); // 4 cards + GHS + not recorded
    for (const b of screen.getAllByTestId('breakdown')) expect(text(b)).toContain('Messaging: not checked yet');
    expect(document.body.textContent).not.toMatch(/trial|waived/i);
  });

  it('Other currencies: one line per currency, "Currency not recorded" apart, never added; link to Payments', async () => {
    await show();
    const other = await screen.findByTestId('other-currencies');
    expect(text(within(other).getByTestId('other-GHS'))).toMatch(/GHS .*120/);
    expect(text(within(other).getByTestId('other-not-recorded'))).toContain('Currency not recorded 3,000');
    expect(within(other).getByRole('link', { name: 'See payments' })).toHaveAttribute('href', '/payments');
    expect(screen.getByTestId('refund-note')).toHaveTextContent("Fees are counted in the month the payment was confirmed. A later refund lowers that month's figure.");
  });

  it('a messaging figure, once verified, is shown as a part', async () => {
    const f = fixtures('admin').money as { currencies: Array<Record<string, unknown>> };
    f.currencies[0] = { ...f.currencies[0], messaging: 6500 };
    h.body.money = f;
    await show();
    const ngn = text(await screen.findByTestId('currency-card-NGN'));
    expect(ngn).toContain('Messaging ₦6,500');
    expect(ngn).not.toContain('not checked yet');
  });

  for (const role of ['support', 'operations']) it(`${role}: no money widget and no money request (Q4 A)`, async () => {
    h.role = role; await show();
    await screen.findByTestId('kept-tickets');
    expect(screen.queryByTestId(/^currency-card-/)).toBeNull();
    expect(screen.queryByText('Waaiio revenue')).toBeNull();
    expect(screen.queryByTestId('owed-now')).toBeNull();
    expect(screen.queryByTestId('payouts-waiting')).toBeNull();
    expect(screen.queryByText('Refresh money')).toBeNull();
    expect(calls('money')).toHaveLength(0);
    expect(calls('owed')).toHaveLength(0);
    expect(screen.queryByTestId('count-customers')).toBeNull();
    expect(document.body.textContent).not.toMatch(/₦|£|CA\$/);
  });
});

describe('payouts and refunds waiting (F20, F21)', () => {
  it('owed now per currency, refused shops counted with a link, payout records with NULL currency apart', async () => {
    await show();
    const owed = await screen.findByTestId('owed-now');
    await waitFor(() => expect(text(owed)).toContain('₦1,500.50'));
    expect(text(owed)).toContain('1 shop could not be worked out — see Payouts');
    const payouts = text(screen.getByTestId('payouts-waiting'));
    expect(payouts).not.toMatch(/by hand|automatic/i); // F20b: no paid-by-hand phrase (review B P2-1)
    expect(payouts).toContain('NGN · 1');
    expect(payouts).toContain('₦1,000.50');
    expect(payouts).toContain('Currency not recorded · 1');
    expect(payouts).toContain('Held 0 · Flagged 1');
    expect(text(screen.getByTestId('refunds-waiting'))).toContain('£30');
  });

  it('owed now loads on open and on "Refresh money", never on a timer; money at most every 5 minutes', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    await show();
    await waitFor(() => expect(calls('owed')).toHaveLength(1));
    expect(calls('money')).toHaveLength(1);
    expect(calls('counts')).toHaveLength(1);
    await act(async () => { vi.advanceTimersByTime(60_000); });
    await waitFor(() => expect(calls('counts')).toHaveLength(2));
    expect(calls('action')).toHaveLength(2);
    expect(calls('money')).toHaveLength(1);
    expect(calls('kept')).toHaveLength(1);
    await act(async () => { vi.advanceTimersByTime(4 * 60_000); });
    await waitFor(() => expect(calls('money')).toHaveLength(2));
    expect(calls('kept')).toHaveLength(2);
    expect(calls('owed')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: /Refresh money/ }));
    await waitFor(() => expect(calls('owed')).toHaveLength(2));
    expect(calls('owed')[1]).toContain('refresh=1');
    expect(calls('money').at(-1)).toContain('refresh=1');
  });
});

describe('Needs your action (F37, F22)', () => {
  it('admin: only items above 0, each linking to its page; failed payments today for everyone', async () => {
    await show();
    const strip = await screen.findByTestId('action-strip');
    const links = within(strip).getAllByRole('link').map(a => [text(a), a.getAttribute('href')]);
    expect(links).toEqual([
      ['Refunds needing approval2', '/payments'],
      ['Flagged payouts1', '/payouts'],
      ['Failed payments today5', '/payments'],
      ['Shops waiting for approval3', '/businesses'],
      ['Pending verification reviews4', '/verification'],
    ]);
  });

  it('finance: no shop items (finance cannot open Accounts)', async () => {
    h.role = 'finance'; await show();
    const strip = await screen.findByTestId('action-strip');
    expect(text(strip)).not.toMatch(/Shops waiting|Unverified/);
    expect(text(strip)).toContain('Refunds needing approval');
  });

  it('"Nothing needs your action" when every item is 0; a capped count shows "250+"', async () => {
    h.role = 'support';
    h.body.action = { items: { shops_waiting_approval: 0, unverified_live_shops: 0, failed_payments_today: { count: 0, capped: false } } };
    await show();
    expect(await screen.findByText('Nothing needs your action')).toBeInTheDocument();
    cleanup();
    h.body.action = { items: { failed_payments_today: { count: 250, capped: true } } };
    await show();
    expect(text(await screen.findByTestId('action-strip'))).toContain('Failed payments today250+');
  });
});

describe('counts and trends (F19, F38)', () => {
  it('period counts carry trends; snapshot counts (shops, live, suspended, tickets) do not', async () => {
    await show();
    const shops = text(screen.getByTestId('count-shops'));
    expect(shops).toContain('240');
    expect(shops).toContain('210 live · 3 suspended');
    expect(shops).not.toMatch(/▲|▼|same|new this/);
    expect(text(screen.getByTestId('count-active'))).toContain('▼ 8% vs last month');
    expect(text(screen.getByTestId('count-new-shops'))).toContain('▲ 12% vs last month');
    expect(text(screen.getByTestId('count-bookings'))).toContain('new this month');
    expect(text(screen.getByTestId('count-orders'))).toContain('= same as last month');
    expect(text(screen.getByTestId('count-customers'))).toContain('Customer records');
    expect(text(await screen.findByTestId('kept-tickets'))).not.toMatch(/▲|▼|same/);
  });

  it('trend wording: rounding is the server\'s; capped, about the same, none, and words per period', () => {
    expect(trendText({ direction: 'up', percent: 999, capped: true }, 'this_month')).toBe('▲ 999%+ vs last month');
    expect(trendText({ direction: 'down', percent: 13, capped: false }, 'today')).toBe('▼ 13% vs yesterday');
    expect(trendText({ direction: 'about_same' }, 'last_7_days')).toBe('about the same as the previous 7 days');
    expect(trendText({ direction: 'up', percent: 3, capped: false }, 'last_7_days')).toBe('▲ 3% vs previous 7 days');
    expect(trendText({ direction: 'same' }, 'last_month')).toBe('= same as the month before');
    expect(trendText({ direction: 'new' }, 'today')).toBe('new today');
    expect(trendText({ direction: 'new' }, 'last_7_days')).toBe('new this week');
    expect(trendText({ direction: 'new' }, 'this_year')).toBe('new this year');
    expect(trendText({ direction: 'none' }, 'all_time')).toBe('');
    expect(trendText(null, 'this_month')).toBe('');
  });

  it('a kept section over the size cap says so; the other kept sections still show (F27)', async () => {
    const k = fixtures('admin').kept as Record<string, unknown>;
    k.feature_adoption = { error: 'too_large' };
    k.ai_intent = { total: 10, llm_used: 4, average_confidence: { error: 'too_large' } };
    h.body.kept = k;
    await show();
    expect(text(await screen.findByTestId('kept-adoption'))).toContain('Too much to add up here — see Finance');
    expect(text(screen.getByTestId('kept-categories'))).toContain('salon');
    expect(text(screen.getByTestId('kept-ai'))).not.toContain('avg confidence');
    expect(text(screen.getByTestId('kept-overrides'))).toContain('2');
  });

  it('active shops over the size cap says so, never a smaller number (F27)', async () => {
    const c = fixtures('admin').counts as { shops: Record<string, unknown> };
    c.shops.active_in_period = { error: 'too_large' };
    h.body.counts = c;
    await show();
    expect(text(screen.getByTestId('count-active'))).toContain('Too much to add up here');
  });
});

describe('roles: links, kept sections and quick actions through canSeeTab (F22, F23, F23a)', () => {
  const quick = () => within(screen.getByRole('region', { name: 'Quick actions' })).getAllByRole('link').map(a => a.getAttribute('href'));

  it('admin: every kept section and every quick action', async () => {
    await show();
    await screen.findByTestId('kept-ai');
    for (const id of ['kept-tickets', 'kept-bot-sessions', 'kept-users', 'kept-overrides', 'kept-channels', 'kept-alerts', 'kept-adoption', 'kept-categories']) {
      expect(screen.getByTestId(id)).toBeInTheDocument();
    }
    expect(text(screen.getByTestId('kept-categories'))).toContain('₦5,000 · CA$5');
    expect(quick()).toEqual(['/payouts', '/verification', '/support', '/users', '/finance', '/platform-settings']);
  });

  it('finance: no bot sessions, users, AI or adoption; no "Manage Users"; names without links it cannot open', async () => {
    h.role = 'finance'; await show();
    await screen.findByTestId('kept-categories');
    for (const id of ['kept-bot-sessions', 'kept-users', 'kept-ai', 'kept-adoption']) expect(screen.queryByTestId(id)).toBeNull();
    expect(quick()).toEqual(['/payouts', '/finance']);
    expect(within(screen.getByTestId('count-shops')).queryByRole('link')).toBeNull();
    expect(within(screen.getByTestId('kept-alerts')).queryByRole('link', { name: 'View all' })).toBeNull();
  });

  it('operations: bot sessions and adoption, no users or AI; categories without money; no "Manage Users"', async () => {
    h.role = 'operations'; await show();
    await screen.findByTestId('kept-adoption');
    expect(screen.getByTestId('kept-bot-sessions')).toBeInTheDocument();
    expect(screen.queryByTestId('kept-users')).toBeNull();
    expect(screen.queryByTestId('kept-ai')).toBeNull();
    expect(text(screen.getByTestId('kept-categories'))).not.toContain('Customer payments');
    expect(quick()).toEqual(['/verification']);
    expect(within(screen.getByTestId('count-shops')).getByRole('link')).toHaveAttribute('href', '/businesses');
  });

  it('support: tickets and alerts with View all; quick actions only Support Tickets', async () => {
    h.role = 'support'; await show();
    await screen.findByTestId('kept-alerts');
    expect(within(screen.getByTestId('kept-alerts')).getByRole('link', { name: 'View all' })).toHaveAttribute('href', '/alerts');
    expect(screen.queryByTestId('kept-bot-sessions')).toBeNull();
    expect(quick()).toEqual(['/support']);
  });
});

describe('states (F25, F26, F28)', () => {
  it('a skeleton before the first answer', async () => {
    h.fetch.mockImplementation(() => new Promise(() => {}));
    render(<MemoryRouter><Dashboard /></MemoryRouter>);
    expect((await screen.findAllByTestId('skeleton')).length).toBeGreaterThan(0);
  });

  it('a failed money read shows the error and Retry, never 0; Retry loads it', async () => {
    h.fail.add('money');
    await show();
    const section = screen.getByRole('region', { name: 'Waaiio revenue' });
    await waitFor(() => expect(within(section).getByRole('alert')).toHaveTextContent("Couldn't load this. Try again."));
    expect(within(section).queryByText(/₦0|\$0/)).toBeNull();
    h.fail.delete('money');
    fireEvent.click(within(section).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByTestId('currency-card-NGN')).toBeInTheDocument();
    expect(screen.getByTestId('count-shops')).toBeInTheDocument(); // other widgets still show
  });

  it('a failed reload keeps the last figures and says when they are from', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    await show();
    await screen.findByTestId('currency-card-NGN');
    h.fail.add('money');
    await act(async () => { vi.advanceTimersByTime(5 * 60_000); });
    await waitFor(() => expect(screen.getByTestId('updated-line')).toHaveTextContent(/Couldn't update — showing figures from \d\d:\d\d/));
    expect(text(screen.getByTestId('currency-card-NGN'))).toContain('₦98,200');
  });
});

describe('period and header (F13–F15, F40, F41, F49)', () => {
  it('This month is the default; picking a period reloads with it and keeps the last figures meanwhile', async () => {
    await show();
    const group = screen.getByRole('group', { name: 'Period' });
    expect(within(group).getAllByRole('button').map(b => b.textContent)).toEqual(['Today', 'Last 7 days', 'This month', 'Last month', 'This year', 'All time']);
    expect(within(group).getByRole('button', { name: 'This month' })).toHaveAttribute('aria-pressed', 'true');
    expect(calls('counts')[0]).toContain('period=this_month');
    expect(calls('counts')[0]).toMatch(/tz=[A-Za-z_%2F]+/);
    fireEvent.click(within(group).getByRole('button', { name: 'Last month' }));
    expect(within(group).getByRole('button', { name: 'Last month' })).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => expect(calls('counts').some(u => u.includes('period=last_month'))).toBe(true));
    expect(calls('money').some(u => u.includes('period=last_month'))).toBe(true);
    expect(calls('owed')).toHaveLength(1); // owed is not period-bound and has no timer
    expect(screen.getByTestId('count-shops')).toBeInTheDocument();
    await waitFor(() => expect(text(screen.getByTestId('count-bookings'))).toContain('Bookings last month'));
  });

  it('header: greeting, period and clock, "Updated" counting up', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'], now: Date.now() });
    await show();
    const header = screen.getByTestId('dashboard-header');
    expect(text(header)).toMatch(/Good (morning|afternoon|evening)/);
    expect(text(header)).toMatch(/This month · times in \S+/);
    await waitFor(() => expect(screen.getByTestId('updated-line')).toHaveTextContent('Updated just now'));
    await act(async () => { vi.advanceTimersByTime(3 * 60_000); });
    expect(screen.getByTestId('updated-line')).toHaveTextContent('Updated 3 min ago');
  });

  it('greeting by hour on the viewer\'s clock: 04:59 evening, 05:00 morning, 12:00 afternoon, 18:00 evening', () => {
    // Lagos is UTC+1 all year.
    expect(greetingFor(Date.parse('2026-12-07T03:59:00Z'), 'Africa/Lagos')).toBe('Good evening');
    expect(greetingFor(Date.parse('2026-12-07T04:00:00Z'), 'Africa/Lagos')).toBe('Good morning');
    expect(greetingFor(Date.parse('2026-12-07T10:59:00Z'), 'Africa/Lagos')).toBe('Good morning');
    expect(greetingFor(Date.parse('2026-12-07T11:00:00Z'), 'Africa/Lagos')).toBe('Good afternoon');
    expect(greetingFor(Date.parse('2026-12-07T17:00:00Z'), 'Africa/Lagos')).toBe('Good evening');
  });

  it('section order (F49): header, action, money, charts, counts, waiting, bottom row, kept, quick actions; support without money', async () => {
    const order = () => [...document.querySelectorAll('[data-testid="dashboard-header"], section[aria-labelledby]')]
      .map(el => el.getAttribute('aria-labelledby') ?? 'header');
    await show();
    await screen.findByTestId('currency-card-NGN');
    expect(order()).toEqual(['header', 'needs-action', 'waaiio-revenue', 'weekly-charts', 'key-counts', 'waiting', 'top-shops', 'latest-payments', 'platform', 'quick-actions']);
    cleanup();
    h.role = 'support'; await show();
    expect(order()).toEqual(['header', 'needs-action', 'key-counts', 'latest-payments', 'platform', 'quick-actions']);
  });
});
