import type { loadTaxRefundLines } from '../refund-ui';

export const dinnerId = 'product:11111111-1111-4111-8111-111111111111:base';
export const firstDinner = `${dinnerId}:line:1`;
export const secondDinner = `${dinnerId}:line:2`;
const addOn = '22222222-2222-4222-8222-222222222222';
export const firstExtra = `addon:${firstDinner}:${addOn}`;
export const secondExtra = `addon:${secondDinner}:${addOn}`;

export const repeatSale = [
  { id: firstDinner, description: 'Dinner', grossAmount: 1000, quantity: 1 },
  { id: firstExtra, description: 'Extra', grossAmount: 100, quantity: 1 },
  { id: secondDinner, description: 'Dinner', grossAmount: 1000, quantity: 1 },
  { id: secondExtra, description: 'Extra', grossAmount: 100, quantity: 1 },
];

export function refundDisplayDb(
  originals: { id: string; description?: string; grossAmount: number; quantity: number }[] = repeatSale,
  allocation = originals.map(({ id, grossAmount }) => ({ id, grossAmount })),
): Parameters<typeof loadTaxRefundLines>[0] {
  return {
    from: (table: string) => ({
      select: () => {
        const query = {
          eq: () => query,
          neq: () => query,
          single: async () => ({
            data: table === 'payments'
              ? { tax_allocation: { lines: allocation }, order_id: 'order' }
              : { tax_snapshot: { lines: originals } },
            error: null,
          }),
          then: (resolve: (value: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(resolve),
        };
        return query;
      },
    }),
  } as unknown as Parameters<typeof loadTaxRefundLines>[0];
}
