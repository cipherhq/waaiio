/**
 * The refundable balance of each taxed item (refund fix PR 5, r7 AT-34a): a
 * refund that failed or that an admin declined refunded nothing, so its items
 * stay refundable; every other refund (finished or still open) counts as used.
 * The database reservation (M572) uses the same rule.
 */
import { describe, expect, it } from 'vitest';
import { loadTaxRefundLines } from '../refund-ui';

function db(refunds: { status: string; grossMinor: number }[]) {
  return {
    from: (table: string) => ({
      select: () => {
        const notStatuses: string[] = [];
        const q: any = {
          eq: () => q,
          neq: (column: string, value: string) => { if (column === 'status') notStatuses.push(value); return q; },
          single: async () => table === 'payments'
            ? { data: { tax_allocation: { lines: [{ id: 'item', grossAmount: 10000 }] }, order_id: 'o1', booking_id: null, invoice_id: null }, error: null }
            : { data: { tax_snapshot: { lines: [{ id: 'item', description: 'Dinner', grossAmount: 10000, quantity: 1 }] } }, error: null },
          then: (resolve: (v: unknown) => unknown) => Promise.resolve({
            data: refunds.filter(r => !notStatuses.includes(r.status)).map(r => ({ tax_allocation: { lines: [{ id: 'item', grossAmount: r.grossMinor }] } })),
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
});
