/**
 * Late payment part 3 (L3), F21/F24/F22 — the admin "Late payments" page.
 *
 * The page is a read-only reflection of the records: every label (kind, custody,
 * state, "counts as a sale") is rendered by the server route, this page only
 * displays them. These tests prove it shows the server labels, the Waaiio-held
 * totals, the capped-data banner, the details/history, and the error/empty
 * states — and that the page has NO action that writes. So dismissing the shop's
 * dashboard alert elsewhere cannot change a case: a reload shows the same record,
 * because the list is driven by the records, never by alert state.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({ get: vi.fn(), fetch: vi.fn() }));
vi.mock('@/lib/adminApi', () => ({ adminApiGet: f.get, adminApiFetch: f.fetch }));
// L4 adds actions on an open case, shown only to admin roles (late-payment-actions.test.tsx proves
// them). This file proves the list itself, so the session here has no role and no action renders.
vi.mock('@/components/AdminLayout', () => ({ useAdminSession: () => null }));
vi.mock('@/hooks/useStepUp', () => ({ useStepUp: () => ({ execute: vi.fn(), reset: vi.fn(), submitCode: vi.fn(), isPending: false, state: { phase: 'idle' } }) }));
vi.mock('@/components/StepUpDialog', () => ({ StepUpDialog: () => null }));

import LatePayments from '@/pages/LatePayments';

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** A closed-order, Waaiio-held late case (told shop + Waaiio, not customer). */
const closedCase = {
  id: 'lp-1', payment_id: 'pay-1', business: 'Jollof Palace', order: 'ORD-77',
  kind: 'late', kind_label: 'Closed order', reason: 'order_closed',
  custody_label: 'Held by Waaiio', provider: 'paystack', provider_fee: 150, waaiio_share_taken: null,
  amount: 10000, currency: 'NGN', state: 'open', close_result: null, closed_at: null,
  created_at: '2026-12-10T00:00:00Z', due_date: 'Thursday 17 December',
  told: { shop: true, customer: false, admin: true }, counts_as_sale: false,
  history: [{ at: '2026-12-10T00:00:00Z', role: 'system', from_state: null, to_state: 'open', reference: null, reason: 'order_closed' }],
};
/** An internal_review case keeps its real sale, so the row says "counts as a sale". */
const staffCase = {
  id: 'lp-2', payment_id: 'pay-2', business: 'Suya Spot', order: null,
  kind: 'internal_review', kind_label: 'Staff check', reason: 'two_orders',
  custody_label: 'Not known', provider: 'stripe', provider_fee: null, waaiio_share_taken: null,
  amount: 2500, currency: 'USD', state: 'closed_by_hand', close_result: 'resolved', closed_at: '2026-12-11T00:00:00Z',
  created_at: '2026-12-11T00:00:00Z', due_date: 'Friday 18 December',
  told: { shop: false, customer: false, admin: false }, counts_as_sale: true,
  history: [],
};

const okPayload = (over: Record<string, unknown> = {}) => reply({
  data: [closedCase, staffCase], waaiioHeldByCurrency: { GHS: '500.00' }, truncated: false, ...over,
});

beforeEach(() => {
  f.get.mockReset();
  f.fetch.mockReset();
  // A Response body can be read only once, so hand back a fresh one each call —
  // the reload test fetches twice and must get a readable body both times.
  f.get.mockImplementation(async () => okPayload());
});
afterEach(cleanup);

describe('L3 admin Late payments — read-only list (F21/F24/F22)', () => {
  it('renders the server-rendered labels, amounts, custody, told, due date and the Waaiio-held total', async () => {
    render(<LatePayments />);
    await screen.findByText('Jollof Palace');

    // Kind + custody + status + money, all as the server sent them.
    expect(screen.getByText('Closed order')).toBeInTheDocument();
    expect(screen.getByText('Staff check')).toBeInTheDocument();
    expect(screen.getByText('Held by Waaiio')).toBeInTheDocument();
    expect(screen.getByText('Not known')).toBeInTheDocument();
    expect(screen.getByText('NGN 10000.00')).toBeInTheDocument();
    expect(screen.getByText('USD 2500.00')).toBeInTheDocument();
    expect(screen.getByText('Open')).toBeInTheDocument();
    expect(screen.getByText('Closed by hand')).toBeInTheDocument();
    expect(screen.getByText('ORD-77')).toBeInTheDocument();
    expect(screen.getByText('Thursday 17 December')).toBeInTheDocument();

    // Told summary: shop + Waaiio for the first, nobody yet for the second.
    expect(screen.getByText('shop, Waaiio')).toBeInTheDocument();
    expect(screen.getByText('nobody yet')).toBeInTheDocument();

    // F22: internal_review counts as a sale; the late case does not.
    expect(screen.getByText('counts as a sale')).toBeInTheDocument();

    // F24: Waaiio-held total per currency (distinct from any row amount).
    expect(screen.getByText('Held by Waaiio (open cases)')).toBeInTheDocument();
    expect(screen.getByText('GHS 500.00')).toBeInTheDocument();
  });

  it('shows durable account-number delivery details alongside the existing late-payment list', async () => {
    f.get.mockResolvedValue(okPayload({ data: [{ ...closedCase, notice_route:'account_number',
      notice_delivery: { customer:'Not confirmed (resolved before a send was confirmed)', customer_return:'Told (email)',
        shop:'Told (dashboard)', admin:'Told (admin list)' } }] }));
    render(<LatePayments />);
    await screen.findByText('Handled by account-number route');
    expect(screen.getByText('Customer: Not confirmed (resolved before a send was confirmed)')).toBeInTheDocument();
    expect(screen.getByText('Return: Told (email)')).toBeInTheDocument();
    expect(screen.getByText('Shop: Told (dashboard)')).toBeInTheDocument();
    expect(screen.getByText('Waaiio: Told (admin list)')).toBeInTheDocument();
  });

  it('shows the capped-data banner only when the server reports truncated', async () => {
    f.get.mockResolvedValue(okPayload({ truncated: true }));
    render(<LatePayments />);
    await screen.findByText('Jollof Palace');
    expect(screen.getByText('Showing the newest 999 only.')).toBeInTheDocument();

    cleanup();
    f.get.mockResolvedValue(okPayload({ truncated: false }));
    render(<LatePayments />);
    await screen.findByText('Jollof Palace');
    expect(screen.queryByText('Showing the newest 999 only.')).not.toBeInTheDocument();
  });

  it('Details expands reason / provider / history, and collapses again', async () => {
    render(<LatePayments />);
    await screen.findByText('Jollof Palace');
    const detailButtons = screen.getAllByRole('button', { name: 'Details' });
    fireEvent.click(detailButtons[0]);

    expect(await screen.findByText('order_closed')).toBeInTheDocument(); // reason
    expect(screen.getByText('paystack')).toBeInTheDocument();            // provider
    expect(screen.getByText('History')).toBeInTheDocument();             // history present

    fireEvent.click(screen.getByRole('button', { name: 'Hide' }));
    await waitFor(() => expect(screen.queryByText('History')).not.toBeInTheDocument());
  });

  it('403 shows the no-access message, not an empty list', async () => {
    f.get.mockResolvedValue(reply({ error: 'Unauthorized' }, 403));
    render(<LatePayments />);
    expect(await screen.findByText('You do not have access to late payments.')).toBeInTheDocument();
    expect(screen.queryByText('No late payments.')).not.toBeInTheDocument();
  });

  it('a server error shows the generic failure message', async () => {
    f.get.mockResolvedValue(reply({ error: 'boom' }, 500));
    render(<LatePayments />);
    expect(await screen.findByText('Failed to load late payments.')).toBeInTheDocument();
  });

  it('no records shows the empty state and "Nothing held."', async () => {
    f.get.mockResolvedValue(reply({ data: [], waaiioHeldByCurrency: {}, truncated: false }));
    render(<LatePayments />);
    expect(await screen.findByText('No late payments.')).toBeInTheDocument();
    expect(screen.getByText('Nothing held.')).toBeInTheDocument();
  });
});

describe('L3 admin Late payments — nothing to dismiss; dismissing an alert changes nothing', () => {
  it('is strictly read-only: only GET /api/admin/late-payments, Refresh re-GETs, and no mutating control exists', async () => {
    render(<LatePayments />);
    await screen.findByText('Jollof Palace');

    // Every data call is a GET to the late-payments list; no write helper is used.
    expect(f.get.mock.calls.every(([url]) => url === '/api/admin/late-payments')).toBe(true);
    expect(f.fetch).not.toHaveBeenCalled();

    // The only actions are Refresh and the per-row Details toggle — nothing that
    // dismisses, resolves, marks, deletes, refunds or moves money.
    const labels = screen.getAllByRole('button').map((b) => b.textContent || '');
    expect(labels.some((t) => /dismiss|resolve|mark|delete|refund|approve|settle|pay/i.test(t))).toBe(false);

    const before = f.get.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(f.get.mock.calls.length).toBe(before + 1));
    expect(f.fetch).not.toHaveBeenCalled();
  });

  it('a reload shows the same case unchanged (the list reflects records, not alert state)', async () => {
    render(<LatePayments />);
    await screen.findByText('Jollof Palace');
    const firstRow = () => screen.getByText('Jollof Palace').closest('tr')!;
    expect(within(firstRow()).getByText('NGN 10000.00')).toBeInTheDocument();
    expect(within(firstRow()).getByText('Open')).toBeInTheDocument();

    // An admin dismisses the shop's dashboard alert elsewhere; the record is untouched,
    // so the identical payload comes back and the row is unchanged. waitFor rides out
    // the brief loading state the reload shows before the table re-renders.
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(f.get.mock.calls.length).toBeGreaterThan(1));
    await waitFor(() => {
      expect(within(firstRow()).getByText('NGN 10000.00')).toBeInTheDocument();
      expect(within(firstRow()).getByText('Open')).toBeInTheDocument();
    });
  });
});
