/**
 * Admin redesign step 2 (F15–F21): a part payment never looks like full
 * payment, and a failed paid read never looks like "Unpaid" or 0.
 * Unit cases for the tag/Paid/Still-to-pay rules, then the real Bookings and
 * Orders pages rendered against the read-only admin routes.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { paidView, paymentLabels, type PaidSummary, type PaidSummaryPayment } from '@/lib/paidStatus';

const h = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/adminApi', () => ({
  adminApiGet: h.get,
  adminApiFetch: h.post,
  adminJson: async (res: Response) => res.json(),
}));
vi.mock('@/lib/supabase', () => {
  const from = () => { throw new Error('pages must not read tables from the browser here'); };
  return { adminDb: { from }, supabase: { from, auth: { getSession: async () => ({ data: { session: null } }) } } };
});
vi.mock('@/components/CustomerLinkActions', () => ({ CustomerLinkActions: () => null }));

import Bookings from '@/pages/Bookings';
import Orders from '@/pages/Orders';

const pay = (id: string, amount: number, extra: Partial<PaidSummaryPayment> = {}): PaidSummaryPayment => ({
  id, amount, refund_amount: 0, currency: 'GBP', status: 'success', gateway: 'stripe', payment_method: 'card', created_at: '2026-11-15T17:36:00Z', ...extra,
});
const summary = (payments: PaidSummaryPayment[], extra: Partial<PaidSummary> = {}): PaidSummary => {
  const net: Record<string, number> = {};
  const refunded: Record<string, number> = {};
  for (const p of payments) {
    if (!p.currency) continue;
    if (p.status === 'success') net[p.currency] = (net[p.currency] ?? 0) + Math.max(0, p.amount - p.refund_amount);
    if (p.refund_amount > 0) refunded[p.currency] = (refunded[p.currency] ?? 0) + p.refund_amount;
  }
  for (const k of Object.keys(net)) if (net[k] === 0) delete net[k];
  return { net_paid: net, unknown_currency_paid: 0, refunded, has_refunded_payment: payments.some(p => p.status === 'refunded'), has_unknown_currency: payments.some(p => !p.currency), payments, ...extra };
};

describe('paidView (F15–F18)', () => {
  it('a £2 deposit on a £10 booking is Part paid with £8 still to pay (WA-BK-9994)', () => {
    expect(paidView(10, 'GBP', 'confirmed', summary([pay('dep', 2)]))).toEqual({ tag: 'part_paid', paid: { GBP: 2 }, due: 8 });
  });
  it('deposit plus balance is Fully paid with nothing to pay', () => {
    expect(paidView(10, 'GBP', 'confirmed', summary([pay('dep', 2), pay('bal', 8)]))).toMatchObject({ tag: 'fully_paid', due: null });
  });
  it('a partial refund takes money off what was paid', () => {
    expect(paidView(10, 'GBP', 'confirmed', summary([pay('p', 10, { refund_amount: 3 })]))).toMatchObject({ tag: 'part_paid', due: 3 });
  });
  it('a fully refunded booking is Refunded, not Unpaid', () => {
    expect(paidView(10, 'GBP', 'confirmed', summary([pay('p', 10, { status: 'refunded', refund_amount: 10 })]))).toMatchObject({ tag: 'refunded', due: null });
  });
  it('a cancelled booking never shows money owed', () => {
    expect(paidView(10, 'GBP', 'cancelled', summary([pay('dep', 2)]))).toEqual({ tag: 'cancelled', paid: { GBP: 2 }, due: null });
    expect(paidView(10, 'GBP', 'cancelled', summary([]))).toMatchObject({ tag: 'cancelled', due: null });
  });
  it('a booking covered by a package session says so and owes nothing (Owner decision 2026-12-04)', () => {
    expect(paidView(100, 'GBP', 'confirmed', summary([], { package_covered: true }))).toEqual({ tag: 'package', paid: {}, due: null });
    // A cancelled booking stays Cancelled even if a redemption row is still active.
    expect(paidView(100, 'GBP', 'cancelled', summary([], { package_covered: true }))).toMatchObject({ tag: 'cancelled' });
  });
  it('a free booking with no payments is No charge', () => {
    expect(paidView(0, 'GBP', 'confirmed', summary([]))).toMatchObject({ tag: 'no_charge', due: null });
  });
  it('nothing paid on a priced booking is Unpaid with the total to pay', () => {
    expect(paidView(10, 'GBP', 'confirmed', summary([]))).toEqual({ tag: 'unpaid', paid: {}, due: 10 });
  });
  it('a payment in another currency, or none, is never summed', () => {
    expect(paidView(10, 'GBP', 'confirmed', summary([pay('p', 2, { currency: 'USD' })]))).toMatchObject({ tag: 'check_currency', due: null });
    expect(paidView(10, 'GBP', 'confirmed', summary([pay('p', 2, { currency: null })], { unknown_currency_paid: 2 }))).toMatchObject({ tag: 'check_currency', due: null });
    expect(paidView(10, null, 'confirmed', summary([pay('p', 2)]))).toMatchObject({ tag: 'check_currency', due: null });
  });
  it('a success payment with no currency refunded in full is Refunded, not Unpaid', () => {
    expect(paidView(10, 'GBP', 'confirmed', summary([pay('p', 10, { currency: null, refund_amount: 10 })]))).toMatchObject({ tag: 'refunded', due: null });
  });
  it('rounds in cents (0.1 + 0.2 style sums do not leave a 1p balance)', () => {
    expect(paidView(0.3, 'GBP', 'confirmed', summary([pay('a', 0.1), pay('b', 0.2)], { net_paid: { GBP: 0.1 + 0.2 } }))).toMatchObject({ tag: 'fully_paid' });
  });
});

describe('paymentLabels (F19)', () => {
  it('Deposit / Balance only with a real deposit (0 < deposit < total) and at most two payments', () => {
    expect(paymentLabels([pay('a', 2), pay('b', 8)], 2, 10)).toEqual(['Deposit', 'Balance']);
    expect(paymentLabels([pay('a', 2), pay('b', 4), pay('c', 4)], 2, 10)).toEqual(['Payment 1', 'Payment 2', 'Payment 3']);
    expect(paymentLabels([pay('a', 10)], 0, 10)).toEqual(['Payment 1']);
    expect(paymentLabels([pay('a', 10)], null, 10)).toEqual(['Payment 1']);
  });
  it('a full payment is never called a deposit when the deposit stored equals the price', () => {
    expect(paymentLabels([pay('a', 10)], 10, 10)).toEqual(['Payment 1']);
  });
  it('a refunded payment is never called the deposit; successful ones are numbered alone', () => {
    expect(paymentLabels([pay('r', 2, { status: 'refunded', refund_amount: 2 }), pay('a', 2), pay('b', 8)], 2, 10)).toEqual(['Refunded payment', 'Deposit', 'Balance']);
    expect(paymentLabels([pay('r', 5, { status: 'refunded', refund_amount: 5 }), pay('a', 10)], 0, 10)).toEqual(['Refunded payment', 'Payment 1']);
  });
});

// ── Rendered pages ──
const BOOKING = '11111111-1111-4111-8111-111111111111';
const STAY = '22222222-2222-4222-8222-222222222222';
const ORDER = '33333333-3333-4333-8333-333333333333';
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const bookingRow = { id: BOOKING, kind: 'booking', business_id: 'biz', business_name: 'Ayodeji', business_category: 'salon', currency: 'GBP', user_id: null, service_id: null, service_name: null, customer_name: null, customer_email: null, date: '2026-11-20', time: '10:00', party_size: 1, status: 'confirmed', flow_type: 'appointment', total_amount: 10, deposit_amount: 2, deposit_status: 'paid', guest_name: 'Ayo', guest_phone: '+447000000001', staff_name: null, reference_code: 'WA-BK-9994', channel: 'whatsapp', notes: null, special_requests: null, created_at: '2026-11-15T17:36:00Z', updated_at: null };
const stayRow = { id: STAY, kind: 'stay', business_id: 'biz2', business_name: 'Stay NG', business_category: 'hotel', currency: 'NGN', user_id: null, customer_name: null, customer_email: null, service_name: null, check_in: '2026-12-01', check_out: '2026-12-03', nights: 2, guests: 2, status: 'cancelled', total_amount: 200, deposit_amount: 100, deposit_status: 'paid', guest_name: 'Stay Guest', guest_phone: '0800', reference_code: 'WA-RS-1', channel: 'whatsapp', notes: null, special_requests: null, created_at: '2026-11-14T00:00:00Z', updated_at: null };
const givingRow = { ...bookingRow, id: '44444444-4444-4444-8444-444444444444', business_category: 'church', guest_name: 'Should Not Show' };

beforeEach(() => {
  h.get.mockReset(); h.post.mockReset();
  h.get.mockImplementation(async (url: string) => {
    if (url === '/api/admin/bookings') return reply({ data: { bookings: [bookingRow, givingRow], stays: [stayRow] }, limit: 999, offset: 0, truncated: { bookings: false, stays: false } });
    if (url === '/api/admin/orders') return reply({ data: [{ id: ORDER, business_id: 'biz', user_id: 'u', business_name: 'Shop', customer_name: 'Cus', customer_email: null, status: 'confirmed', total_amount: 50, currency: 'NGN', items_count: 1, shipping_cost: null, delivery_address: null, delivery_phone: null, notes: null, created_at: '2026-11-11T12:00:00Z', updated_at: null }], truncated: false });
    if (url.startsWith('/api/admin/orders?orderId=')) return reply({ data: { id: ORDER, business_id: 'biz', user_id: 'u', business_name: 'Shop', customer_name: 'Cus', status: 'confirmed', total_amount: 50, currency: 'NGN', items_count: 1, created_at: '2026-11-11T12:00:00Z', items: [] } });
    return reply({ error: 'unexpected' }, 500);
  });
  h.post.mockImplementation(async (url: string, body: Record<string, string[]>) => {
    if (url !== '/api/admin/paid-summaries') return reply({ error: 'unexpected' }, 500);
    const data: Record<string, Record<string, PaidSummary>> = { bookings: {}, reservations: {}, orders: {} };
    for (const id of body.bookingIds || []) data.bookings[id] = summary([pay('dep', 2)]);
    for (const id of body.reservationIds || []) data.reservations[id] = summary([pay('st', 100, { currency: 'NGN' })]);
    for (const id of body.orderIds || []) data.orders[id] = summary([pay('o1', 20, { currency: 'NGN' }), pay('o2', 30, { currency: 'NGN' })]);
    return reply({ data });
  });
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(cleanup);

const rowOf = async (text: string) => (await screen.findByText(text)).closest('tr')!;

describe('Bookings page (F15–F21, F29)', () => {
  it('loads rows from the read-only route and shows Total, Paid, Still to pay and the tag', async () => {
    render(<Bookings />);
    const row = await rowOf('Ayo');
    await within(row).findByText('Part paid');
    expect(within(row).getByText('£10')).toBeInTheDocument();
    expect(within(row).getByText('£2')).toBeInTheDocument();
    expect(within(row).getByText('£8')).toBeInTheDocument();
    expect(h.get).toHaveBeenCalledWith('/api/admin/bookings');
  });

  it('asks only for the rows on screen, by kind', async () => {
    render(<Bookings />);
    await rowOf('Ayo');
    await waitFor(() => expect(h.post).toHaveBeenCalled());
    const body = h.post.mock.calls[0][1];
    expect(body).toEqual({ bookingIds: [BOOKING], reservationIds: [STAY] });
  });

  it('a cancelled stay with money paid says so and owes nothing', async () => {
    render(<Bookings />);
    const row = await rowOf('Stay Guest');
    expect(await within(row).findByText(/Cancelled · .*100.* paid, not refunded here/)).toBeInTheDocument();
    expect(within(row).getAllByText('—').length).toBeGreaterThan(0);
  });

  it('leaves out Giving organisations, as before', async () => {
    render(<Bookings />);
    await rowOf('Ayo');
    expect(screen.queryByText('Should Not Show')).not.toBeInTheDocument();
  });

  it('a package-covered booking shows "Covered by package" with nothing still to pay', async () => {
    h.post.mockImplementation(async () => reply({ data: { bookings: { [BOOKING]: summary([], { package_covered: true }) }, reservations: { [STAY]: summary([]) }, orders: {} } }));
    render(<Bookings />);
    const row = await rowOf('Ayo');
    expect(await within(row).findByText('Covered by package')).toBeInTheDocument();
    expect(within(row).queryByText('Unpaid')).not.toBeInTheDocument();
    expect(within(row).queryByText('£10', { selector: '.text-amber-700' })).not.toBeInTheDocument();
  });

  it('a failed paid read shows "Couldn\'t load", never Unpaid or 0', async () => {
    h.post.mockImplementation(async () => reply({ error: 'Unable' }, 503));
    render(<Bookings />);
    const row = await rowOf('Ayo');
    expect(await within(row).findAllByText("Couldn't load")).toHaveLength(2);
    expect(within(row).queryByText('Unpaid')).not.toBeInTheDocument();
    expect(within(row).queryByText('£0')).not.toBeInTheDocument();
  });

  it('a failed list read is an error with retry, not "No bookings found"', async () => {
    h.get.mockImplementationOnce(async () => reply({ error: 'Unable to load bookings. Please retry.' }, 503));
    render(<Bookings />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to load bookings');
    expect(screen.queryByText('No bookings found')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Retry loading bookings'));
    await rowOf('Ayo');
  });

  it('says when the list is capped', async () => {
    h.get.mockImplementation(async () => reply({ data: { bookings: [bookingRow], stays: [] }, truncated: { bookings: true, stays: false } }));
    render(<Bookings />);
    expect(await screen.findByText(/Showing the latest 999 bookings/)).toBeInTheDocument();
  });

  it('a reply that leaves an id out shows "Couldn\'t load" for that row', async () => {
    h.post.mockImplementation(async () => reply({ data: { bookings: {}, reservations: {}, orders: {} } }));
    render(<Bookings />);
    const row = await rowOf('Ayo');
    expect(await within(row).findAllByText("Couldn't load")).toHaveLength(2);
  });

  it('the detail panel lists each payment and what is still to pay', async () => {
    render(<Bookings />);
    fireEvent.click(await rowOf('Ayo'));
    expect(await screen.findByText('What the customer owes')).toBeInTheDocument();
    // The booking has a deposit and one payment, so it is labelled Deposit (F19).
    expect(screen.getByText(/^Deposit · /)).toBeInTheDocument();
    // The table header and the panel both say "Total".
    expect(screen.getAllByText('Total')).toHaveLength(2);
    // The table header, the panel and the F11 "Still to pay · this page" card all say "Still to pay".
    expect(screen.getAllByText('Still to pay')).toHaveLength(3);
    expect(screen.queryByText('Deposit Status')).not.toBeInTheDocument();
  });

  it('an open panel follows the refreshed row (a booking cancelled meanwhile owes nothing)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(<Bookings />);
      fireEvent.click(await rowOf('Ayo'));
      expect(await screen.findByText('What the customer owes')).toBeInTheDocument();
      const panel = () => screen.getByText('What the customer owes').parentElement!;
      await waitFor(() => expect(within(panel()).getByText('Part paid')).toBeInTheDocument());
      // The booking is cancelled; the next 60-second refresh brings the new status.
      const cancelled = { ...bookingRow, status: 'cancelled' };
      h.get.mockImplementation(async () => reply({ data: { bookings: [cancelled], stays: [] }, truncated: { bookings: false, stays: false } }));
      await act(async () => { vi.advanceTimersByTime(60_000); });
      await waitFor(() => expect(within(panel()).getByText(/^Cancelled/)).toBeInTheDocument());
      expect(within(panel()).queryByText('Part paid')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('an open panel keeps its paid amount fresh even after its row leaves the page', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let paidNow = 2;
      h.post.mockImplementation(async (_url: string, body: Record<string, string[]>) => reply({ data: {
        bookings: Object.fromEntries((body.bookingIds || []).map(id => [id, summary([pay('dep', paidNow)])])),
        reservations: Object.fromEntries((body.reservationIds || []).map(id => [id, summary([])])),
        orders: {},
      } }));
      render(<Bookings />);
      fireEvent.click(await rowOf('Ayo'));
      const panel = () => screen.getByText('What the customer owes').parentElement!;
      await waitFor(() => expect(within(panel()).getByText('Part paid')).toBeInTheDocument());
      // The row leaves the page (a filter here; in real use, newer bookings pushing it to page 2).
      fireEvent.change(screen.getAllByRole('combobox')[0], { target: { value: 'cancelled' } });
      paidNow = 10;                                             // the balance is paid meanwhile
      await act(async () => { vi.advanceTimersByTime(60_000); });
      await waitFor(() => expect(within(panel()).getByText('Fully paid')).toBeInTheDocument());
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows "currency unavailable" instead of guessing NGN', async () => {
    h.get.mockImplementation(async () => reply({ data: { bookings: [{ ...bookingRow, currency: null }], stays: [] }, truncated: { bookings: false, stays: false } }));
    render(<Bookings />);
    expect(await screen.findByText('10 (currency unavailable)')).toBeInTheDocument();
  });
});

describe('Orders page (F15–F21)', () => {
  it('a row never stays on Loading… when the screen changes before the reply', async () => {
    // The first reply is held; the list is filtered away and back before it arrives.
    let release!: () => void;
    const held = new Promise<void>(r => { release = r; });
    const answer = h.post.getMockImplementation()!;
    h.post.mockImplementationOnce(async (url: string, body: Record<string, string[]>) => { await held; return answer(url, body); });
    render(<Orders />);
    await screen.findByRole('cell', { name: 'Shop' });
    const status = (await screen.findAllByRole('combobox'))[0];
    fireEvent.change(status, { target: { value: 'cancelled' } });
    fireEvent.change(status, { target: { value: 'all' } });
    release();
    const row = (await screen.findByRole('cell', { name: 'Shop' })).closest('tr')!;
    expect(await within(row).findByText('Fully paid')).toBeInTheDocument();
    expect(within(row).queryByText('Loading…')).not.toBeInTheDocument();
  });

  it('shows Paid and Fully paid for an order paid in two payments', async () => {
    render(<Orders />);
    const row = (await screen.findByRole('cell', { name: 'Shop' })).closest('tr')!;
    expect(await within(row).findByText('Fully paid')).toBeInTheDocument();
    expect(h.post).toHaveBeenCalledWith('/api/admin/paid-summaries', { orderIds: [ORDER] });
  });

  it('opening an order reads its paid amount again (it may have changed)', async () => {
    let second = 30;
    h.post.mockImplementation(async (_url: string, body: Record<string, string[]>) => reply({ data: { bookings: {}, reservations: {}, orders: Object.fromEntries((body.orderIds || []).map(id => [id, summary([pay('o1', 20, { currency: 'NGN' }), pay('o2', second, { currency: 'NGN' })])])) } }));
    render(<Orders />);
    const row = (await screen.findByRole('cell', { name: 'Shop' })).closest('tr')!;
    expect(await within(row).findByText('Fully paid')).toBeInTheDocument();
    second = 0;                                   // the second payment was refunded meanwhile
    fireEvent.click(screen.getByRole('cell', { name: 'Shop' }));
    expect(await within(row).findByText('Part paid')).toBeInTheDocument();
  });

  it('opening an order updates its list row too (cancelled meanwhile: no balance in the table)', async () => {
    h.post.mockImplementation(async (_url: string, body: Record<string, string[]>) => reply({ data: { bookings: {}, reservations: {}, orders: Object.fromEntries((body.orderIds || []).map(id => [id, summary([pay('o1', 20, { currency: 'NGN' })])])) } }));
    const base = h.get.getMockImplementation()!;
    h.get.mockImplementation(async (url: string) => url.startsWith('/api/admin/orders?orderId=')
      ? reply({ data: { id: ORDER, business_id: 'biz', user_id: 'u', business_name: 'Shop', customer_name: 'Cus', status: 'cancelled', total_amount: 50, currency: 'NGN', items_count: 1, created_at: '2026-11-11T12:00:00Z', items: [] } })
      : base(url));
    render(<Orders />);
    const row = (await screen.findByRole('cell', { name: 'Shop' })).closest('tr')!;
    expect(await within(row).findByText('Part paid')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('cell', { name: 'Shop' }));
    await screen.findByText('What the customer owes');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    const after = (await screen.findByRole('cell', { name: 'Shop' })).closest('tr')!;
    // Both the order status tag (plain words, F12) and the payment tag now say "Cancelled".
    expect(await within(after).findAllByText(/^Cancelled/)).toHaveLength(2);
    expect(within(after).queryByText('Part paid')).not.toBeInTheDocument();
  });

  it('the order panel lists both payments as Payment 1 and Payment 2', async () => {
    render(<Orders />);
    fireEvent.click(await screen.findByRole('cell', { name: 'Shop' }));
    expect(await screen.findByText('What the customer owes')).toBeInTheDocument();
    expect(await screen.findByText(/^Payment 1 · /)).toBeInTheDocument();
    expect(screen.getByText(/^Payment 2 · /)).toBeInTheDocument();
  });
});
