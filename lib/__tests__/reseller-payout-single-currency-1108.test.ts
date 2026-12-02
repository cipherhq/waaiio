/**
 * #1108 follow-up (coordinator decision A): reseller payout generation refuses a
 * period whose commission is in more than one currency or has a fee of unknown
 * currency, and labels a single-currency payout with its real currency.
 * Holdback, deductions and who gets paid are unchanged.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({
  fees: [] as Array<Record<string, unknown>>,
  feeSelect: '',
  inserts: [] as Array<Record<string, unknown>>,
}));

vi.mock('@/lib/admin-auth', () => ({ requirePlatformAdmin: vi.fn(async () => ({ id: 'admin-1', role: 'admin' })) }));
vi.mock('@/lib/admin-step-up', () => ({
  consumeStepUpOrPasskeyWaiver: vi.fn(async () => undefined),
  StepUpError: class StepUpError extends Error {},
}));
vi.mock('@/lib/admin-audit', () => ({ logAdminAudit: vi.fn(async () => ({ error: null })) }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } }));
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    from(table: string) {
      const c: Record<string, any> = {};
      const self = () => c;
      Object.assign(c, { eq: self, gte: self, lt: self });
      c.select = (columns: string) => { if (table === 'platform_fees') state.feeSelect = columns; return c; };
      c.insert = (row: Record<string, unknown>) => { state.inserts.push(row); return c; };
      c.single = async () => ({ data: { id: 'payout-1', ...state.inserts.at(-1) }, error: null });
      c.maybeSingle = async () => table === 'resellers'
        ? { data: { id: 'r1', created_at: '2020-01-01T00:00:00Z' }, error: null }
        : { data: null, error: null };
      c.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ data: state.fees, error: null }).then(resolve);
      return c;
    },
  }),
}));

import { POST } from '@/app/api/admin/reseller-payouts/route';
import { MIXED_CURRENCY_PAYOUT_MESSAGE } from '@/shared/reseller-money';

function generate() {
  return POST(new NextRequest('http://localhost/api/admin/reseller-payouts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reseller_id: 'r1', period_start: '2026-11-01', period_end: '2026-12-01', stepUpId: 's1' }),
  }));
}

beforeEach(() => { state.fees = []; state.feeSelect = ''; state.inserts = []; });

describe('reseller payout generation is single-currency', () => {
  it('reads each fee\'s currency from its payment', async () => {
    state.fees = [{ reseller_commission: 15, payments: { currency: 'NGN' } }];
    await generate();
    expect(state.feeSelect).toContain('payments(currency)');
  });

  it('one currency: payout carries that currency and its total (old code labelled USD)', async () => {
    state.fees = [
      { reseller_commission: 1500, payments: { currency: 'NGN' } },
      { reseller_commission: 500, payments: { currency: 'NGN' } },
    ];
    const res = await generate();
    expect(res.status).toBe(201);
    expect(state.inserts).toHaveLength(1);
    // Holdback rule unchanged: reseller older than 90 days -> 0%
    expect(state.inserts[0]).toMatchObject({ currency: 'NGN', gross_commission: 2000, holdback: 0, net_amount: 2000, status: 'pending' });
  });

  it('NGN and USD in one period: refused with a plain message, nothing created', async () => {
    state.fees = [
      { reseller_commission: 1500, payments: { currency: 'NGN' } },
      { reseller_commission: 2, payments: { currency: 'USD' } },
    ];
    const res = await generate();
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toMatchObject({ error: MIXED_CURRENCY_PAYOUT_MESSAGE, code: 'mixed_currency' });
    expect(body.currencies.sort()).toEqual(['NGN', 'USD']);
    expect(state.inserts).toHaveLength(0);
  });

  it('a fee whose currency is unknown: refused, nothing created', async () => {
    state.fees = [
      { reseller_commission: 1500, payments: { currency: 'NGN' } },
      { reseller_commission: 3, payments: null },
    ];
    const res = await generate();
    expect(res.status).toBe(409);
    expect(state.inserts).toHaveLength(0);
  });

  it('zero-commission rows do not count as a second currency', async () => {
    state.fees = [
      { reseller_commission: 1500, payments: { currency: 'NGN' } },
      { reseller_commission: 0, payments: null },
    ];
    const res = await generate();
    expect(res.status).toBe(201);
    expect(state.inserts[0]).toMatchObject({ currency: 'NGN', gross_commission: 1500 });
  });

  it('no commission in the period: unchanged behaviour (zero payout, previous default label)', async () => {
    const res = await generate();
    expect(res.status).toBe(201);
    expect(state.inserts[0]).toMatchObject({ currency: 'USD', gross_commission: 0, net_amount: 0 });
  });
});
