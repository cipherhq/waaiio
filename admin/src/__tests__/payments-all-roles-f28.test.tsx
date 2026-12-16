/**
 * Admin redesign step 6, PR-5a (F28; Owner Q1 "Name+email+phone; finance no
 * phone"): the Payments page for every staff role, read-only. Rendered with the
 * real page; Supabase and the admin API are stubbed.
 *
 * support / operations: rows through the read-only route, no money buttons, no
 *   Metadata, no Issue Refund, no refund queues and no payout figures call;
 *   the panel's customer shows name, email and phone.
 * finance: the same, plus the refund queues view-only (no decision buttons),
 *   and the customer without a phone.
 * admin: unchanged (browser reads, every action).
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const P1 = '11111111-1111-4111-8111-111111111111';
const h = vi.hoisted(() => ({ role: 'support', get: vi.fn(), tableReads: [] as string[], adminRows: {} as Record<string, unknown[]> }));
vi.mock('@/lib/supabase', () => {
  const from = (table: string) => {
    h.tableReads.push(table);
    const q: any = {};
    for (const m of ['select', 'eq', 'in', 'is', 'not', 'order', 'limit', 'range', 'neq']) q[m] = () => q;
    q.maybeSingle = async () => ({ data: null, error: null });
    q.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ data: h.adminRows[table] || [], error: null }).then(resolve);
    return q;
  };
  const auth = { getSession: async () => ({ data: { session: { access_token: 'synthetic', user: { id: 'me' } } } }) };
  return { adminDb: { from, auth }, supabase: { from, auth } };
});
vi.mock('@/lib/adminApi', () => ({ adminApiGet: h.get, adminApiFetch: vi.fn(async () => { throw new Error('no writes'); }) }));
vi.mock('@/components/AdminLayout', () => ({ useAdminSession: () => ({ userId: 'me', email: 'me@example.test', role: h.role }) }));
vi.mock('@/hooks/useStepUp', () => ({ useStepUp: () => ({ execute: vi.fn(), reset: vi.fn(), submitCode: vi.fn(), isPending: false, state: { phase: 'idle' } }) }));
vi.mock('@/components/StepUpDialog', () => ({ StepUpDialog: () => null }));
vi.mock('@/lib/tax/refund-ui', async orig => ({ ...(await orig() as object), loadTaxRefundLines: vi.fn(async () => { throw new Error('admin only'); }) }));

import Payments from '@/pages/Payments';

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const row = { id: P1, business_id: 'biz', booking_id: 'bk1', order_id: null, reservation_id: null, amount: 100, refund_amount: 0, currency: 'GBP', gateway: 'stripe',
  gateway_reference: 'pi_SECRETREF123456', status: 'success', payment_method: 'card', created_at: '2026-11-01T00:00:00Z', business_name: 'Ayodeji', business_category: 'salon', ref: 'WA-BK-1' };
const fetchSpy = vi.fn();

beforeEach(() => {
  h.role = 'support'; h.tableReads = []; h.adminRows = {};
  h.get.mockReset().mockImplementation(async (path: string) => {
    if (path === '/api/admin/payments') return reply({ data: [row], truncated: false, ...(h.role === 'finance' ? { refundRequests: [{ id: 'rr1', payment_id: P1, business_id: 'biz', customer_name: 'Guest One', amount: 50, reason: 'late', status: 'pending', created_at: row.created_at, currency: 'GBP' }] } : {}) });
    if (path === '/api/admin/payments?queue=waiting') return reply({ data: [{ id: 'rf1', amount: 30, business_id: 'biz', payment_id: P1, created_at: row.created_at, shop: 'Ayodeji', currency: 'GBP' }] });
    if (path === `/api/admin/payments?id=${P1}`) return reply({ data: { ...row, customer: h.role === 'finance' ? { name: 'Guest One', email: 'guest@example.invalid' } : { name: 'Guest One', email: 'guest@example.invalid', phone: '+447000000111' } } });
    throw new Error(`unexpected read ${path}`);
  });
  fetchSpy.mockReset().mockImplementation(async (url: string) => String(url).includes('/payouts/figures') ? reply({ figures: { debt_view: -5 } }) : reply({}));
  vi.stubGlobal('fetch', fetchSpy);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const renderPage = () => render(<MemoryRouter><Payments /></MemoryRouter>);
const figuresCalls = () => fetchSpy.mock.calls.filter(([u]) => String(u).includes('/payouts/figures'));
async function openPanel() {
  fireEvent.click(await screen.findByText('WA-BK-1'));
  return screen.findByRole('dialog', { name: 'Payment Details' });
}

for (const role of ['support', 'operations']) describe(`Payments for ${role}`, () => {
  beforeEach(() => { h.role = role; });

  it('rows come from the read-only route; no browser table reads; no queues; no figures call', async () => {
    renderPage();
    expect(await screen.findByText('WA-BK-1')).toBeInTheDocument();
    expect(h.get).toHaveBeenCalledWith('/api/admin/payments');
    expect(h.get).not.toHaveBeenCalledWith('/api/admin/payments?queue=waiting');
    expect(h.tableReads).toEqual([]);
    expect(screen.queryByText(/Refunds waiting for Waaiio/)).toBeNull();
    expect(screen.queryByText(/Pending Refund Requests/)).toBeNull();
    expect(figuresCalls()).toHaveLength(0);
  });

  it('the panel: customer name, email and phone; no Issue Refund, no Metadata, no money buttons', async () => {
    renderPage();
    const panel = await openPanel();
    expect(await within(panel).findByText('Guest One')).toBeInTheDocument();
    expect(within(panel).getByText('guest@example.invalid')).toBeInTheDocument();
    expect(within(panel).getByText('+447000000111')).toBeInTheDocument();
    expect(within(panel).queryByText('Issue Refund')).toBeNull();
    expect(within(panel).queryByText('Metadata')).toBeNull();
    expect(within(panel).queryByRole('button', { name: /Confirm Refund|Full|Half/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Approve & Refund' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reject' })).toBeNull();
    expect(h.tableReads).toEqual([]);
  });
});

describe('Payments for finance', () => {
  beforeEach(() => { h.role = 'finance'; });

  it('sees both refund queues view-only (no decision buttons), through the route', async () => {
    renderPage();
    expect(await screen.findByText(/Pending Refund Requests/)).toBeInTheDocument();
    expect(screen.getByText('Guest One')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve & Refund' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reject' })).toBeNull();
    await waitFor(() => expect(h.get).toHaveBeenCalledWith('/api/admin/payments?queue=waiting'));
    expect(await screen.findByText(/Refunds waiting for Waaiio/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Approve refund|Decline/ })).toBeNull();
    expect(h.tableReads).toEqual([]);
  });

  it('the panel shows the customer without a phone, and no refund controls or Metadata', async () => {
    renderPage();
    const panel = await openPanel();
    expect(await within(panel).findByText('Guest One')).toBeInTheDocument();
    expect(within(panel).queryByText('Customer Phone')).toBeNull();
    expect(within(panel).queryByText('Issue Refund')).toBeNull();
    expect(within(panel).queryByText('Metadata')).toBeNull();
  });
});

describe('Payments for admin: unchanged', () => {
  it('admin still reads through the browser client and keeps Issue Refund', async () => {
    h.role = 'admin';
    h.adminRows = { payments: [{ ...row, metadata: { note: 'm' } }], businesses: [{ id: 'biz', name: 'Ayodeji', category: 'salon' }], bookings: [{ id: 'bk1', business_id: 'biz', reference_code: 'WA-BK-1' }], refund_requests: [], refunds: [] };
    renderPage();
    const panel = await openPanel();
    expect(h.tableReads).toContain('payments');
    expect(h.get).not.toHaveBeenCalledWith('/api/admin/payments');
    expect(within(panel).getByText('Issue Refund')).toBeInTheDocument();
    expect(within(panel).getByText('Metadata')).toBeInTheDocument();
    expect(await within(panel).findByText('+447000000111')).toBeInTheDocument();
  });

  it('review A-P3-5: on a Waaiio Delivery payment "Full" and the maximum are the goods only (M609)', async () => {
    h.role = 'admin';
    // ₦6,250 = ₦5,000 goods + ₦1,250 Waaiio Delivery, ₦100 refunded: ₦4,900 of goods left; Half = ₦2,450.
    const wd = { ...row, amount: 6250, refund_amount: 100, waaiio_delivery_amount: 1250, currency: 'NGN', gateway: 'paystack' };
    h.adminRows = { payments: [wd], businesses: [{ id: 'biz', name: 'Ayodeji', category: 'salon' }], bookings: [{ id: 'bk1', business_id: 'biz', reference_code: 'WA-BK-1' }], refund_requests: [], refunds: [] };
    renderPage();
    const panel = await openPanel();
    const input = within(panel).getByRole('spinbutton') as HTMLInputElement;
    expect(input.max).toBe('4900');
    fireEvent.click(within(panel).getByRole('button', { name: 'Full' }));
    expect(input.value).toBe('4900');
    fireEvent.click(within(panel).getByRole('button', { name: 'Half' }));
    expect(input.value).toBe('2450');
  });
});
