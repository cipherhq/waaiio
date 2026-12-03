/**
 * Refund fix PR 6b (R6, N25, AT-22c), rendered: Admin Payouts lists shops that
 * owe Waaiio money and have had no Waaiio-held sale for 90 days, in the
 * approved words, from GET /api/admin/payouts/quiet-debts (loaded with the
 * page, like the N18 split list). The route itself is proven in
 * lib/__tests__/quiet-debts-route.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';

const m = vi.hoisted(() => ({ fetch: vi.fn(), routes: {} as Record<string, { status?: number; body: unknown }> }));
vi.mock('@/lib/supabase', () => {
  const from = () => {
    const q: Record<string, unknown> = {};
    for (const k of ['select', 'eq', 'in', 'order', 'not', 'limit', 'is', 'gt', 'gte', 'lte']) q[k] = () => q;
    q.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(resolve);
    return q;
  };
  return {
    supabase: { from, auth: { getSession: async () => ({ data: { session: { access_token: 'qa-bearer', user: { id: 'admin-1' } } } }) } },
    adminDb: { from },
  };
});
vi.mock('@/components/AdminLayout', () => ({ useAdminSession: () => ({ role: 'finance', userId: 'admin-1' }) }));
vi.mock('@/lib/countries', () => ({ loadCountries: async () => {}, getCountryCurrencyDetailMap: () => ({}) }));
vi.mock('@/lib/auditLog', () => ({ logAudit: vi.fn() }));
vi.mock('@/hooks/useStepUp', () => ({ useStepUp: () => ({
  execute: vi.fn(), state: { phase: 'idle', description: '', error: '' }, reset: vi.fn(), submitCode: vi.fn(),
}) }));

import Payouts from '../pages/Payouts';

const UNREAD = 'Shops owing money with no sales for 90 days could not be read.';
/** Intl puts a non-breaking space between the currency code and the amount. */
const text = (el: HTMLElement) => (el.textContent || '').replace(/ /g, ' ');
const localDate = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

beforeEach(() => {
  vi.clearAllMocks();
  m.routes = {};
  m.fetch.mockImplementation(async (url: string) => {
    const path = String(url).replace(/^[^/]*\/\/[^/]+/, '').split('?')[0];
    const key = Object.keys(m.routes).find(k => path.endsWith(k));
    if (key) return new Response(JSON.stringify(m.routes[key].body), { status: m.routes[key].status ?? 200 });
    if (path.endsWith('/split-balances')) return new Response(JSON.stringify({ shops: [] }), { status: 200 });
    return new Response(JSON.stringify({ payouts: [], total_pages: 1 }), { status: 200 });
  });
  vi.stubGlobal('fetch', m.fetch);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('N25: shops owing money with no sales for 90 days', () => {
  it('reads the list with the page and shows each row in the approved words; no last sale shows "—"', async () => {
    m.routes['/api/admin/payouts/quiet-debts'] = { body: { shops: [
      { business_id: 'a', name: 'Mama Put', payout_mode: 'platform_managed', currency: 'NGN', debt: 97000, last_sale_at: '2026-07-01T10:00:00Z' },
      { business_id: 'b', name: 'Split Cafe', payout_mode: 'direct_split', currency: 'GBP', debt: 12.5, last_sale_at: null },
    ] } };
    render(<Payouts />);
    const list = await screen.findByTestId('quiet-debts');
    const rows = screen.getAllByTestId('quiet-debt-row');
    expect(rows).toHaveLength(2);
    expect(text(rows[0])).toBe(`Shops owing money with no sales for 90 days: Mama Put, owes NGN 97,000, last sale ${localDate('2026-07-01T10:00:00Z')}.`);
    expect(text(rows[1])).toBe('Shops owing money with no sales for 90 days: Split Cafe, owes GBP 12.50, last sale —.');
    expect(list).not.toHaveTextContent('null');
    expect(screen.queryByTestId('quiet-debts-error')).toBeNull();
    expect(m.fetch.mock.calls.some(([u, init]) => String(u).endsWith('/api/admin/payouts/quiet-debts')
      && (init as { headers?: Record<string, string> })?.headers?.Authorization === 'Bearer qa-bearer')).toBe(true);
  });

  it('no rows: the section is hidden and no error shows', async () => {
    m.routes['/api/admin/payouts/quiet-debts'] = { body: { shops: [] } };
    render(<Payouts />);
    await waitFor(() => expect(m.fetch.mock.calls.some(([u]) => String(u).endsWith('/quiet-debts'))).toBe(true));
    await screen.findByText('No payouts found');
    expect(screen.queryByTestId('quiet-debts')).toBeNull();
    expect(screen.queryByTestId('quiet-debts-error')).toBeNull();
    expect(screen.queryByText(/Shops owing money with no sales for 90 days/)).toBeNull();
  });

  it.each([
    ['a server error', { status: 500, body: { error: 'anything' } }],
    ['an answer without a list', { status: 200, body: {} }],
  ] as [string, { status: number; body: unknown }][])('%s: the read error shows, not an empty list', async (_label, route) => {
    m.routes['/api/admin/payouts/quiet-debts'] = route;
    render(<Payouts />);
    expect(await screen.findByTestId('quiet-debts-error')).toHaveTextContent(UNREAD);
    expect(screen.queryByTestId('quiet-debts')).toBeNull();
  });

  it('a network failure: the read error shows', async () => {
    const normal = m.fetch.getMockImplementation()!;
    m.fetch.mockImplementation(async (url: string, init?: unknown) => String(url).includes('/quiet-debts') ? Promise.reject(new TypeError('Failed to fetch')) : normal(url, init));
    render(<Payouts />);
    expect(await screen.findByTestId('quiet-debts-error')).toHaveTextContent(UNREAD);
  });
});
