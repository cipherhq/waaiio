/**
 * Admin redesign step 4 (requirements r5 F7–F10, S4): the top-bar quick search
 * and the hand-over that opens the picked record on its page.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { MemoryRouter, Route, Routes, useLocation, useNavigationType } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn(), session: null as null | { userId: string; email: string; role: string } }));
vi.mock('@/components/AdminLayout', async orig => ({ ...(await orig() as object), useAdminSession: () => h.session }));
vi.mock('@/lib/adminApi', () => ({ adminApiFetch: h.post, adminApiGet: h.get, adminJson: async (r: Response) => r.json() }));
vi.mock('@/lib/supabase', () => {
  const from = () => { throw new Error('no browser table reads here'); };
  return { adminDb: { from }, supabase: { from, auth: { getSession: async () => ({ data: { session: null } }) } } };
});
vi.mock('@/components/CustomerLinkActions', () => ({ CustomerLinkActions: () => null }));

import { QuickSearch } from '@/components/QuickSearch';
import { requestOpen, requestSeeAll, takeOpen, takeSeeAll } from '@/lib/searchHandoff';
import { useSearchOpen } from '@/hooks/useSearchOpen';
import Bookings from '@/pages/Bookings';
import Orders from '@/pages/Orders';

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const RESULTS = {
  groups: ['customers', 'records'],
  results: {
    customers: [{ group: 'customers', id: 'u1', title: 'Ada Obi', detail: 'ada@example.invalid · •••• 5678' }],
    records: [
      { group: 'records', id: '11111111-1111-4111-8111-111111111111', kind: 'booking', title: 'WA-BK-9994', detail: 'Booking · Ayodeji · confirmed' },
      { group: 'records', id: '33333333-3333-4333-8333-333333333333', kind: 'order', title: 'WA-OR-1', detail: 'Order · Shop · paid' },
    ],
  },
};

function Where() { const l = useLocation(); const how = useNavigationType(); return <p data-testid="where" data-how={how}>{l.pathname}{l.search}</p>; }
function renderSearch(extra?: ReactElement, at = '/dashboard') {
  return render(<MemoryRouter initialEntries={[at]}><QuickSearch />{extra}<Where /></MemoryRouter>);
}
const input = () => screen.getByRole('combobox', { name: /Search shops, customers, bookings and payments/ });

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  h.post.mockReset().mockImplementation(async () => reply(RESULTS));
  h.get.mockReset();
  h.session = null;
  for (const page of ['bookings', 'orders', 'customers', 'payments', 'businesses'] as const) { takeOpen(page); takeSeeAll(page); }
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

async function typeAndWait(text: string) {
  fireEvent.change(input(), { target: { value: text } });
  await act(async () => { vi.advanceTimersByTime(260); });
}

describe('F7: the search box', () => {
  it('"/" focuses it, but not while typing in another field', () => {
    render(<MemoryRouter><QuickSearch /><input aria-label="other" /></MemoryRouter>);
    fireEvent.keyDown(document.body, { key: '/' });
    expect(document.activeElement).toBe(input());
    const other = screen.getByLabelText('other');
    other.focus();
    fireEvent.keyDown(other, { key: '/' });
    expect(document.activeElement).toBe(other);
  });

  it('keeps the text to 64 characters', () => {
    renderSearch();
    expect(input()).toHaveAttribute('maxLength', '64');
  });
});

describe('S4: when it asks the server', () => {
  it('does not search under 2 characters', async () => {
    renderSearch();
    await typeAndWait('a');
    expect(h.post).not.toHaveBeenCalled();
  });

  it('waits for a pause, sends one POST with the last text, and cancels the earlier request', async () => {
    renderSearch();
    fireEvent.change(input(), { target: { value: 'Ad' } });
    await act(async () => { vi.advanceTimersByTime(100); });
    fireEvent.change(input(), { target: { value: 'Ada' } });
    await act(async () => { vi.advanceTimersByTime(260); });
    expect(h.post).toHaveBeenCalledTimes(1);
    expect(h.post.mock.calls[0][0]).toBe('/api/admin/search');
    expect(h.post.mock.calls[0][1]).toEqual({ q: 'Ada' });
    expect(h.post.mock.calls[0][2]).toBe('POST');
    const firstSignal = h.post.mock.calls[0][3] as AbortSignal;
    fireEvent.change(input(), { target: { value: 'Adaeze' } });
    expect(firstSignal.aborted).toBe(true);
  });

  it('a late reply to an earlier text never replaces the newer results', async () => {
    let releaseOld: (r: Response) => void = () => {};
    h.post.mockImplementationOnce(() => new Promise<Response>(resolve => { releaseOld = resolve; }));
    renderSearch();
    await typeAndWait('Ad');
    await typeAndWait('Ada');
    await screen.findByRole('option', { name: /WA-OR-1/ });
    await act(async () => { releaseOld(reply({ groups: ['customers'], results: { customers: [{ group: 'customers', id: 'old', title: 'Stale Result', detail: null }] } })); });
    expect(screen.queryByText('Stale Result')).toBeNull();
    expect(screen.getByRole('option', { name: /WA-OR-1/ })).toBeTruthy();
  });
});

describe('F8/F9: results', () => {
  it('shows only the groups the server returned, with their results', async () => {
    renderSearch();
    await typeAndWait('Ada');
    const list = await screen.findByRole('listbox', { name: 'Search results' });
    expect(within(list).getByRole('group', { name: 'Customers' })).toBeTruthy();
    expect(within(list).getByRole('group', { name: 'Bookings & orders' })).toBeTruthy();
    expect(within(list).queryByRole('group', { name: 'Payments' })).toBeNull();
    expect(within(list).getAllByRole('option').map(o => o.textContent)).toEqual([
      'Ada Obiada@example.invalid · •••• 5678', 'WA-BK-9994Booking · Ayodeji · confirmed', 'WA-OR-1Order · Shop · paid',
    ]);
  });

  it('a role with no search groups is told so, not shown "No matches"', async () => {
    h.post.mockImplementation(async () => reply({ groups: [], results: {} }));
    renderSearch();
    await typeAndWait('pi_123');
    expect(await screen.findByText("Search isn't available for your role yet.")).toBeTruthy();
  });

  it('Enter during the pause after new typing never opens a result of the earlier text', async () => {
    renderSearch();
    await typeAndWait('WA-OR');
    await screen.findByRole('option', { name: /WA-OR-1/ });
    fireEvent.change(input(), { target: { value: 'Ada Obi' } });
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(screen.getByTestId('where').textContent).toBe('/dashboard');
    expect(takeOpen('bookings')).toBeNull();
    expect(screen.queryByRole('option')).toBeNull();
  });

  it('closes when keyboard focus leaves the search box', async () => {
    renderSearch(<button type="button">elsewhere</button>);
    input().focus();
    await typeAndWait('Ada');
    await screen.findByRole('listbox', { name: 'Search results' });
    fireEvent.blur(input(), { relatedTarget: screen.getByRole('button', { name: 'elsewhere' }) });
    expect(screen.queryByRole('listbox', { name: 'Search results' })).toBeNull();
    expect(input()).toHaveAttribute('aria-expanded', 'false');
  });

  it('the highlighted result is readable in dark mode too', async () => {
    renderSearch();
    await typeAndWait('Ada');
    const [first] = await screen.findAllByRole('option');
    expect(first).toHaveAttribute('aria-selected', 'true');
    expect(first.className).toContain('dark:bg-gray-700');
  });

  it('a failed search says so', async () => {
    h.post.mockImplementation(async () => reply({ error: 'x' }, 503));
    renderSearch();
    await typeAndWait('Ada');
    expect(await screen.findByRole('alert')).toHaveTextContent('Search is unavailable');
  });
});

describe('F10: picking a result opens the record on its page', () => {
  it('arrow keys and Enter pick; the page address carries no search text or id', async () => {
    renderSearch();
    await typeAndWait('Ada');
    await screen.findByRole('listbox', { name: 'Search results' });
    fireEvent.keyDown(input(), { key: 'ArrowDown' });
    expect(input()).toHaveAttribute('aria-activedescendant');
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(screen.getByTestId('where').textContent).toBe('/bookings');
    expect(takeOpen('bookings')).toEqual({ page: 'bookings', id: '11111111-1111-4111-8111-111111111111', kind: 'booking' });
    expect((input() as HTMLInputElement).value).toBe('');
  });

  it('clicking an order goes to Orders with that order waiting', async () => {
    renderSearch();
    await typeAndWait('WA-OR');
    fireEvent.mouseDown(await screen.findByRole('option', { name: /WA-OR-1/ }));
    expect(screen.getByTestId('where').textContent).toBe('/orders');
    expect(screen.getByTestId('where').dataset.how).toBe('PUSH');
    expect(takeOpen('orders')).toEqual({ page: 'orders', id: '33333333-3333-4333-8333-333333333333' });
  });

  it('picking a record on the page already open adds no extra history entry', async () => {
    renderSearch(undefined, '/orders');
    await typeAndWait('WA-OR');
    fireEvent.mouseDown(await screen.findByRole('option', { name: /WA-OR-1/ }));
    expect(screen.getByTestId('where').textContent).toBe('/orders');
    expect(screen.getByTestId('where').dataset.how).toBe('REPLACE');
  });

  it('useSearchOpen hands a pick over once the page is ready, and again for a new pick while on screen', () => {
    const seen: string[] = [];
    function Probe({ ready }: { ready: boolean }) { useSearchOpen('customers', ready, o => seen.push(o.id)); return null; }
    requestOpen({ page: 'customers', id: 'first' });
    const { rerender } = render(<Probe ready={false} />);
    expect(seen).toEqual([]);
    rerender(<Probe ready />);
    expect(seen).toEqual(['first']);
    act(() => { requestOpen({ page: 'customers', id: 'second' }); });
    expect(seen).toEqual(['first', 'second']);
    act(() => { requestOpen({ page: 'orders', id: 'other-page' }); });
    expect(seen).toEqual(['first', 'second']);
  });
});

describe('F10: "See all"', () => {
  it('shows one link per returned group with results, and two for bookings & orders', async () => {
    renderSearch();
    await typeAndWait('Ada');
    await screen.findByRole('listbox', { name: 'Search results' });
    expect(screen.getAllByRole('button', { name: /^See all in / }).map(b => b.textContent)).toEqual([
      'See all in Customers', 'See all in Bookings', 'See all in Orders',
    ]);
  });

  it('a Bookings or Orders link shows only when that kind was found', async () => {
    h.post.mockImplementation(async () => reply({ groups: ['customers', 'records'], results: { customers: [], records: [RESULTS.results.records[0]] } }));
    renderSearch();
    await typeAndWait('WA-BK');
    await screen.findByRole('listbox', { name: 'Search results' });
    expect(screen.getAllByRole('button', { name: /^See all in / }).map(b => b.textContent)).toEqual(['See all in Bookings']);
  });

  it('the links are readable in dark mode, and Escape on a link closes the results', async () => {
    renderSearch();
    await typeAndWait('Ada');
    const link = await screen.findByRole('button', { name: 'See all in Orders' });
    expect(link.className).toContain('dark:text-indigo-300');
    link.focus();
    fireEvent.keyDown(link, { key: 'Escape' });
    expect(screen.queryByRole('listbox', { name: 'Search results' })).toBeNull();
    expect(document.activeElement).toBe(input());
  });

  it('"See all" for the page already open fills its box at once, without a new history entry', async () => {
    h.get.mockImplementation(async () => reply({ data: [], truncated: false }));
    render(<MemoryRouter initialEntries={['/orders']}><QuickSearch /><Routes><Route path="/orders" element={<Orders />} /></Routes><Where /></MemoryRouter>);
    const box = await screen.findByRole('searchbox', { name: /Search by reference, customer or shop/ });
    await typeAndWait('Ada');
    fireEvent.click(await screen.findByRole('button', { name: 'See all in Orders' }));
    expect(box).toHaveValue('Ada');
    expect(screen.getByTestId('where').dataset.how).toBe('REPLACE');
  });

  it('no "See all" when nothing matched or the role has no groups', async () => {
    h.post.mockImplementation(async () => reply({ groups: ['customers'], results: { customers: [] } }));
    renderSearch();
    await typeAndWait('zzz');
    await screen.findByText('No matches.');
    expect(screen.queryByRole('button', { name: /^See all/ })).toBeNull();
  });

  it('finance gets no "See all in Payments" (its name/email matches are not in the list); each result still opens', async () => {
    h.session = { userId: 'me', email: 'me@example.test', role: 'finance' };
    h.post.mockImplementation(async () => reply({ groups: ['payments'], results: { payments: [{ group: 'payments', id: 'p1', title: '100 GBP', detail: 'Shop · stripe · success' }] } }));
    renderSearch();
    await typeAndWait('Adaeze');
    const option = await screen.findByRole('option', { name: /100 GBP/ });
    expect(screen.queryByRole('button', { name: /^See all/ })).toBeNull();
    fireEvent.mouseDown(option);
    expect(screen.getByTestId('where').textContent).toBe('/payments');
    expect(takeOpen('payments')).toEqual({ page: 'payments', id: 'p1' });
  });

  it('other roles keep "See all in Payments"', async () => {
    h.session = { userId: 'me', email: 'me@example.test', role: 'support' };
    h.post.mockImplementation(async () => reply({ groups: ['payments'], results: { payments: [{ group: 'payments', id: 'p1', title: '100 GBP', detail: null }] } }));
    renderSearch();
    await typeAndWait('pi_ref');
    expect(await screen.findByRole('button', { name: 'See all in Payments' })).toBeInTheDocument();
  });

  it('opens the page with the text handed over in memory, never in the address', async () => {
    renderSearch();
    await typeAndWait('Ada');
    fireEvent.click(await screen.findByRole('button', { name: 'See all in Orders' }));
    expect(screen.getByTestId('where').textContent).toBe('/orders');
    expect(takeSeeAll('orders')).toBe('Ada');
    expect(takeSeeAll('orders')).toBeNull();
    expect((input() as HTMLInputElement).value).toBe('');
  });
});

describe('F10 on the pages', () => {
  const BOOKING = '11111111-1111-4111-8111-111111111111';
  const OLD = '99999999-9999-4999-8999-999999999999';
  const row = (id: string, ref: string) => ({ id, kind: 'booking', business_id: 'b', business_name: 'Ayodeji', business_category: 'salon', currency: 'GBP', user_id: null, service_id: null, service_name: null, customer_name: null, customer_email: null, date: '2026-11-20', time: '10:00', party_size: 1, status: 'confirmed', flow_type: 'appointment', total_amount: 10, deposit_amount: 2, deposit_status: 'paid', guest_name: 'Ayo', guest_phone: null, staff_name: null, reference_code: ref, channel: 'whatsapp', notes: null, special_requests: null, created_at: '2026-11-15T17:36:00Z', updated_at: null });
  beforeEach(() => {
    h.post.mockImplementation(async (url: string) => url === '/api/admin/paid-summaries' ? reply({ data: { bookings: {}, reservations: {}, orders: {} } }) : reply(RESULTS));
  });

  it('Bookings opens a picked booking that is in the list', async () => {
    h.get.mockImplementation(async () => reply({ data: { bookings: [row(BOOKING, 'WA-BK-9994')], stays: [] }, truncated: { bookings: false, stays: false } }));
    requestOpen({ page: 'bookings', id: BOOKING, kind: 'booking' });
    render(<MemoryRouter><Bookings /></MemoryRouter>);
    expect(await screen.findByText('Booking Details')).toBeTruthy();
    expect(screen.getAllByText('WA-BK-9994').length).toBeGreaterThan(0);
  });

  it('Bookings loads a picked booking older than the list by its id', async () => {
    h.get.mockImplementation(async (url: string) => url.startsWith('/api/admin/bookings?id=')
      ? reply({ data: { bookings: [row(OLD, 'WA-BK-OLD')], stays: [] }, truncated: { bookings: false, stays: false } })
      : reply({ data: { bookings: [row(BOOKING, 'WA-BK-9994')], stays: [] }, truncated: { bookings: false, stays: false } }));
    requestOpen({ page: 'bookings', id: OLD, kind: 'booking' });
    render(<MemoryRouter><Bookings /></MemoryRouter>);
    expect(await screen.findByText('Booking Details')).toBeTruthy();
    expect(h.get).toHaveBeenCalledWith(`/api/admin/bookings?id=${OLD}&kind=booking`);
    expect(screen.getAllByText('WA-BK-OLD').length).toBeGreaterThan(0);
  });

  it('a picked booking that cannot be loaded says so instead of doing nothing', async () => {
    h.get.mockImplementation(async (url: string) => url.startsWith('/api/admin/bookings?id=')
      ? reply({ error: 'x' }, 503)
      : reply({ data: { bookings: [row(BOOKING, 'WA-BK-9994')], stays: [] }, truncated: { bookings: false, stays: false } }));
    requestOpen({ page: 'bookings', id: OLD, kind: 'booking' });
    render(<MemoryRouter><Bookings /></MemoryRouter>);
    expect(await screen.findByText(/That booking isn't in the list shown here/)).toBeTruthy();
    expect(screen.queryByText('Booking Details')).toBeNull();
  });

  it('a slow read of an older booking never replaces a booking chosen since, or reopens a closed panel', async () => {
    let release: (r: Response) => void = () => {};
    h.get.mockImplementation((url: string) => url.startsWith('/api/admin/bookings?id=')
      ? new Promise<Response>(resolve => { release = resolve; })
      : Promise.resolve(reply({ data: { bookings: [row(BOOKING, 'WA-BK-9994')], stays: [] }, truncated: { bookings: false, stays: false } })));
    requestOpen({ page: 'bookings', id: OLD, kind: 'booking' });
    render(<MemoryRouter><Bookings /></MemoryRouter>);
    // Staff choose the listed booking from the table, then close it, while the read is pending.
    fireEvent.click(await screen.findByText(`${BOOKING.slice(0, 8)}...`));
    expect(await screen.findByText('Booking Details')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByText('Booking Details')).toBeNull();
    await act(async () => { release(reply({ data: { bookings: [row(OLD, 'WA-BK-OLD')], stays: [] }, truncated: { bookings: false, stays: false } })); });
    expect(screen.queryByText('Booking Details')).toBeNull();
    expect(screen.queryByText('WA-BK-OLD')).toBeNull();
  });

  it('Bookings: "See all" text lands in its search box and filters the list; typing filters too', async () => {
    h.get.mockImplementation(async () => reply({ data: { bookings: [row(BOOKING, 'WA-BK-9994'), { ...row(OLD, 'WA-BK-1234'), guest_name: 'Bola' }], stays: [] }, truncated: { bookings: false, stays: false } }));
    requestSeeAll('bookings', 'wa-bk-99');
    render(<MemoryRouter><Bookings /></MemoryRouter>);
    const box = await screen.findByRole('searchbox', { name: /Search by reference, customer, shop or phone/ });
    expect(box).toHaveValue('wa-bk-99');
    expect(screen.getByText(`${BOOKING.slice(0, 8)}...`)).toBeTruthy();
    expect(screen.queryByText(`${OLD.slice(0, 8)}...`)).toBeNull();
    fireEvent.change(box, { target: { value: 'bola' } });
    expect(screen.queryByText(`${BOOKING.slice(0, 8)}...`)).toBeNull();
    expect(screen.getByText(`${OLD.slice(0, 8)}...`)).toBeTruthy();
  });

  it('Bookings: a phone typed in another form still matches, and the box resets to page 1', async () => {
    const many = Array.from({ length: 25 }, (_, i) => ({ ...row(`${String(i).padStart(8, '0')}-1111-4111-8111-111111111111`, `WA-BK-${i}`), guest_phone: i === 0 ? '+2348012345678' : null }));
    h.get.mockImplementation(async () => reply({ data: { bookings: many, stays: [] }, truncated: { bookings: false, stays: false } }));
    render(<MemoryRouter><Bookings /></MemoryRouter>);
    const box = await screen.findByRole('searchbox', { name: /Search by reference, customer, shop or phone/ });
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByText(/Page 2 of/)).toBeTruthy();
    // Only one row matches; it is visible, so the list went back to page 1.
    for (const typed of ['08012345678', '0801 234 5678', '+234 801 234 5678', '0801234']) {
      fireEvent.change(box, { target: { value: typed } });
      expect(screen.getByText('00000000...')).toBeTruthy();
      expect(screen.queryByText('00000001...')).toBeNull();
    }
  });

  it('Orders: "See all" text lands in its search box and matches the order reference', async () => {
    const A = '33333333-3333-4333-8333-333333333333';
    const B = '44444444-4444-4444-8444-444444444444';
    const order = (id: string, ref: string, customer: string) => ({ id, reference_code: ref, business_id: 'b', user_id: 'u', business_name: 'Shop', customer_name: customer, status: 'paid', total_amount: 50, currency: 'NGN', items_count: 1, created_at: '2026-11-11T12:00:00Z' });
    h.get.mockImplementation(async () => reply({ data: [order(A, 'WA-OR-1', 'Cus'), order(B, 'WA-OR-2', 'Dee')], truncated: false }));
    requestSeeAll('orders', 'WA-OR-2');
    render(<MemoryRouter><Routes><Route path="*" element={<Orders />} /></Routes></MemoryRouter>);
    const box = await screen.findByRole('searchbox', { name: /Search by reference, customer or shop/ });
    expect(box).toHaveValue('WA-OR-2');
    await waitFor(() => expect(screen.getByText('Dee')).toBeTruthy());
    expect(screen.queryByText('Cus')).toBeNull();
  });

  it('Orders opens a picked order and loads its details by id', async () => {
    const ORDER = '33333333-3333-4333-8333-333333333333';
    h.get.mockImplementation(async (url: string) => url.startsWith('/api/admin/orders?orderId=')
      ? reply({ data: { id: ORDER, business_id: 'b', user_id: 'u', business_name: 'Shop', customer_name: 'Cus', status: 'paid', total_amount: 50, currency: 'NGN', items_count: 0, created_at: '2026-11-11T12:00:00Z', items: [] } })
      : reply({ data: [], truncated: false }));
    requestOpen({ page: 'orders', id: ORDER });
    render(<MemoryRouter><Routes><Route path="*" element={<Orders />} /></Routes></MemoryRouter>);
    expect(await screen.findByText('Order Details')).toBeTruthy();
    await waitFor(() => expect(h.get).toHaveBeenCalledWith(`/api/admin/orders?orderId=${ORDER}`));
  });
});
