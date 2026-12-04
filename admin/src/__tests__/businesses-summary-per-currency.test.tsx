/**
 * Admin redesign X3 (Owner "Yes, fix separately (Recommended)", 2026-12-04):
 * the admin Accounts Financial Summary shows money one line per currency and
 * never adds different currencies into one figure. Rendered with the real page
 * and the real money formatter; only the Supabase client and admin API are
 * stubbed.
 */
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatByCurrency, sumByCurrency } from '@/lib/moneyByCurrency';

type Row = Record<string, unknown>;
const f = vi.hoisted(() => ({
  tables: {} as Record<string, Row[]>,
  idLookups: [] as unknown[][],
}));
vi.mock('@/lib/supabase', () => {
  const from = (table: string) => {
    const conds: Array<(r: Row) => boolean> = [];
    let columns = '';
    let byId = false;
    const q: any = {};
    q.select = (c: string) => { columns = c; return q; };
    q.eq = (k: string, v: unknown) => { conds.push(r => r[k] === v); return q; };
    q.in = (k: string, v: unknown[]) => { if (k === 'id') { byId = true; f.idLookups.push(v); } conds.push(r => v.includes(r[k])); return q; };
    q.is = (k: string, v: unknown) => { conds.push(r => (r[k] ?? null) === v); return q; };
    for (const m of ['order', 'limit', 'gt']) q[m] = () => q;
    let range: [number, number] | null = null;
    q.range = (a: number, b: number) => { range = [a, b]; return q; };
    const rows = () => {
      const all = (f.tables[table] || []).filter(r => conds.every(c => c(r)));
      const cut = range ? all.slice(range[0], range[1] + 1) : all;
      return cut.map(r => Object.fromEntries(columns.split(',').map(c => c.trim()).map(c => [c, r[c]])));
    };
    q.maybeSingle = async () => ({ data: rows()[0] ?? null, error: null });
    q.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve({ data: rows(), error: null, count: rows().length, byId }).then(resolve, reject);
    return q;
  };
  const auth = { getSession: async () => ({ data: { session: { access_token: 'synthetic' } }, error: null }) };
  return { adminDb: { from, auth }, supabase: { from, auth } };
});
vi.mock('@/components/AdminLayout', () => ({ useAdminSession: () => ({ role: 'admin' }) }));
vi.mock('@/lib/auditLog', () => ({ logAudit: vi.fn() }));
// The shop's home currency comes from the countries list the layout loads; stand it in, as businesses-paging does.
vi.mock('@/lib/verification', async importOriginal => ({ ...await importOriginal<typeof import('@/lib/verification')>(), getCurrencyCode: () => 'NGN' }));
vi.mock('@/hooks/useStepUp', () => ({ useStepUp: () => ({ execute: vi.fn(), reset: vi.fn(), submitCode: vi.fn(), isPending: false, state: { phase: 'idle' } }) }));
vi.mock('@/components/StepUpDialog', () => ({ StepUpDialog: () => null }));
vi.mock('@/lib/adminApi', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/adminApi')>(),
  adminApiGet: async (path: string) => path.startsWith('/api/admin/payouts/figures')
    ? new Response(JSON.stringify({ figures: { owed_now: 0 } }), { status: 200 })
    : new Response(JSON.stringify({ businessId: 'shop', ownerEmail: null }), { status: 200 }),
}));

import Businesses from '@/pages/Businesses';

const shop = {
  id: 'shop', name: 'Alpha Shop', slug: 'alpha', bot_code: 'ALPHA', category: 'salon', flow_type: null, country_code: 'NG',
  subscription_tier: 'free', payout_mode: 'platform_managed', status: 'active', phone: null, email: null, city: null, neighborhood: null,
  created_at: '2026-01-01', verification_level: 'basic', verification_status: 'approved', payout_limit_monthly: null,
  assigned_channel_id: null, custom_fee_percentage: null, custom_fee_flat: null, payment_channels: null, messaging_suspended: false,
};
const pay = (id: string, amount: number, currency: string, status = 'success', refund = 0) => ({ id, business_id: 'shop', amount, refund_amount: refund, currency, status });
const fee = (id: string, payment_id: string | null, fee_total: number, gateway_fee: number) => ({ id, business_id: 'shop', payment_id, fee_total, gateway_fee, refunded_at: null, is_direct_transfer: false });

beforeEach(() => {
  f.idLookups = [];
  f.tables = {
    businesses: [shop],
    payments: [pay('n1', 1000, 'NGN', 'success', 100), pay('g1', 30, 'GBP'), pay('n-pend', 5, 'NGN', 'pending')],
    platform_fees: [fee('f1', 'n1', 50, 20), fee('f2', 'g1', 3, 1), fee('f3', 'n-pend', 7, 0), fee('f4', null, 2, 1)],
    business_payouts: [
      { id: 'po1', business_id: 'shop', net_amount: 400, status: 'paid', currency: 'NGN', period_start: '2026-11-01', period_end: '2026-11-07', paid_at: '2026-11-08', created_at: '2026-11-08' },
      { id: 'po2', business_id: 'shop', net_amount: 20, status: 'paid', currency: 'GBP', period_start: '2026-11-01', period_end: '2026-11-07', paid_at: '2026-11-08', created_at: '2026-11-07' },
      { id: 'po3', business_id: 'shop', net_amount: 9, status: 'paid', currency: null, period_start: '2026-10-01', period_end: '2026-10-07', paid_at: '2026-10-08', created_at: '2026-10-08' },
      { id: 'po4', business_id: 'shop', net_amount: 15, status: 'processing', currency: 'GBP', period_start: '2026-11-08', period_end: '2026-11-14', paid_at: null, created_at: '2026-11-15' },
    ],
    bookings: [], whatsapp_channels: [],
  };
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ tier: 'free', capabilities: [], overrides: [] }), { status: 200 })));
  vi.stubGlobal('alert', vi.fn());
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const card = (label: string) => screen.getByText(label).parentElement!;
const lines = (label: string) => [...card(label).querySelectorAll('p:first-child > span')].map(s => s.textContent);
async function openShop() {
  render(<MemoryRouter><Businesses /></MemoryRouter>);
  await userEvent.click(await screen.findByText('Alpha Shop'));
  await screen.findByText('Collections');
}

describe('X3: Financial Summary per currency', () => {
  it('collections and refunds: one line per currency, never one added figure', async () => {
    await openShop();
    expect(lines('Collections')).toEqual(['£30 GBP', '₦1,000 NGN']);
    expect(lines('Refunds')).toEqual(['£0 GBP', '₦100 NGN']);
    expect(card('Collections').textContent).not.toContain('1,030');
  });

  it('fees take their payment\'s currency (looked up by id when outside the list); a fee with no payment says so', async () => {
    await openShop();
    expect(lines('Platform Fees')).toEqual(['£3 GBP', '₦57 NGN', '2 (currency not recorded)']);
    expect(lines('Gateway Fees')).toEqual(['£1 GBP', '₦20 NGN', '1 (currency not recorded)']);
    expect(f.idLookups).toEqual([['n-pend']]);
  });

  it('paid and processing payouts per currency; each recent payout in its own currency', async () => {
    await openShop();
    expect(lines('Paid payouts')).toEqual(['£20 GBP', '₦400 NGN', '9 (currency not recorded)']);
    expect(screen.getByText('Processing reservations: £15 GBP')).toBeTruthy();
    const recent = within(screen.getByText('Recent Payouts').parentElement!);
    expect(recent.getByText('₦400')).toBeTruthy();
    // not the home currency, so labelled
    expect(recent.getByText('£20 GBP')).toBeTruthy();
    expect(recent.getByText('9 (currency not recorded)')).toBeTruthy();
  });

  it('CAD and USD (both "$") are told apart by their currency codes', async () => {
    f.tables.payments = [pay('c1', 100, 'CAD'), pay('u1', 100, 'USD')];
    f.tables.platform_fees = [];
    f.tables.business_payouts = [
      { id: 'pc', business_id: 'shop', net_amount: 50, status: 'paid', currency: 'CAD', period_start: '2026-11-01', period_end: '2026-11-07', paid_at: '2026-11-08', created_at: '2026-11-08' },
      { id: 'pu', business_id: 'shop', net_amount: 50, status: 'paid', currency: 'USD', period_start: '2026-11-01', period_end: '2026-11-07', paid_at: '2026-11-08', created_at: '2026-11-07' },
    ];
    await openShop();
    const collections = lines('Collections');
    expect(collections).toHaveLength(2);
    expect(collections[0]).toMatch(/100.* CAD$/);
    expect(collections[1]).toMatch(/100.* USD$/);
    expect(new Set(collections).size).toBe(2);
    const recent = within(screen.getByText('Recent Payouts').parentElement!);
    expect(recent.getByText(/50.* CAD$/)).toBeTruthy();
    expect(recent.getByText(/50.* USD$/)).toBeTruthy();
  });

  it('a one-currency shop looks as before: one line in that currency', async () => {
    f.tables.payments = [pay('n1', 1000, 'NGN')];
    f.tables.platform_fees = [fee('f1', 'n1', 50, 20)];
    f.tables.business_payouts = [];
    await openShop();
    expect(lines('Collections')).toEqual(['₦1,000']);
    expect(lines('Platform Fees')).toEqual(['₦50']);
    expect(lines('Paid payouts')).toEqual(['₦0']);
    expect(f.idLookups).toEqual([]);
  });
});

describe('moneyByCurrency helpers', () => {
  it('sums apart by currency; empty means 0 in the home currency', () => {
    const sums = sumByCurrency([{ c: 'NGN', v: 2 }, { c: 'GBP', v: 1 }, { c: 'NGN', v: 3 }, { c: null, v: 4 }], r => r.c, r => r.v);
    expect([...sums.entries()]).toEqual([['NGN', 5], ['GBP', 1], [null, 4]]);
    expect(formatByCurrency(sums, 'NGN')).toEqual(['£1 GBP', '₦5 NGN', '4 (currency not recorded)']);
    // home currency only: unlabelled, as before
    expect(formatByCurrency(new Map([['NGN', 5]]), 'NGN')).toEqual(['₦5']);
    expect(formatByCurrency(new Map(), 'GBP')).toEqual(['£0']);
  });
});
