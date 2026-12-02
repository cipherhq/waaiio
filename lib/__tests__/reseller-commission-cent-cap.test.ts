/**
 * #1108 follow-up: reseller commission is rounded to the cent (Owner 2026-11-18)
 * and capped at the platform fee; reseller totals are kept per currency.
 *
 * Covers the shared helpers and both recordPlatformFee paths (v1 pinned and
 * legacy v0) with the real fee calculators. Commission rates are unchanged.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/platformSettings', () => ({
  loadPlatformSettings: vi.fn(async () => ({
    pricing_tiers: {
      free: { feePercentage: 3, feeFlat: 0 },
      growth: { feePercentage: 1.5, feeFlat: 0 },
      business: { feePercentage: 1, feeFlat: 0 },
    },
  })),
}));
vi.mock('@/lib/trial-status', async (orig) => ({
  ...(await orig<typeof import('@/lib/trial-status')>()),
  resolveTrialStatus: vi.fn(async () => false),
}));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn() }));

import { recordPlatformFee } from '@/lib/payments/process-success';
import {
  UNKNOWN_CURRENCY, addTotals, computeResellerCommission, feeRowCurrency, formatMoney,
  formatTotals, subtractTotalsFloorZero, sumByCurrency, totalsSortKey,
} from '@/shared/reseller-money';

type Row = Record<string, unknown>;

function stub(rows: Record<string, Row | null>) {
  const inserts: Array<{ table: string; row: Row }> = [];
  const client = {
    from(table: string) {
      const chain: Record<string, unknown> = {};
      const self = () => chain;
      Object.assign(chain, {
        select: self, eq: self, is: self, limit: self,
        single: async () => ({ data: rows[table] ?? null, error: null }),
        maybeSingle: async () => ({ data: rows[table] ?? null, error: null }),
        insert: async (row: Row) => { inserts.push({ table, row }); return { error: null }; },
      });
      return chain;
    },
  };
  return { client: client as never, inserts };
}

const BIZ = {
  subscription_tier: 'free', trial_ends_at: null, payout_mode: 'platform_managed',
  custom_fee_percentage: null, custom_fee_flat: null, reseller_id: 'res-1',
};
const reseller = (pct: number, status = 'active') => ({ id: 'res-1', commission_percentage: pct, status });

describe('computeResellerCommission', () => {
  it('default 10% rounds to the cent', () => {
    expect(computeResellerCommission(1.5, 10)).toBe(0.15);
    expect(computeResellerCommission(20.2, 10)).toBe(2.02);
    expect(computeResellerCommission(0.29, 10)).toBe(0.03); // 2.9 cents, half-up to 3
  });

  it('half a cent rounds up', () => {
    expect(computeResellerCommission(0.75, 70)).toBe(0.53); // 52.5 cents
  });

  it('never exceeds the fee, even at or above 100%', () => {
    expect(computeResellerCommission(0.75, 100)).toBe(0.75);
    expect(computeResellerCommission(0.75, 150)).toBe(0.75);
    expect(computeResellerCommission(0.01, 99.99)).toBe(0.01);
    for (const fee of [0.01, 0.03, 0.75, 1.5, 7.49, 99.99]) {
      for (const pct of [10, 49.99, 50, 66.67, 99.5, 100, 999.99]) {
        expect(computeResellerCommission(fee, pct)).toBeLessThanOrEqual(fee);
      }
    }
  });

  it('zero, negative or invalid inputs give no commission', () => {
    expect(computeResellerCommission(0, 10)).toBe(0);
    expect(computeResellerCommission(-5, 10)).toBe(0);
    expect(computeResellerCommission(5, 0)).toBe(0);
    expect(computeResellerCommission(5, 'abc')).toBe(0);
    expect(computeResellerCommission('1.50', '10.00')).toBe(0.15); // numeric strings from PostgREST
  });
});

describe('per-currency totals', () => {
  const fees = [
    { reseller_commission: 500, payments: { currency: 'NGN' } },
    { reseller_commission: 0.1, payments: { currency: 'USD' } },
    { reseller_commission: 0.2, payments: [{ currency: 'usd' }] },
    { reseller_commission: 7, payments: null },
  ];

  it('never sums across currencies; unknown currency kept apart', () => {
    const totals = sumByCurrency(fees, feeRowCurrency, f => f.reseller_commission);
    expect(totals).toEqual({ NGN: 500, USD: 0.3, [UNKNOWN_CURRENCY]: 7 });
  });

  it('add and subtract stay per currency and floor at zero', () => {
    const earned = { NGN: 500, USD: 0.3 };
    const paid = { NGN: 200, USD: 1 };
    expect(subtractTotalsFloorZero(earned, paid)).toEqual({ NGN: 300, USD: 0 });
    expect(addTotals(earned, paid)).toEqual({ NGN: 700, USD: 1.3 });
  });

  it('formats major units in each currency, never divided by 100', () => {
    expect(formatMoney(10000, 'USD')).toBe('$10,000.00');
    expect(formatTotals({ USD: 0.3, NGN: 500 })).toBe('NGN 500.00 · $0.30'.replace('NGN ', 'NGN '));
    expect(formatTotals({ [UNKNOWN_CURRENCY]: 7 })).toBe('7.00 (currency unknown)');
    expect(formatTotals({})).toBe('0');
  });

  it('sort key groups by currency, then orders by amount', () => {
    expect(totalsSortKey({ USD: 9 }) < totalsSortKey({ USD: 10 })).toBe(true);
    expect(totalsSortKey({ NGN: 1_000_000 }) < totalsSortKey({ USD: 1 })).toBe(true);
    expect(totalsSortKey({})).toBe('');
  });
});

describe('recordPlatformFee stores a cent-rounded, capped commission', () => {
  it('legacy v0: $25 at 3% = 0.75 fee; 70% commission is 0.53 (old whole-unit rounding gave 1.00 > fee)', async () => {
    const { client, inserts } = stub({ businesses: BIZ, resellers: reseller(70) });
    await recordPlatformFee(client, { businessId: 'biz-a', paymentAmount: 25, paymentRouting: 'platform' });
    expect(inserts[0].row).toMatchObject({ fee_total: 0.75, reseller_id: 'res-1', reseller_commission: 0.53 });
  });

  it('legacy v0: default 10% on ₦5,000 at 3% (fee 150) is 15', async () => {
    const { client, inserts } = stub({ businesses: BIZ, resellers: reseller(10) });
    await recordPlatformFee(client, { businessId: 'biz-a', paymentAmount: 5000, paymentRouting: 'byo' });
    expect(inserts[0].row).toMatchObject({ fee_total: 150, reseller_commission: 15, is_direct_transfer: true });
  });

  it('legacy v0: a rate above 100% is capped at the fee', async () => {
    const { client, inserts } = stub({ businesses: BIZ, resellers: reseller(150) });
    await recordPlatformFee(client, { businessId: 'biz-a', paymentAmount: 25, paymentRouting: 'platform' });
    expect(inserts[0].row).toMatchObject({ fee_total: 0.75, reseller_commission: 0.75 });
  });

  it('legacy v0: suspended reseller gets nothing (unchanged)', async () => {
    const { client, inserts } = stub({ businesses: BIZ, resellers: reseller(70, 'suspended') });
    await recordPlatformFee(client, { businessId: 'biz-a', paymentAmount: 25, paymentRouting: 'platform' });
    expect(inserts[0].row).toMatchObject({ reseller_id: null, reseller_commission: 0 });
  });

  it('v1 pinned: commission is cent-rounded and never above the recorded fee', async () => {
    const snapshot = {
      pricing_tiers: {
        free: { feePercentage: 3, feeFlat: 0 },
        growth: { feePercentage: 1.5, feeFlat: 0 },
        business: { feePercentage: 1, feeFlat: 0 },
      },
      category_fee_rates: {},
    };
    for (const pct of [10, 70, 150]) {
      const { client, inserts } = stub({
        platform_config_versions: { config_snapshot: snapshot },
        businesses: { payout_mode: 'platform_managed', reseller_id: 'res-1' },
        resellers: reseller(pct),
      });
      await recordPlatformFee(client, {
        businessId: 'biz-a', paymentAmount: 25,
        feePolicyVersion: 1, configVersionId: 'cfg-1', transactionCategory: 'booking',
        feeBasis: { payment_routing: 'platform', tier: 'free', is_in_trial: false, custom_fee_percentage: null, custom_fee_flat: null },
      } as never);
      const row = inserts[0].row;
      const fee = Number(row.fee_total);
      expect(fee).toBeGreaterThan(0);
      expect(row.reseller_commission).toBe(computeResellerCommission(fee, pct));
      expect(Number(row.reseller_commission)).toBeLessThanOrEqual(fee);
      expect(Number(Number(row.reseller_commission).toFixed(2))).toBe(row.reseller_commission);
    }
  });
});
