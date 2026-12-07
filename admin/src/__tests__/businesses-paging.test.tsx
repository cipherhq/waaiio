/**
 * Refund fix PR 6b (R8.6), rendered: the shop's payments and platform_fees reads
 * on Admin Businesses are paged in steps of 1,000 until a short page, so the
 * sums cover every row. The stand-in database answers at most 1,000 rows per
 * read, as the API does. Sums and card labels are unchanged; a failed page is a
 * failed read.
 */
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Row = Record<string, unknown>;
type Result = { data: Row[] | null; error: unknown; count?: number };
const f = vi.hoisted(() => ({
  payments: [] as Row[], fees: [] as Row[], failPage: null as null | { table: string; from: number },
  pages: [] as Array<{ table: string; from: number; to: number }>,
}));
const business = (id: string, name: string) => ({
  id, name, slug: id, bot_code: id, category: 'services', flow_type: null,
  country_code: 'NG', subscription_tier: 'free', payout_mode: 'platform_managed',
  status: 'active', phone: null, city: null, neighborhood: null, created_at: '2026-01-01',
  verification_level: 'basic', verification_status: 'approved', payout_limit_monthly: null,
  assigned_channel_id: null, custom_fee_percentage: null, custom_fee_flat: null,
  payment_channels: null, messaging_suspended: false,
});
vi.mock('@/lib/supabase', () => {
  const from = (table: string) => {
    if (['business_capabilities', 'capability_overrides'].includes(table)) throw new Error('Direct capability read forbidden');
    let columns = '';
    let range: [number, number] | null = null;
    const result = async (): Promise<Result> => {
      const all: Row[] = table === 'businesses' ? [business('synthetic-a', 'Alpha Shop')]
        : table === 'payments' ? f.payments
          : table === 'platform_fees' ? f.fees : [];
      if (range) {
        f.pages.push({ table: table + ':' + columns, from: range[0], to: range[1] });
        if (f.failPage && f.failPage.table === table && f.failPage.from === range[0]) return { data: null, error: { message: 'read failed' } };
      }
      // The API answers at most 1,000 rows per read.
      const [start, end] = range ?? [0, 999];
      return { data: all.slice(start, Math.min(end, start + 999) + 1), error: null, count: 0 };
    };
    const chain = {
      select: (c: string) => { columns = c; return chain; },
      eq: () => chain, in: () => chain, is: () => chain, gt: () => chain, order: () => chain, limit: () => chain,
      range: (a: number, b: number) => { range = [a, b]; return chain; },
      maybeSingle: async () => { const value = await result(); return { ...value, data: value.data?.[0] || null }; },
      then: (resolve: (value: Result) => unknown, reject?: (reason: unknown) => unknown) => result().then(resolve, reject),
    };
    return chain;
  };
  return {
    adminDb: { from },
    supabase: { from, auth: { getSession: async () => ({ data: { session: { access_token: 'synthetic-token' } }, error: null }) } },
  };
});
vi.mock('@/components/AdminLayout', () => ({ useAdminSession: () => ({ role: 'admin' }) }));
vi.mock('@/lib/auditLog', () => ({ logAudit: vi.fn() }));
vi.mock('@/lib/adminApi', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/adminApi')>(),
  adminApiGet: async (path: string) => {
    if (!path.startsWith('/api/admin/payouts/figures')) return new Response(JSON.stringify({ businessId: path.split('/')[4], ownerEmail: null }), { status: 200 });
    return new Response(JSON.stringify({ figures: { owed_now: 0 } }), { status: 200 });
  },
}));
vi.mock('@/lib/verification', () => ({ getCurrencyCode: () => 'NGN' }));
vi.mock('@/lib/formatters', () => ({
  fmtCurrency: (value: number) => 'M ' + value,
  fmtDate: () => 'date', fmtDateTime: () => 'date',
}));
vi.mock('@/hooks/useStepUp', () => ({
  useStepUp: () => ({ execute: vi.fn(), reset: vi.fn(), submitCode: vi.fn(), isPending: false, state: { phase: 'idle' } }),
}));
vi.mock('@/components/StepUpDialog', () => ({ StepUpDialog: () => null }));
import Businesses from '@/pages/Businesses';

const card = (label: string) => screen.getByText(label).parentElement!;

beforeEach(() => {
  // 2,500 sales: amount 2, refunded 1 each; 2,500 fee rows: fee 3, gateway fee 1 each.
  f.payments = Array.from({ length: 2500 }, (_, i) => ({ id: `pay-${i}`, status: 'success', amount: 2, refund_amount: 1, currency: 'NGN' }));
  f.fees = Array.from({ length: 2500 }, (_, i) => ({ payment_id: `pay-${i}`, is_direct_transfer: false, fee_total: 3, gateway_fee: 1, refunded_at: null }));
  f.failPage = null; f.pages = [];
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ tier: 'free', capabilities: [], overrides: [] }), { status: 200 })));
  vi.stubGlobal('alert', vi.fn());
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('Admin Businesses: sums over more than 1,000 rows (R8.6)', () => {
  it('2,500 payments and 2,500 fee rows: every card sums the full total', async () => {
    render(<Businesses />);
    await userEvent.click(await screen.findByText('Alpha Shop'));
    await screen.findByText('Collections');
    expect(card('Collections')).toHaveTextContent('M 5000');
    expect(card('Refunds')).toHaveTextContent('M 2500');
    expect(card('Platform Fees')).toHaveTextContent('M 7500');
    expect(card('Gateway Fees')).toHaveTextContent('M 2500');
    // Read in pages of 1,000 until a short page.
    const pagesOf = (t: string) => f.pages.filter(p => p.table === t).map(p => [p.from, p.to]);
    expect(pagesOf('payments:id, amount, refund_amount, currency')).toEqual([[0, 999], [1000, 1999], [2000, 2999]]);
    expect(pagesOf('platform_fees:payment_id, fee_total, gateway_fee')).toEqual([[0, 999], [1000, 1999], [2000, 2999]]);
    expect(pagesOf('platform_fees:payment_id, is_direct_transfer')).toEqual([[0, 999], [1000, 1999], [2000, 2999]]);
  });

  it('exactly 1,000 rows: one more (empty) page is read, and the sums stay whole', async () => {
    f.payments = f.payments.slice(0, 1000);
    f.fees = f.fees.slice(0, 1000);
    render(<Businesses />);
    await userEvent.click(await screen.findByText('Alpha Shop'));
    await screen.findByText('Collections');
    expect(card('Collections')).toHaveTextContent('M 2000');
    expect(card('Platform Fees')).toHaveTextContent('M 3000');
    expect(f.pages.filter(p => p.table.startsWith('payments:')).map(p => p.from)).toEqual([0, 1000]);
  });

  it('a failed page is a failed read: the error shows and no partial sum', async () => {
    f.failPage = { table: 'payments', from: 1000 };
    render(<Businesses />);
    await userEvent.click(await screen.findByText('Alpha Shop'));
    expect(await screen.findByText('Financial summary could not be loaded. Please retry.')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText('Collections')).toBeNull());
    expect(screen.queryByText('M 2000')).toBeNull();
  });
});
