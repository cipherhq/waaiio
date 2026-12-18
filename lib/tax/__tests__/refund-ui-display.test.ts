import { describe, expect, it } from 'vitest';
import { loadTaxRefundLines, refundLineSelection, zeroValueReturnSelection } from '../refund-ui';
import { firstDinner, firstExtra, refundDisplayDb, repeatSale, secondDinner, secondExtra } from './refund-display-fixture';

describe('refund display labels', () => {
  it('distinguishes repeated products and adds accurate associated add-on context', async () => {
    const lines = await loadTaxRefundLines(refundDisplayDb(), 'payment', 'business');
    expect(lines?.map(({ id, label }) => ({ id, label }))).toEqual([
      { id: firstDinner, label: 'Dinner — item 1 — with Extra' },
      { id: firstExtra, label: 'Extra — item 1 — for Dinner — item 1' },
      { id: secondDinner, label: 'Dinner — item 2 — with Extra' },
      { id: secondExtra, label: 'Extra — item 2 — for Dinner — item 2' },
    ]);
    expect(refundLineSelection(lines!, { [secondDinner]: '5.00' })).toEqual({
      amount: 5, taxSelection: { mode: 'lines', lines: [{ id: secondDinner, grossAmount: 500 }] },
    });
  });

  it('uses the full sale order when the payment contains only a subset or a different order', async () => {
    const subset = [repeatSale[3], repeatSale[2]].map(({ id, grossAmount }) => ({ id, grossAmount }));
    const lines = await loadTaxRefundLines(refundDisplayDb(repeatSale, subset), 'payment', 'business');
    expect(lines?.map(line => line.label)).toEqual([
      'Extra — item 2 — for Dinner — item 2', 'Dinner — item 2 — with Extra',
    ]);
  });

  it('preserves historical named and unnamed lines, and ignores malformed parent references', async () => {
    const lines = await loadTaxRefundLines(refundDisplayDb([
      { id: 'booking', description: 'Appointment', grossAmount: 900, quantity: 1 },
      { id: 'old', grossAmount: 100, quantity: 1 },
      { id: `addon:${firstDinner}:not-an-addon-id`, description: 'Extra', grossAmount: 100, quantity: 1 },
    ]), 'payment', 'business');
    expect(lines?.map(line => line.label)).toEqual(['Appointment', 'Item 2', 'Extra']);
  });

  it('preserves an existing unique merchant name even if it equals a generated label', async () => {
    const existing = 'Dinner — item 1 — with Extra';
    const lines = await loadTaxRefundLines(refundDisplayDb([
      ...repeatSale, { id: 'other', description: existing, grossAmount: 100, quantity: 1 },
    ]), 'payment', 'business');
    const labels = lines!.map(line => line.label);
    expect(labels).toContain(existing);
    expect(lines!.find(line => line.id === 'other')?.label).toBe(existing);
    expect(lines!.find(line => line.id === firstDinner)?.label).not.toBe(existing);
    expect(new Set(labels).size).toBe(labels.length);
  });

  it('keeps zero-value returns scoped to the selected repeated line and quantity', async () => {
    const lines = await loadTaxRefundLines(refundDisplayDb([
      { id: 'first', description: 'Sample', grossAmount: 0, quantity: 1 },
      { id: 'second', description: 'Sample', grossAmount: 0, quantity: 2 },
    ]), 'payment', 'business');
    expect(lines?.map(line => line.label)).toEqual(['Sample — item 1', 'Sample — item 2']);
    expect(zeroValueReturnSelection(lines!, { second: '2' })).toEqual({
      amount: 0, taxSelection: { mode: 'items', items: [{ id: 'second', quantity: 2 }] },
    });
  });
});
