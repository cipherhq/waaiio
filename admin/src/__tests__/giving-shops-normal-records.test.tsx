/**
 * Owner 2026-12-06 ("Yes, hide only donations"): support and operations see a
 * church's (mosque's, NGO's, crowdfunding org's) normal bookings and payments
 * on the Bookings and Payments pages. The server already leaves donations out
 * for them; the page no longer hides the whole shop. Admin's Bookings page and
 * admin's and finance's Payments pages are unchanged.
 */
import { cleanup, render, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ role: 'support' as string | null, get: vi.fn(), post: vi.fn(), adminRows: {} as Record<string, unknown[]> }));
vi.mock('@/lib/adminApi', () => ({ adminApiGet: h.get, adminApiFetch: h.post, adminJson: async (r: Response) => r.json() }));
vi.mock('@/lib/supabase', () => {
  const from = (table: string) => {
    const q: any = {};
    for (const m of ['select', 'eq', 'in', 'is', 'not', 'order', 'limit', 'range', 'neq']) q[m] = () => q;
    q.maybeSingle = async () => ({ data: null, error: null });
    q.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ data: h.adminRows[table] || [], error: null }).then(resolve);
    return q;
  };
  const auth = { getSession: async () => ({ data: { session: { access_token: 'synthetic', user: { id: 'me' } } } }) };
  return { adminDb: { from, auth }, supabase: { from, auth } };
});
vi.mock('@/components/AdminLayout', () => ({ useAdminSession: () => (h.role ? { userId: 'me', email: 'me@example.test', role: h.role } : null) }));
vi.mock('@/components/CustomerLinkActions', () => ({ CustomerLinkActions: () => null }));
vi.mock('@/hooks/useStepUp', () => ({ useStepUp: () => ({ execute: vi.fn(), reset: vi.fn(), submitCode: vi.fn(), isPending: false, state: { phase: 'idle' } }) }));
vi.mock('@/components/StepUpDialog', () => ({ StepUpDialog: () => null }));

import Bookings from '@/pages/Bookings';
import Payments from '@/pages/Payments';

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const booking = (id: string, ref: string, shop: string, category: string) => ({
  id, kind: 'booking', business_id: shop, business_name: shop === 'church' ? 'Grace Chapel' : 'Ayodeji', business_category: category, currency: 'GBP', user_id: null,
  service_id: null, service_name: null, customer_name: null, customer_email: null, date: '2026-11-20', time: '10:00', party_size: 1, status: 'confirmed',
  flow_type: 'appointment', total_amount: 10, deposit_amount: 0, deposit_status: null, guest_name: shop === 'church' ? 'Church Visitor' : 'Salon Client', guest_phone: null, staff_name: null,
  reference_code: ref, channel: 'whatsapp', notes: null, special_requests: null, created_at: '2026-11-15T17:36:00Z', updated_at: null,
});
const payment = (id: string, ref: string, shop: string, category: string) => ({
  id, business_id: shop, booking_id: null, order_id: null, reservation_id: null, amount: 10, refund_amount: 0, refunded_at: null, currency: 'GBP', gateway: 'stripe',
  gateway_reference: `pi_${ref}`, status: 'success', payment_method: 'card', created_at: '2026-11-15T17:36:00Z',
  business_name: shop === 'church' ? 'Grace Chapel' : 'Ayodeji', business_category: category, ref,
});

beforeEach(() => {
  h.adminRows = {};
  h.get.mockReset().mockImplementation(async (path: string) => {
    if (path === '/api/admin/bookings') return reply({ data: { bookings: [booking('b1', 'WA-BK-SALON', 'salon', 'salon'), booking('b2', 'WA-BK-CHURCH', 'church', 'church')], stays: [] }, truncated: { bookings: false, stays: false } });
    if (path === '/api/admin/payments') return reply({ data: [payment('p1', 'WA-PAY-SALON', 'salon', 'salon'), payment('p2', 'WA-PAY-CHURCH', 'church', 'church')], truncated: false });
    if (path === '/api/admin/payments?queue=waiting') return reply({ data: [] });
    throw new Error(`unexpected read ${path}`);
  });
  h.post.mockReset().mockImplementation(async () => reply({ data: { bookings: {}, reservations: {}, orders: {} } }));
  vi.stubGlobal('fetch', vi.fn(async () => reply({})));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const page = (el: ReactElement) => render(<MemoryRouter>{el}</MemoryRouter>);

for (const role of ['support', 'operations']) describe(`${role}`, () => {
  beforeEach(() => { h.role = role; });

  it('Bookings shows the church\'s normal booking', async () => {
    page(<Bookings />);
    expect(await screen.findByText('Salon Client')).toBeInTheDocument();
    expect(screen.getByText('Church Visitor')).toBeInTheDocument();
  });

  it('Payments shows the church\'s normal payment', async () => {
    page(<Payments />);
    expect(await screen.findByText('WA-PAY-SALON')).toBeInTheDocument();
    expect(screen.getByText('WA-PAY-CHURCH')).toBeInTheDocument();
  });
});

describe('unchanged pages', () => {
  it('admin\'s Bookings page still leaves Giving-category shops to the Giving page', async () => {
    h.role = 'admin';
    page(<Bookings />);
    expect(await screen.findByText('Salon Client')).toBeInTheDocument();
    expect(screen.queryByText('Church Visitor')).toBeNull();
  });

  it('finance\'s Payments page still leaves Giving-category shops to the Giving page', async () => {
    h.role = 'finance';
    page(<Payments />);
    expect(await screen.findByText('WA-PAY-SALON')).toBeInTheDocument();
    expect(screen.queryByText('WA-PAY-CHURCH')).toBeNull();
  });
});
