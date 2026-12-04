/**
 * Admin redesign step 5 (PR-4a, F29; Owner D3 "Yes, as listed"): the Accounts
 * page for support and operations. Rendered with the real page; only the
 * Supabase client and the admin API are stubbed.
 *
 * Proves: rows come from /api/admin/accounts (never a browser table read), the
 * Payout Mode column is hidden, the panel shows exactly the approved fields,
 * payout/bank/fee settings say "Admins and finance only", totals are one line
 * per currency, and no admin read, payout figures call or action control is
 * reached. Admin keeps today's page.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OLD = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const h = vi.hoisted(() => ({
  role: 'support',
  get: vi.fn(),
  tableReads: [] as string[],
  adminRows: [] as unknown[],
}));
vi.mock('@/lib/supabase', () => {
  const from = (table: string) => {
    h.tableReads.push(table);
    const q: any = {};
    for (const m of ['select', 'eq', 'in', 'is', 'order', 'limit', 'range']) q[m] = () => q;
    q.maybeSingle = async () => ({ data: null, error: null });
    q.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ data: table === 'businesses' ? h.adminRows : [], error: null, count: 0 }).then(resolve);
    return q;
  };
  const auth = { getSession: async () => ({ data: { session: { access_token: 'synthetic', user: { id: 'staff' } } } }) };
  return { adminDb: { from, auth }, supabase: { from, auth } };
});
vi.mock('@/lib/adminApi', () => ({ adminApiGet: h.get, adminApiFetch: vi.fn(async () => { throw new Error('no writes'); }) }));
vi.mock('@/components/AdminLayout', () => ({ useAdminSession: () => ({ userId: 'staff', email: 's@example.test', role: h.role }) }));
vi.mock('@/hooks/useStepUp', () => ({ useStepUp: () => ({ execute: vi.fn(), reset: vi.fn(), submitCode: vi.fn(), isPending: false, state: { phase: 'idle' } }) }));
vi.mock('@/components/StepUpDialog', () => ({ StepUpDialog: () => null }));

import Businesses from '@/pages/Businesses';
import { requestOpen, takeOpen } from '@/lib/searchHandoff';

const account = (id: string, name: string) => ({
  id, name, slug: name.toLowerCase(), bot_code: `${name.toUpperCase()}BOT`, category: 'salon', flow_type: 'appointment', country_code: 'NG',
  subscription_tier: 'growth', status: 'active', phone: '+2348011112222', email: 'shop@example.invalid',
  verification_level: 'basic', verification_status: 'approved', created_at: '2026-11-02T00:00:00Z',
});
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const TOTALS = [
  { currency: 'GBP', collections: 30, refunds: 0, waaiio_fees: 3, provider_fees: 1 },
  { currency: 'NGN', collections: 150, refunds: 70, waaiio_fees: 9, provider_fees: 2 },
];

beforeEach(() => {
  h.role = 'support'; h.tableReads = []; h.adminRows = [];
  takeOpen('businesses');
  h.get.mockReset().mockImplementation(async (path: string) => {
    if (path === '/api/admin/accounts') return reply({ data: [account(A, 'Alpha')], truncated: false });
    if (path === `/api/admin/accounts?id=${A}`) return reply({ data: account(A, 'Alpha'), totals: TOTALS });
    if (path === `/api/admin/accounts?id=${OLD}`) return reply({ data: account(OLD, 'Oldshop'), totals: [] });
    throw new Error(`unexpected read ${path}`);
  });
  vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('no direct fetch'); }));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const renderPage = () => render(<MemoryRouter><Businesses /></MemoryRouter>);
const panelLabels = (panel: HTMLElement) => [...panel.querySelectorAll('span.text-gray-500')].map(e => e.textContent);

for (const role of ['support', 'operations']) describe(`Accounts for ${role}`, () => {
  beforeEach(() => { h.role = role; });

  it('loads rows from the read-only route; no Payout Mode column; no browser table reads', async () => {
    renderPage();
    expect(await screen.findByText('Alpha')).toBeTruthy();
    const headers = screen.getAllByRole('columnheader').map(c => (c.textContent || '').replace(/[^A-Za-z ]/g, '').trim());
    expect(headers).not.toContain('Payout Mode');
    expect(headers).toEqual(expect.arrayContaining(['Name', 'Category', 'Country', 'Tier', 'Verified', 'Status', 'Created']));
    expect(screen.queryByText('Platform Managed')).toBeNull();
    expect(h.get).toHaveBeenCalledWith('/api/admin/accounts');
    expect(h.tableReads).toEqual([]);
  });

  it('the panel shows exactly the approved fields, totals per currency, and "Admins and finance only"', async () => {
    renderPage();
    fireEvent.click(await screen.findByText('Alpha'));
    await screen.findAllByTestId('totals-line');
    const panel = screen.getByRole('heading', { level: 3, name: 'Alpha' }).closest('div.rounded-2xl') as HTMLElement;
    const labels = panelLabels(panel);
    expect(labels.slice(0, 9)).toEqual(['Name', 'Bot Code', 'Slug', 'Account Type', 'Flow Type', 'Country', 'Phone', 'Business contact email', 'Created']);
    // one line per currency, never one summed figure
    const lines = screen.getAllByTestId('totals-line');
    expect(lines).toHaveLength(2);
    expect(lines.map(l => within(l).getAllByText(/^(Collections|Refunds|Waaiio fees|Provider fees)$/).length)).toEqual([4, 4]);
    const restricted = within(screen.getByRole('region', { name: 'Admins and finance only' }));
    for (const label of ['Payout account', 'Bank account', 'Payout mode', 'Payment configuration', 'Payout history', 'Paid and processing payouts', 'Owed now', 'Waiting in payouts', 'Custom fee']) {
      expect(restricted.getByText(label).nextElementSibling?.textContent).toBe('Admins and finance only');
    }
    // never shown to these roles
    for (const hidden of ['Owner sign-in email', 'ID', 'Verification', 'Services', 'Products', 'Capabilities', 'Admin Actions', 'Financial Summary', 'Recent Payouts']) {
      expect(within(panel).queryByText(hidden)).toBeNull();
    }
    // only the panel's two close controls (the ✕ icon and Close)
    expect(within(panel).queryAllByRole('button').map(b => b.textContent?.trim())).toEqual(['', 'Close']);
    expect(within(panel).queryAllByRole('switch')).toHaveLength(0);
    expect(within(panel).queryAllByRole('combobox')).toHaveLength(0);
    // only the route; no admin reads, no payout figures, no profile or capabilities calls
    expect(h.get.mock.calls.map(c => c[0])).toEqual(['/api/admin/accounts', `/api/admin/accounts?id=${A}`]);
    expect(h.tableReads).toEqual([]);
  });

  it('totals that fail to load say so (never 0) and can be retried', async () => {
    const standard = h.get.getMockImplementation()!;
    let fail = true;
    h.get.mockImplementation(async (path: string) => path.includes('?id=') && fail ? reply({ error: 'x' }, 503) : standard(path));
    renderPage();
    fireEvent.click(await screen.findByText('Alpha'));
    expect(await screen.findByText(/Couldn't load totals/)).toBeTruthy();
    expect(screen.queryAllByTestId('totals-line')).toHaveLength(0);
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getAllByTestId('totals-line')).toHaveLength(2));
  });

  it('a failed list read is shown as an error, not an empty list', async () => {
    h.get.mockImplementation(async () => reply({ error: 'x' }, 503));
    renderPage();
    expect(await screen.findByText(/Couldn't load accounts/)).toBeTruthy();
  });

  it('a quick-search pick older than the list is read through the route, not the browser', async () => {
    requestOpen({ page: 'businesses', id: OLD });
    renderPage();
    expect(await screen.findByRole('heading', { level: 3, name: 'Oldshop' })).toBeTruthy();
    expect(h.get).toHaveBeenCalledWith(`/api/admin/accounts?id=${OLD}`);
    expect(h.tableReads).toEqual([]);
  });
});

describe('Accounts for admin: unchanged', () => {
  it('admin still reads through the browser client and sees the Payout Mode column', async () => {
    h.role = 'admin';
    h.adminRows = [{ ...account(A, 'Alpha'), payout_mode: 'direct_split' }];
    renderPage();
    expect(await screen.findByText('Alpha')).toBeTruthy();
    expect(screen.getAllByRole('columnheader').map(c => (c.textContent || '').replace(/[^A-Za-z ]/g, '').trim())).toContain('Payout Mode');
    expect(screen.getByText('Direct Split')).toBeTruthy();
    expect(h.tableReads).toContain('businesses');
    expect(h.get).not.toHaveBeenCalledWith('/api/admin/accounts');
  });
});
