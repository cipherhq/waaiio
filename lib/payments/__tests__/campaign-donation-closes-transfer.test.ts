/**
 * Owner 2026-12-06 ("Close the transfer option"): once a bot donor's online
 * payment succeeds, the bank transfer offered beside it closes, so the shop
 * cannot confirm it and count the donation twice. The database refuses such a
 * transfer too (M589, lib/__tests__/campaign-donations-589-db.test.ts).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(), withContext: vi.fn().mockReturnThis() },
}));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn() }));
vi.mock('@/lib/getPlatformFees', () => ({ getPlatformFees: vi.fn().mockResolvedValue({ feePercentage: 3, feeFlat: 0, feeTotal: 150 }) }));

import { processCampaignDonation } from '../process-success';

type Call = { table: string; op: string; payload?: unknown; filters: Array<[string, unknown]> };
let calls: Call[];
let applyResult: unknown;
let closeError: unknown;

function db() {
  const from = (table: string) => {
    const call: Call = { table, op: 'select', filters: [] };
    calls.push(call);
    const q: any = {};
    for (const m of ['select', 'order', 'limit', 'in', 'is', 'neq']) q[m] = () => q;
    q.eq = (k: string, v: unknown) => { call.filters.push([k, v]); return q; };
    q.update = (p: unknown) => { call.op = 'update'; call.payload = p; return q; };
    q.insert = (p: unknown) => { call.op = 'insert'; call.payload = p; return q; };
    const result = () => {
      if (table === 'payments') return { data: { gateway_reference: 'psk_ref_1', business_id: 'biz-1' }, error: null };
      if (table === 'campaigns') return { data: { business_id: 'biz-1' }, error: null };
      if (table === 'pending_transfers') return { data: null, error: closeError };
      return { data: null, error: null };
    };
    q.single = async () => result();
    q.maybeSingle = async () => result();
    q.then = (res: any, rej: any) => Promise.resolve(result()).then(res, rej);
    return q;
  };
  return { from, rpc: async () => ({ data: applyResult, error: null }) } as any;
}

beforeEach(() => {
  calls = [];
  closeError = null;
  applyResult = { applied: true, is_legacy: true, amount: 5000 };
});

describe('processCampaignDonation closes the linked bank transfer', () => {
  it('closes only this shop and campaign pending transfer that names this online payment', async () => {
    await processCampaignDonation(db(), 'pay-1', 'camp-1', 5000);
    const close = calls.find(c => c.table === 'pending_transfers');
    expect(close).toBeDefined();
    expect(close!.op).toBe('update');
    expect(close!.payload).toMatchObject({ status: 'cancelled', rejected_reason: 'paid_online' });
    expect(close!.filters).toEqual([
      ['business_id', 'biz-1'], ['campaign_id', 'camp-1'], ['status', 'pending'],
      ['metadata->>online_payment_reference', 'psk_ref_1'],
    ]);
  });

  it('also closes it on a replay of an already applied donation', async () => {
    applyResult = { applied: false, already_applied: true, is_legacy: false, amount: 5000 };
    await processCampaignDonation(db(), 'pay-1', 'camp-1', 5000);
    expect(calls.some(c => c.table === 'pending_transfers' && c.op === 'update')).toBe(true);
  });

  it('a failed close does not fail the paid donation (the database still refuses the transfer)', async () => {
    closeError = { message: 'boom' };
    await expect(processCampaignDonation(db(), 'pay-1', 'camp-1', 5000)).resolves.toBeUndefined();
  });

  it('a donation that was not applied closes nothing', async () => {
    applyResult = { applied: false, reason: 'donation_not_found' };
    await expect(processCampaignDonation(db(), 'pay-1', 'camp-1', 5000)).rejects.toThrow('donation_not_found');
    expect(calls.some(c => c.table === 'pending_transfers')).toBe(false);
  });
});
