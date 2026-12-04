/**
 * Admin redesign step 5, PR-4b-2 (F12, F13, S8; Owner Q1 "Approve all
 * (Recommended)", Q3 "Tags only for now"; coordinator Q4 full width on phones):
 * - the side panel: list stays, Esc and ✕ close, focus moves in, Tab stays
 *   inside, focus returns to the row, keys in a dialog on top are left alone;
 * - the plain-word list, exactly as approved;
 * - on the pages: a row opens from the keyboard, the panel is a labelled
 *   dialog next to the still-visible list, and tags read in plain words.
 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SidePanel } from '@/components/SidePanel';
import { PLAIN_STATUS, plainStatus } from '@/lib/plainStatus';

const h = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/adminApi', () => ({ adminApiGet: h.get, adminApiFetch: h.post, adminJson: async (r: Response) => r.json() }));
vi.mock('@/lib/supabase', () => {
  const from = () => { throw new Error('no browser table reads'); };
  return { adminDb: { from }, supabase: { from, auth: { getSession: async () => ({ data: { session: null } }) } } };
});
vi.mock('@/components/CustomerLinkActions', () => ({ CustomerLinkActions: () => null }));

import Bookings from '@/pages/Bookings';
import Orders from '@/pages/Orders';

afterEach(() => cleanup());

describe('F12: the plain-word list, exactly as the Owner approved', () => {
  it('every approved word', () => {
    expect(PLAIN_STATUS).toEqual({
      payment: { success: 'Paid', pending: 'Waiting for payment', failed: 'Failed', refunded: 'Refunded' },
      booking: { pending: 'Waiting to confirm', confirmed: 'Confirmed', in_progress: 'In progress', completed: 'Done', no_show: "Didn't show up", cancelled: 'Cancelled' },
      stay: { pending: 'Waiting to confirm', confirmed: 'Confirmed', in_progress: 'In progress', completed: 'Done', no_show: "Didn't show up", cancelled: 'Cancelled', seated: 'Seated', checked_in: 'Checked in', checked_out: 'Checked out' },
      order: { draft: 'Draft', pending: 'New', paid_pending_approval: 'Paid, waiting for approval', confirmed: 'Confirmed', processing: 'Being prepared', ready: 'Ready', shipped: 'Sent', delivered: 'Delivered', cancelled: 'Cancelled' },
      account: { active: 'Active', pending: 'Waiting for approval', suspended: 'Suspended' },
      payout: { pending: 'Waiting', held: 'On hold', review_required: 'Needs review', approved: 'Approved, not yet paid', processing: 'Being paid', paid: 'Paid', rejected: 'Rejected', failed: 'Failed' },
    });
  });
  it('a status not on the list shows as before (underscores as spaces, first letter capital)', () => {
    expect(plainStatus('order', 'out_for_delivery')).toBe('Out for delivery');
    expect(plainStatus('order', 'refunded')).toBe('Refunded');
    expect(plainStatus('payment', null)).toBe('Unknown');
  });
});

function Harness({ withTopDialog = false }: { withTopDialog?: boolean }) {
  const [open, setOpen] = useState(false);
  const [top, setTop] = useState(false);
  return (
    <div>
      <table><tbody><tr tabIndex={0} data-testid="row" onKeyDown={e => { if (e.key === 'Enter') setOpen(true); }}><td>Row A</td></tr></tbody></table>
      <SidePanel open={open} onClose={() => setOpen(false)} title="Details of A">
        <button type="button">First action</button>
        {withTopDialog && <button type="button" onClick={() => setTop(true)}>Open confirm</button>}
      </SidePanel>
      {top && <div data-testid="top-dialog" className="fixed inset-0"><input aria-label="Code" /></div>}
    </div>
  );
}

describe('F13 / S8: the side panel', () => {
  it('opens beside the list, takes focus, Tab stays inside, Esc closes and focus goes back to the row', () => {
    render(<Harness />);
    const row = screen.getByTestId('row');
    row.focus();
    fireEvent.keyDown(row, { key: 'Enter' });
    const panel = screen.getByRole('dialog', { name: 'Details of A' });
    expect(screen.getByText('Row A')).toBeInTheDocument();   // the list stays
    expect(document.activeElement).toBe(panel);
    const buttons = within(panel).getAllByRole('button');
    expect(buttons.map(b => b.getAttribute('aria-label') || b.textContent)).toEqual(['Close panel', 'First action', 'Close']);
    // Tab from the last control wraps to the first; Shift+Tab from the first wraps to the last.
    buttons.at(-1)!.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(buttons[0]);
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(buttons.at(-1));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(row);
  });

  it('✕ and Close both close it', () => {
    render(<Harness />);
    fireEvent.keyDown(screen.getByTestId('row'), { key: 'Enter' });
    fireEvent.click(screen.getByRole('button', { name: 'Close panel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.keyDown(screen.getByTestId('row'), { key: 'Enter' });
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keys in a dialog opened on top (step-up code, confirmation) are left to it', () => {
    render(<Harness withTopDialog />);
    fireEvent.keyDown(screen.getByTestId('row'), { key: 'Enter' });
    fireEvent.click(screen.getByRole('button', { name: 'Open confirm' }));
    const code = screen.getByLabelText('Code');
    code.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(document.activeElement).toBe(code);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByRole('dialog', { name: 'Details of A' })).toBeInTheDocument();
  });

  it('with nothing on top, Esc still closes after focus moved outside (another row clicked), and focus goes back to that row', () => {
    render(<><Harness /><button type="button" data-testid="other-row">Row B</button></>);
    fireEvent.keyDown(screen.getByTestId('row'), { key: 'Enter' });
    const other = screen.getByTestId('other-row');
    other.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true);   // Tab comes back inside
    other.focus();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(other);
  });

  it('full width on phones, a side column on wider screens (Q4)', () => {
    render(<Harness />);
    fireEvent.keyDown(screen.getByTestId('row'), { key: 'Enter' });
    expect(screen.getByRole('dialog').className).toMatch(/\bw-full\b.*\bsm:max-w-2xl\b/);
  });
});

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const B1 = '11111111-1111-4111-8111-111111111111';
const S1 = '22222222-2222-4222-8222-222222222222';
const row = (id: string, kind: 'booking' | 'stay', status: string, ref: string) => ({
  id, kind, business_id: 'b', business_name: 'Ayodeji', business_category: 'salon', currency: 'GBP', user_id: null, service_id: null, service_name: null,
  customer_name: null, customer_email: null, date: '2026-11-20', time: '10:00', party_size: 1, status, flow_type: 'appointment', total_amount: 10, deposit_amount: 0,
  deposit_status: null, guest_name: kind === 'stay' ? 'Stay Guest' : 'Ayo', guest_phone: null, staff_name: null, reference_code: ref, channel: 'whatsapp', notes: null,
  special_requests: null, created_at: '2026-11-15T17:36:00Z', updated_at: null, check_in: '2026-11-20', check_out: '2026-11-22', nights: 2, guests: 2,
});

describe('on the pages', () => {
  beforeEach(() => {
    h.post.mockReset().mockImplementation(async () => reply({ data: { bookings: {}, reservations: {}, orders: {} } }));
  });

  it('Bookings: plain-word tags for bookings and stays; Enter on a row opens the side panel next to the list; Esc closes it back to the row', async () => {
    h.get.mockReset().mockImplementation(async () => reply({ data: { bookings: [row(B1, 'booking', 'no_show', 'WA-BK-1')], stays: [row(S1, 'stay', 'checked_in', 'WA-RS-1')] }, truncated: { bookings: false, stays: false } }));
    render(<MemoryRouter><Bookings /></MemoryRouter>);
    expect(await screen.findByText("Didn't show up")).toBeInTheDocument();
    expect(screen.getByText('Checked in')).toBeInTheDocument();
    const tr = screen.getByText(`${B1.slice(0, 8)}...`).closest('tr')!;
    expect(tr).toHaveAttribute('tabindex', '0');
    tr.focus();
    fireEvent.keyDown(tr, { key: 'Enter' });
    const panel = await screen.findByRole('dialog', { name: 'Booking Details' });
    expect(within(panel).getAllByText('WA-BK-1').length).toBeGreaterThan(0);
    expect(screen.getByText(`${S1.slice(0, 8)}...`)).toBeInTheDocument();   // the list is still there
    await act(async () => { fireEvent.keyDown(document, { key: 'Escape' }); });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(tr);
  });

  it('Orders: plain-word tags ("New", "Sent"); Space on a row opens the panel', async () => {
    const order = (id: string, status: string, shop: string) => ({ id, reference_code: `WA-OR-${shop}`, business_id: 'b', user_id: 'u', business_name: shop, customer_name: 'Cus', status, total_amount: 50, currency: 'NGN', items_count: 1, created_at: '2026-11-11T12:00:00Z' });
    const A = '33333333-3333-4333-8333-333333333333';
    h.get.mockReset().mockImplementation(async (url: string) => url.startsWith('/api/admin/orders?orderId=')
      ? reply({ data: { ...order(A, 'pending', 'Shop'), items: [] } })
      : reply({ data: [order(A, 'pending', 'Shop'), order('44444444-4444-4444-8444-444444444444', 'shipped', 'Other')], truncated: false }));
    render(<MemoryRouter><Routes><Route path="*" element={<Orders />} /></Routes></MemoryRouter>);
    expect(await screen.findByText('New')).toBeInTheDocument();
    expect(screen.getByText('Sent')).toBeInTheDocument();
    const tr = screen.getByRole('cell', { name: 'Shop' }).closest('tr')!;
    fireEvent.keyDown(tr, { key: ' ' });
    expect(await screen.findByRole('dialog', { name: 'Order Details' })).toBeInTheDocument();
  });
});
