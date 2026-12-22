// @vitest-environment jsdom
/**
 * Recorded historical reporting is independent of the current fee plan.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import FinancialsPage from '../page';

const f = vi.hoisted(() => ({ mode: 'direct_split', tier: 'free', tables: [] as string[], feeSelects: [] as string[], fees: [] as unknown[], summary: {} as Record<string,unknown> }));
vi.mock('@/components/dashboard/DashboardProvider', () => ({
  useDashboard: () => ({ business: { id: 'b1' }, userId: 'owner-1' }),
  useBusiness: () => ({ id: 'b1', country_code: 'NG', category: 'retail', payout_mode: f.mode, subscription_tier: f.tier }),
}));
vi.mock('@/hooks/useCategoryConfig', () => ({ useCategoryConfig: () => ({ labels: { personLabel: 'Customer', quantityLabel: 'qty' } }) }));
vi.mock('@/components/dashboard/PageHelp', () => ({ PageHelp: () => null }));
vi.mock('@/components/dashboard/CsvExportButton', () => ({ CsvExportButton: () => null }));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    rpc: async (name: string) => (name === 'get_business_revenue_totals'
      ? { data: [{ booking_revenue: 10000, order_revenue: 0, invoice_revenue: 0, total_revenue: 10000 }], error: null }
      : { data: [], error: null }),
    from(table: string) {
      f.tables.push(table);
      const q: Record<string, unknown> = {};
      for (const m of ['select', 'eq', 'in', 'is', 'order', 'limit', 'range']) q[m] = () => q;
      q.select = (cols: string) => { if (table === 'platform_fees') f.feeSelects.push(cols); return q; };
      q.maybeSingle = async () => ({ data: table === 'payout_accounts' ? { platform_percentage: 2.5 } : null, error: null });
      q.then = (res: (v: unknown) => unknown) => Promise.resolve({
        data: table === 'platform_fees' ? f.fees : [], error: null,
      }).then(res);
      return q;
    },
  }),
}));

beforeEach(() => { vi.stubGlobal('fetch', vi.fn(async () => Response.json({ summary: f.summary }))); Object.assign(f, { summary: { currency: 'NGN', platformFees: 77, providerFees: 20, matchedComplete: true, matchedRevenueCurrencyCompatible: true, matchedRevenue: 10000, matchedPlatformFees: 77, matchedProviderFees: 20, matchedRefundsOutsideRevenue: 0, totalRefunds: 0, allFeesComplete: true, allProviderVerified: true }, mode: 'direct_split', tier: 'free', tables: [], feeSelects: [], fees: [{ fee_total: 77, is_direct_transfer: false, payments: null }] }); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function feeCard() {
  const label = screen.getByText('Platform Fees');
  return label.parentElement?.textContent || '';
}

describe('financials page recorded fees', () => {
  it.each(['free', 'growth', 'business'])('preserves actual historical fee after current plan moves to %s', async tier => {
    f.tier = tier;
    render(<FinancialsPage />);
    await screen.findByText('Platform Fees');
    await vi.waitFor(() => expect(feeCard()).toContain('77'));
    expect(f.tables).not.toContain('payout_accounts');
    expect(f.feeSelects).toEqual([]);
  });
  it('platform-managed displays the same recorded fees', async () => {
    f.mode = 'platform_managed'; render(<FinancialsPage />);
    await vi.waitFor(() => expect(feeCard()).toContain('77'));
  });
  it('keeps proven gross visible when fees are unavailable, but suppresses mixed currency gross', async () => {
    f.summary.matchedComplete = false; f.summary.platformFees = null;
    let view = render(<FinancialsPage />);
    await vi.waitFor(() => expect(screen.getByText('Total Revenue').parentElement?.textContent).toContain('10,000'));
    view.unmount();
    f.summary.matchedRevenueCurrencyCompatible = false;
    view = render(<FinancialsPage />);
    await screen.findByText('Total revenue cannot be fully reconciled in one currency.');
    expect(screen.getByText('Total Revenue').parentElement?.textContent).toContain('—');
  });
  it('shows unknown if the exact recorded projection has no known amount', async () => {
    f.summary.platformFees = null; f.summary.matchedComplete = false;
    render(<FinancialsPage />);
    await vi.waitFor(() => expect(feeCard()).toContain('—'));
    expect(screen.getByText(/Recorded fee totals may be incomplete/)).toBeTruthy();
  });
});
