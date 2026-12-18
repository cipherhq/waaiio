/**
 * The refundable balance of each taxed item (refund fix PR 5, r7 AT-34a): a
 * refund that failed or that an admin declined refunded nothing, so its items
 * stay refundable; every other refund (finished or still open) counts as used.
 * The database reservation (M572) uses the same rule.
 */
import { describe, expect, it } from 'vitest';
import { loadTaxRefundLines, refundLineSelection } from '../refund-ui';

function db(refunds: { status: string; grossMinor: number; id?: string }[], originals = [{ id: 'item', description: 'Dinner', grossAmount: 10000, quantity: 1 }]) {
  return {
    from: (table: string) => ({
      select: () => {
        const notStatuses: string[] = [];
        const q: any = {
          eq: () => q,
          neq: (column: string, value: string) => { if (column === 'status') notStatuses.push(value); return q; },
          single: async () => table === 'payments'
            ? { data: { tax_allocation: { lines: originals.map(({id,grossAmount}) => ({id,grossAmount})) }, order_id: 'o1', booking_id: null, invoice_id: null }, error: null }
            : { data: { tax_snapshot: { lines: originals } }, error: null },
          then: (resolve: (v: unknown) => unknown) => Promise.resolve({
            data: refunds.filter(r => !notStatuses.includes(r.status)).map(r => ({ tax_allocation: { lines: [{ id: r.id ?? 'item', grossAmount: r.grossMinor }] } })),
            error: null,
          }).then(resolve),
        };
        return q;
      },
    }),
  };
}

describe('refundable taxed item balance', () => {
  it('a declined or failed refund frees its items; finished and open refunds count as used', async () => {
    const lines = await loadTaxRefundLines(db([
      { status: 'declined', grossMinor: 6000 },
      { status: 'failed', grossMinor: 1000 },
      { status: 'success', grossMinor: 2000 },
      { status: 'awaiting_approval', grossMinor: 2000 },
    ]), 'pay', 'biz');
    expect(lines).toEqual([{ id: 'item', label: 'Dinner', remainingMinor: 6000, zeroValue: false, quantity: 1 }]);
  });
  it('keeps repeated product and add-on tax IDs independent even when descriptions match', async () => {
    const parent = 'product:11111111-1111-4111-8111-111111111111:base';
    const ids = [`${parent}:line:1`,`${parent}:line:2`,`addon:${parent}:line:2:22222222-2222-4222-8222-222222222222`];
    const lines = await loadTaxRefundLines(db([{ status:'success', grossMinor:2000, id:ids[0] }], ids.map((id,index)=>({id,description:index===2?'Extra':'Dinner',grossAmount:index===2?1000:10000,quantity:1}))), 'pay', 'biz');
    expect(lines?.map(({id,remainingMinor})=>({id,remainingMinor}))).toEqual([{id:ids[0],remainingMinor:8000},{id:ids[1],remainingMinor:10000},{id:ids[2],remainingMinor:1000}]);
    expect(refundLineSelection(lines!,{[ids[1]]:'25.00'})).toEqual({taxSelection:{mode:'lines',lines:[{id:ids[1],grossAmount:2500}]},amount:25});
  });

});
