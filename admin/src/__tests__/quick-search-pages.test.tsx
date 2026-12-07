/**
 * Admin redesign step 4 (F10): a record picked in quick search opens on the
 * Accounts, Payments and Customers pages; a pick that is not in the list the
 * page loaded is read by id (Accounts) or says so (Payments, Customers) — it
 * never silently does nothing.
 */
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, unknown>;
const f = vi.hoisted(() => ({
  tables: {} as Record<string, Row[]>,
  byId: [] as Array<{ table: string; id: unknown }>,
  /** When set, a read by id waits for this promise. */
  holdById: null as Promise<void> | null,
}));
vi.mock('@/lib/supabase', () => {
  const from = (table: string) => {
    const eqs: Array<[string, unknown]> = [];
    const rows = () => (f.tables[table] || []).filter(r => eqs.every(([k, v]) => r[k] === v));
    const q: any = {};
    for (const m of ['select', 'in', 'is', 'gt', 'gte', 'lte', 'not', 'neq', 'order', 'limit', 'range', 'or', 'ilike']) q[m] = () => q;
    q.eq = (k: string, v: unknown) => { eqs.push([k, v]); return q; };
    q.maybeSingle = async () => {
      if (eqs.some(([k]) => k === 'id')) { f.byId.push({ table, id: eqs.find(([k]) => k === 'id')![1] }); if (f.holdById) await f.holdById; }
      return { data: rows()[0] ?? null, error: null };
    };
    q.single = q.maybeSingle;
    // A list read never returns rows marked `_olderThanList` (as if past the
    // rows a page loads); a read by id does.
    q.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) => {
      const list = rows().filter(r => !r._olderThanList);
      return Promise.resolve({ data: list, error: null, count: list.length }).then(resolve, reject);
    };
    return q;
  };
  const auth = { getSession: async () => ({ data: { session: { access_token: 'synthetic-token', user: { id: 'admin-self' } } } }) };
  return { adminDb: { from, auth }, supabase: { from, auth } };
});
vi.mock('@/components/AdminLayout', () => ({ useAdminSession: () => ({ userId: 'admin-self', email: 'a@example.test', role: 'admin' }) }));
vi.mock('@/lib/auditLog', () => ({ logAudit: vi.fn() }));
vi.mock('@/hooks/useStepUp', () => ({
  useStepUp: () => ({ execute: vi.fn(), reset: vi.fn(), submitCode: vi.fn(), isPending: false, state: { phase: 'idle' } }),
}));
vi.mock('@/components/StepUpDialog', () => ({ StepUpDialog: () => null }));
vi.mock('@/components/CustomerLinkActions', () => ({ CustomerLinkActions: () => null }));

import { requestOpen, requestSeeAll, takeSeeAll } from '@/lib/searchHandoff';
import Businesses from '@/pages/Businesses';
import Payments from '@/pages/Payments';
import Customers from '@/pages/WhatsAppCustomers';

const business = (id: string, name: string) => ({
  id, name, slug: id, bot_code: id.toUpperCase(), category: 'services', flow_type: null,
  country_code: 'NG', subscription_tier: 'free', payout_mode: 'platform_managed',
  status: 'active', phone: null, email: null, city: null, neighborhood: null, created_at: '2026-01-01',
  verification_level: 'basic', verification_status: 'approved', payout_limit_monthly: null,
  assigned_channel_id: null, custom_fee_percentage: null, custom_fee_flat: null,
  payment_channels: null, messaging_suspended: false,
});
const USER = '11111111-1111-4111-8111-111111111111';

beforeEach(() => {
  f.byId = []; f.holdById = null;
  for (const page of ['businesses', 'payments', 'customers'] as const) takeSeeAll(page);
  f.tables = {
    businesses: [business('shop-a', 'Alpha Shop')],
    payments: [{ id: 'pay-1', business_id: 'shop-a', amount: 10, refund_amount: 0, currency: 'NGN', gateway: 'paystack', gateway_reference: 'ref-1', status: 'success', payment_method: 'card', booking_id: null, order_id: null, created_at: '2026-11-01T00:00:00Z' }],
    bookings: [], orders: [], refund_requests: [], whatsapp_channels: [],
  };
  vi.stubEnv('VITE_API_URL', 'https://api.example.test');
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/api/admin/customers')) return Response.json({
      businesses: [{ id: 'shop-a', name: 'Alpha Shop', country_code: 'NG' }],
      profiles: [{ id: USER, first_name: 'Chi', last_name: 'Obi', email: 'chi@example.com', phone: null, canonical_phone: null }],
      bookings: [
        { id: 'bk-g', user_id: null, business_id: 'shop-a', guest_name: 'Guest Ada', guest_phone: '08012345678', guest_email: null, canonical_phone: '2348012345678', status: 'confirmed', total_amount: 100, deposit_amount: 0, created_at: '2026-11-10T10:00:00Z' },
        { id: 'bk-2', user_id: USER, business_id: 'shop-a', guest_name: 'Chi', guest_phone: null, guest_email: null, canonical_phone: null, status: 'confirmed', total_amount: 9000, deposit_amount: 0, created_at: '2026-11-09T10:00:00Z' }],
      payments: [],
    });
    if (url.includes('/api/admin/customers/suspension')) return Response.json({ suspensions: [], emailBlocks: [], candidates: [] });
    if (url.includes('/api/admin/paid-summaries')) return Response.json({ data: { bookings: {}, reservations: {}, orders: {} } });
    return Response.json({ tier: 'free', capabilities: [], overrides: [], figures: { owed_now: 0 } });
  }));
  vi.stubGlobal('alert', vi.fn());
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const renderPage = (page: ReactElement) => render(<MemoryRouter>{page}</MemoryRouter>);
const notice = () => screen.queryByText(/isn't in the list shown here/);

describe('Accounts', () => {
  it('opens a picked shop that is in the list', async () => {
    requestOpen({ page: 'businesses', id: 'shop-a' });
    renderPage(<Businesses />);
    expect(await screen.findByRole('heading', { level: 3, name: 'Alpha Shop' })).toBeTruthy();
    expect(f.byId).toEqual([]);
  });

  it('reads a picked shop older than the list by its id and opens it', async () => {
    f.tables.businesses.push({ ...business('shop-old', 'Old Shop'), _olderThanList: true });
    requestOpen({ page: 'businesses', id: 'shop-old' });
    renderPage(<Businesses />);
    await waitFor(() => expect(f.byId).toEqual([{ table: 'businesses', id: 'shop-old' }]));
    expect(await screen.findByRole('heading', { level: 3, name: 'Old Shop' })).toBeTruthy();
  });

  it('a slow read of an older shop never replaces a shop chosen since, or reopens a closed panel', async () => {
    let release = () => {};
    f.holdById = new Promise<void>(resolve => { release = resolve; });
    f.tables.businesses.push({ ...business('shop-old', 'Old Shop'), _olderThanList: true });
    requestOpen({ page: 'businesses', id: 'shop-old' });
    renderPage(<Businesses />);
    await waitFor(() => expect(f.byId).toHaveLength(1));
    (await screen.findByText('Alpha Shop')).click();
    expect(await screen.findByRole('heading', { level: 3, name: 'Alpha Shop' })).toBeTruthy();
    await act(async () => { release(); });
    expect(screen.queryByRole('heading', { level: 3, name: 'Old Shop' })).toBeNull();
    expect(screen.getByRole('heading', { level: 3, name: 'Alpha Shop' })).toBeTruthy();
  });

  it('says so when the picked shop cannot be read', async () => {
    requestOpen({ page: 'businesses', id: 'shop-gone' });
    renderPage(<Businesses />);
    expect(await screen.findByText(/That account isn't in the list shown here/)).toBeTruthy();
    expect(screen.queryByRole('heading', { level: 3 })).toBeNull();
  });
});

describe('Payments', () => {
  it('opens a picked payment that is in the list', async () => {
    requestOpen({ page: 'payments', id: 'pay-1' });
    renderPage(<Payments />);
    expect(await screen.findByText('Payment Details')).toBeTruthy();
    expect(notice()).toBeFalsy();
  });

  it('says so when the picked payment is not in the list', async () => {
    requestOpen({ page: 'payments', id: 'pay-older' });
    renderPage(<Payments />);
    expect(await screen.findByText(/That payment isn't in the list shown here/)).toBeTruthy();
    expect(screen.queryByText('Payment Details')).toBeNull();
  });
});

describe('Customers', () => {
  it('opens a picked customer that is in the list', async () => {
    requestOpen({ page: 'customers', id: USER });
    renderPage(<Customers />);
    expect(await screen.findByRole('heading', { level: 3, name: 'Chi Obi' })).toBeTruthy();
    expect(notice()).toBeFalsy();
  });

  it('says so when the picked customer is not in the list, and the notice can be dismissed', async () => {
    requestOpen({ page: 'customers', id: 'anon-missing' });
    renderPage(<Customers />);
    expect(await screen.findByText(/That customer isn't in the list shown here/)).toBeTruthy();
    await act(async () => { screen.getByRole('button', { name: 'Dismiss' }).click(); });
    expect(screen.queryByText(/isn't in the list shown here/)).toBeNull();
  });
});

describe('"See all" lands in each page\'s own search box', () => {
  it('Accounts: the text fills the box and also matches the bot code, as quick search does', async () => {
    f.tables.businesses.push(business('shop-b', 'Beta Shop'));
    requestSeeAll('businesses', 'shop-b');
    renderPage(<Businesses />);
    const box = await screen.findByPlaceholderText('Search by name, phone or bot code...');
    expect(box).toHaveValue('shop-b');
    expect(screen.getByText('Beta Shop')).toBeTruthy();
    expect(screen.queryByText('Alpha Shop')).toBeNull();
  });

  it('Payments: the new box matches the reference shown and the shop', async () => {
    f.tables.businesses.push(business('shop-b', 'Beta Shop'));
    f.tables.payments.push({ ...f.tables.payments[0], id: 'pay-2', business_id: 'shop-b', gateway_reference: 'pi_BETA', created_at: '2026-11-02T00:00:00Z' });
    requestSeeAll('payments', 'pi_beta');
    renderPage(<Payments />);
    const box = await screen.findByRole('searchbox', { name: 'Search by reference or shop...' });
    expect(box).toHaveValue('pi_beta');
    await waitFor(() => expect(screen.getByText('Beta Shop')).toBeTruthy());
    expect(screen.queryByText('Alpha Shop')).toBeNull();
  });

  it('Customers: the text fills the existing box', async () => {
    requestSeeAll('customers', 'chi@');
    renderPage(<Customers />);
    const box = await screen.findByPlaceholderText('Search by name, email, or phone...');
    expect(box).toHaveValue('chi@');
    expect(await screen.findByText('Chi Obi')).toBeTruthy();
  });

  it('a "See all" for another page is left for that page', async () => {
    requestSeeAll('payments', 'kept');
    renderPage(<Customers />);
    const box = await screen.findByPlaceholderText('Search by name, email, or phone...');
    expect(box).toHaveValue('');
    expect(takeSeeAll('payments')).toBe('kept');
  });
});

describe('phone numbers typed in another form', () => {
  it('Customers: "+234 801 234 5678" finds the guest stored as 08012345678', async () => {
    requestSeeAll('customers', '+234 801 234 5678');
    renderPage(<Customers />);
    expect(await screen.findByText('Guest Ada')).toBeTruthy();
    expect(screen.queryByText('Chi Obi')).toBeNull();
  });
});
