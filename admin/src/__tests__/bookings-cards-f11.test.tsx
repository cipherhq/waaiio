/**
 * Admin redesign step 5, PR-4b-1 (F11; Owner Q5 "yes"): the three Bookings
 * cards — Booked value, Paid, Still to pay — for the bookings on the current
 * page, per currency, from the same Paid/Due the rows show; and the
 * "of loaded rows" label on Accounts, Customers and Payments cards when the
 * list was cut short.
 */
import { cleanup, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PaidSummary, PaidSummaryPayment } from '@/lib/paidStatus';
import type { PaidState } from '@/hooks/usePaidSummaries';
import { bookingCards, type BookingCardRow } from '@/components/BookingSummaryCards';
import { formatByCurrency } from '@/lib/moneyByCurrency';
import { ofLoadedRows } from '@/lib/loadedRows';

const h = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/adminApi', () => ({ adminApiGet: h.get, adminApiFetch: h.post, adminJson: async (r: Response) => r.json() }));
vi.mock('@/lib/supabase', () => {
  const from = () => { throw new Error('no browser table reads'); };
  return { adminDb: { from }, supabase: { from, auth: { getSession: async () => ({ data: { session: null } }) } } };
});
vi.mock('@/components/CustomerLinkActions', () => ({ CustomerLinkActions: () => null }));

import Bookings from '@/pages/Bookings';

const pay = (id: string, amount: number, currency = 'GBP', extra: Partial<PaidSummaryPayment> = {}): PaidSummaryPayment => ({
  id, amount, refund_amount: 0, currency, status: 'success', gateway: 'stripe', payment_method: 'card', created_at: '2026-11-15T17:36:00Z', ...extra,
});
function summary(payments: PaidSummaryPayment[], extra: Partial<PaidSummary> = {}): PaidSummary {
  const net: Record<string, number> = {};
  const refunded: Record<string, number> = {};
  for (const p of payments) {
    if (!p.currency) continue;
    if (p.status === 'success') net[p.currency] = (net[p.currency] ?? 0) + Math.max(0, p.amount - p.refund_amount);
    if (p.refund_amount > 0) refunded[p.currency] = (refunded[p.currency] ?? 0) + p.refund_amount;
  }
  for (const k of Object.keys(net)) if (net[k] === 0) delete net[k];
  return { net_paid: net, unknown_currency_paid: 0, refunded, has_refunded_payment: payments.some(p => p.status === 'refunded'), has_unknown_currency: payments.some(p => !p.currency), payments, ...extra };
}
const ready = (s: PaidSummary): PaidState => ({ state: 'ready', summary: s });
const row = (total: number, status: string, s: PaidSummary, currency: string | null = 'GBP'): BookingCardRow => ({ total, currency, status, state: ready(s) });
const show = (cards: ReturnType<typeof bookingCards>) => cards.status === 'ready'
  ? { booked: [...cards.booked.entries()], paid: [...cards.paid.entries()], due: [...cards.due.entries()] } : cards.status;

describe('F11 rules (bookingCards)', () => {
  it('part paid, fully paid and unpaid rows: booked is the totals, paid is net paid, still to pay is Due', () => {
    expect(show(bookingCards([
      row(10, 'confirmed', summary([pay('dep', 2)])),               // part paid, £8 due
      row(20, 'confirmed', summary([pay('a', 20)])),                // fully paid
      row(5, 'pending', summary([])),                               // unpaid, £5 due
    ]))).toEqual({ booked: [['GBP', 35]], paid: [['GBP', 22]], due: [['GBP', 13]] });
  });

  it('Cancelled, Refunded and No charge rows are left out of Booked value; a kept deposit still counts as paid', () => {
    expect(show(bookingCards([
      row(10, 'confirmed', summary([pay('dep', 2)])),
      row(50, 'cancelled', summary([pay('kept', 5)])),                                     // cancelled, deposit kept
      row(30, 'confirmed', summary([pay('r', 30, 'GBP', { status: 'refunded', refund_amount: 30 })])), // refunded
      row(0, 'confirmed', summary([])),                                                    // no charge
    ]))).toEqual({ booked: [['GBP', 10]], paid: [['GBP', 7]], due: [['GBP', 8]] });
  });

  it('a "Check — different currency" row has no Due and is skipped; its money stays in its own currency', () => {
    expect(show(bookingCards([
      row(10, 'confirmed', summary([pay('dep', 2)])),
      row(40, 'confirmed', summary([pay('x', 10, 'USD')])),   // GBP booking paid in USD
    ]))).toEqual({ booked: [['GBP', 50]], paid: [['GBP', 2], ['USD', 10]], due: [['GBP', 8]] });
  });

  it('two currencies are never added together, and lines name their codes', () => {
    const cards = bookingCards([row(10, 'confirmed', summary([pay('a', 4)])), row(1000, 'confirmed', summary([pay('b', 100, 'NGN')]), 'NGN')]);
    expect(show(cards)).toEqual({ booked: [['GBP', 10], ['NGN', 1000]], paid: [['GBP', 4], ['NGN', 100]], due: [['GBP', 6], ['NGN', 900]] });
    if (cards.status !== 'ready') throw new Error('ready');
    expect(formatByCurrency(cards.booked, '')).toEqual(['£10 GBP', '₦1,000 NGN']);
  });

  it('any row still loading shows Loading; any row that failed makes the cards "Couldn\'t load", never 0', () => {
    expect(bookingCards([row(10, 'confirmed', summary([])), { total: 5, currency: 'GBP', status: 'pending', state: { state: 'loading' } }]).status).toBe('loading');
    expect(bookingCards([row(10, 'confirmed', summary([])), { total: 5, currency: 'GBP', status: 'pending', state: { state: 'error' } }]).status).toBe('error');
  });

  it('a page with no bookings is empty, not an error', () => {
    expect(show(bookingCards([]))).toEqual({ booked: [], paid: [], due: [] });
  });
});

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const booking = (id: string, ref: string, total: number, status = 'confirmed') => ({
  id, kind: 'booking', business_id: 'b', business_name: 'Ayodeji', business_category: 'salon', currency: 'GBP', user_id: null, service_id: null, service_name: null,
  customer_name: null, customer_email: null, date: '2026-11-20', time: '10:00', party_size: 1, status, flow_type: 'appointment', total_amount: total, deposit_amount: 2,
  deposit_status: 'paid', guest_name: 'Ayo', guest_phone: null, staff_name: null, reference_code: ref, channel: 'whatsapp', notes: null, special_requests: null,
  created_at: '2026-11-15T17:36:00Z', updated_at: null,
});
const B1 = '11111111-1111-4111-8111-111111111111';
const B2 = '22222222-2222-4222-8222-222222222222';

describe('F11 on the Bookings page', () => {
  beforeEach(() => {
    h.get.mockReset().mockImplementation(async () => reply({ data: { bookings: [booking(B1, 'WA-BK-9994', 10), booking(B2, 'WA-BK-1', 50, 'cancelled')], stays: [] }, truncated: { bookings: false, stays: false } }));
    h.post.mockReset().mockImplementation(async () => reply({ data: { bookings: { [B1]: summary([pay('dep', 2)]), [B2]: summary([pay('kept', 5)]) }, reservations: {}, orders: {} } }));
  });
  afterEach(() => cleanup());

  it('shows Booked value, Paid and Still to pay for this page, from the same paid read as the rows', async () => {
    render(<MemoryRouter><Bookings /></MemoryRouter>);
    const section = await screen.findByRole('region', { name: 'Bookings on this page' });
    const cards = within(section).getAllByTestId('booking-card');
    await within(cards[2]).findByText('£8');
    expect(cards.map(c => c.querySelector('p')?.textContent)).toEqual(['Booked value · this page', 'Paid · this page', 'Still to pay · this page']);
    expect(within(cards[0]).getByText('£10')).toBeTruthy();   // the cancelled £50 is left out
    expect(within(cards[1]).getByText('£7')).toBeTruthy();    // £2 deposit + £5 kept deposit
    expect(within(cards[2]).getByText('£8')).toBeTruthy();
    // no extra reads: one list read, paid summaries only through the existing route
    expect(h.post.mock.calls.every(c => c[0] === '/api/admin/paid-summaries')).toBe(true);
  });

  it('a failed paid read shows "Couldn\'t load" on the cards, never 0', async () => {
    h.post.mockImplementation(async () => reply({ error: 'x' }, 503));
    render(<MemoryRouter><Bookings /></MemoryRouter>);
    const section = await screen.findByRole('region', { name: 'Bookings on this page' });
    expect(await within(section).findAllByText("Couldn't load")).toHaveLength(3);
    expect(within(section).queryByText('£0')).toBeNull();
  });
});

describe('"of loaded rows" (F11)', () => {
  it('labels a card only when the list was cut short', () => {
    expect(ofLoadedRows('Registered', true)).toBe('Registered (of loaded rows)');
    expect(ofLoadedRows('Registered', false)).toBe('Registered');
  });
});
