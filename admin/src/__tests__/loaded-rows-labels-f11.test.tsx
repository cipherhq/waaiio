/**
 * Admin redesign step 5, PR-4b-1 (F11): Accounts, Customers and Payments
 * cards say "(of loaded rows)" when the list read was cut short (the API's
 * 1,000-row cap, or the staff route's truncated flag), and only then.
 * Rendered with the real pages; Supabase and the admin API are stubbed.
 */
import { cleanup, render, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({ role: 'admin', tables: {} as Record<string, unknown[]>, customers: {} as Record<string, unknown> }));
vi.mock('@/lib/supabase', () => {
  const from = (table: string) => {
    const q: any = {};
    for (const m of ['select', 'eq', 'in', 'is', 'order', 'limit', 'range', 'gt', 'not']) q[m] = () => q;
    q.maybeSingle = async () => ({ data: null, error: null });
    q.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ data: f.tables[table] || [], error: null, count: 0 }).then(resolve);
    return q;
  };
  const auth = { getSession: async () => ({ data: { session: { access_token: 'synthetic', user: { id: 'me' } } } }) };
  return { adminDb: { from, auth }, supabase: { from, auth } };
});
vi.mock('@/components/AdminLayout', () => ({ useAdminSession: () => ({ userId: 'me', email: 'a@example.test', role: f.role }) }));
vi.mock('@/lib/auditLog', () => ({ logAudit: vi.fn() }));
vi.mock('@/hooks/useStepUp', () => ({ useStepUp: () => ({ execute: vi.fn(), reset: vi.fn(), submitCode: vi.fn(), isPending: false, state: { phase: 'idle' } }) }));
vi.mock('@/components/StepUpDialog', () => ({ StepUpDialog: () => null }));
vi.mock('@/components/CustomerLinkActions', () => ({ CustomerLinkActions: () => null }));

import Businesses from '@/pages/Businesses';
import Payments from '@/pages/Payments';
import Customers from '@/pages/WhatsAppCustomers';

const shop = (i: number) => ({ id: `s${i}`, name: `Shop ${i}`, slug: `s${i}`, bot_code: `S${i}`, category: 'salon', flow_type: null, country_code: 'NG', subscription_tier: 'free', payout_mode: 'platform_managed', status: 'active', phone: null, email: null, created_at: '2026-01-01', verification_level: 'basic', verification_status: 'approved' });
const payment = (i: number) => ({ id: `p${i}`, business_id: 's0', amount: 1, refund_amount: 0, currency: 'NGN', gateway: 'paystack', gateway_reference: `r${i}`, status: 'success', payment_method: 'card', booking_id: null, order_id: null, created_at: '2026-11-01T00:00:00Z' });
const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  f.role = 'admin'; f.tables = { businesses: [shop(0)], payments: [], bookings: [], orders: [], refund_requests: [], whatsapp_channels: [] };
  f.customers = { businesses: [{ id: 's0', name: 'Shop 0', country_code: 'NG' }], profiles: [], bookings: [], payments: [] };
  vi.stubEnv('VITE_API_URL', 'https://api.example.test');
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/api/admin/customers')) return reply(f.customers);
    if (url.includes('/api/admin/customers/suspension')) return reply({ suspensions: [], emailBlocks: [] });
    if (url.includes('/api/admin/accounts')) return reply({ data: Array.from({ length: 999 }, (_, i) => shop(i)), truncated: true });
    return reply({ data: { bookings: {}, reservations: {}, orders: {} }, tier: 'free', capabilities: [], overrides: [] });
  }));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const page = (el: ReactElement) => render(<MemoryRouter>{el}</MemoryRouter>);

describe('Accounts', () => {
  it('admin: 1,000 rows loaded → the cards say "of loaded rows"', async () => {
    f.tables.businesses = Array.from({ length: 1000 }, (_, i) => shop(i));
    page(<Businesses />);
    expect(await screen.findByText('Registered (of loaded rows)')).toBeTruthy();
    expect(screen.getByText('Active (of loaded rows)')).toBeTruthy();
  });

  it('admin: 999 rows → no label', async () => {
    f.tables.businesses = Array.from({ length: 999 }, (_, i) => shop(i));
    page(<Businesses />);
    expect(await screen.findByText('Registered')).toBeTruthy();
    expect(screen.queryByText(/of loaded rows/)).toBeNull();
  });

  it('support: the staff route says truncated → labelled', async () => {
    f.role = 'support';
    page(<Businesses />);
    expect(await screen.findByText('Registered (of loaded rows)')).toBeTruthy();
  });
});

describe('Payments', () => {
  it('1,000 payments loaded → labelled; fewer → not', async () => {
    f.tables.payments = Array.from({ length: 1000 }, (_, i) => payment(i));
    page(<Payments />);
    expect(await screen.findByText('Collected: successful payments only (of loaded rows)')).toBeTruthy();
    expect(screen.getByText('Failed (of loaded rows)')).toBeTruthy();
    cleanup();
    f.tables.payments = [payment(1)];
    page(<Payments />);
    expect(await screen.findByText('Collected: successful payments only')).toBeTruthy();
    expect(screen.queryByText(/of loaded rows/)).toBeNull();
  });
});

describe('Customers', () => {
  it('1,000 bookings behind the list → labelled; fewer → not', async () => {
    f.customers.bookings = Array.from({ length: 1000 }, (_, i) => ({ id: `b${i}`, user_id: null, business_id: 's0', guest_name: `G${i}`, guest_phone: `0801${String(i).padStart(7, '0')}`, guest_email: null, canonical_phone: null, status: 'confirmed', total_amount: 1, deposit_amount: 0, created_at: '2026-11-01T00:00:00Z' }));
    page(<Customers />);
    expect(await screen.findByText('Total Customers (of loaded rows)')).toBeTruthy();
    cleanup();
    f.customers.bookings = [];
    page(<Customers />);
    expect(await screen.findByText('Total Customers')).toBeTruthy();
    expect(screen.queryByText(/of loaded rows/)).toBeNull();
  });
});
