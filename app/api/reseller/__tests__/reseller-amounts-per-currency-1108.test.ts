/**
 * #1108 follow-up: the reseller-facing stats, commissions and analytics routes
 * return major-unit amounts per currency and never sum across currencies.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  fees: [] as Array<Record<string, unknown>>,
  selects: [] as Array<{ table: string; columns: string }>,
}));

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'user-1' } } }) },
    from(table: string) {
      const c: Record<string, any> = {};
      const self = () => c;
      Object.assign(c, { eq: self, gt: self, gte: self, lt: self, in: self, order: self, limit: self });
      c.select = (columns: string) => { state.selects.push({ table, columns }); return c; };
      const result = () => {
        if (table === 'resellers') return { data: { id: 'res-1', commission_percentage: 10, billing_type: 'revenue_share', max_sub_accounts: 50 }, error: null };
        if (table === 'platform_fees') return { data: state.fees, error: null };
        if (table === 'businesses') return { data: [{ id: 'biz-1', name: 'Shop', category: 'retail', status: 'active', created_at: '2020-01-01' }], error: null, count: 1 };
        return { data: [], error: null };
      };
      c.maybeSingle = async () => result();
      c.then = (resolve: (v: unknown) => unknown) => Promise.resolve(result()).then(resolve);
      return c;
    },
  }),
}));

import { GET as stats } from '../stats/route';
import { GET as commissions } from '../commissions/route';
import { GET as analytics } from '../analytics/route';

beforeEach(() => {
  state.selects = [];
  state.fees = [
    { id: 'f1', business_id: 'biz-1', transaction_amount: 5000, reseller_commission: 15, created_at: new Date().toISOString(), payments: { currency: 'NGN' } },
    { id: 'f2', business_id: 'biz-1', transaction_amount: 50, reseller_commission: 0.15, created_at: new Date().toISOString(), payments: { currency: 'USD' } },
    { id: 'f3', business_id: 'biz-1', transaction_amount: 10, reseller_commission: 0.03, created_at: new Date().toISOString(), payments: { currency: 'USD' } },
  ];
});

describe('reseller routes keep totals per currency', () => {
  it('stats: per-currency major-unit totals, currency read from the payment', async () => {
    const body = await (await stats()).json();
    expect(body.stats.revenue.total).toEqual({ NGN: 5000, USD: 60 });
    expect(body.stats.commission.total).toEqual({ NGN: 15, USD: 0.18 });
    expect(state.selects.filter(s => s.table === 'platform_fees').every(s => s.columns.includes('payments(currency)'))).toBe(true);
  });

  it('commissions: each entry carries its own currency', async () => {
    const body = await (await commissions()).json();
    expect(body.commissions.map((c: { amount: number; currency: string }) => [c.amount, c.currency]))
      .toEqual([[15, 'NGN'], [0.15, 'USD'], [0.03, 'USD']]);
  });

  it('analytics: account and monthly totals are per currency', async () => {
    const body = await (await analytics()).json();
    expect(body.accounts[0].total_revenue).toEqual({ NGN: 5000, USD: 60 });
    expect(body.accounts[0].commission_generated).toEqual({ NGN: 15, USD: 0.18 });
    expect(body.monthly_trend.at(-1).commission).toEqual({ NGN: 15, USD: 0.18 });
  });
});
