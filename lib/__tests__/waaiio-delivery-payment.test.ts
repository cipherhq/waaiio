/**
 * Waaiio Delivery PR-3 money helpers (lib/waaiio-delivery/payment.ts): the delivery pin read (fail closed), the goods
 * fee base (WD-M3), the B1-only route check (AT-11c) and the exact gateway-fee split (Q6 = A, AT-11b). The SQL twin of
 * the split is proven against the same cases on real PostgreSQL in waaiio-delivery-609.pg.test.ts.
 */
import { describe, expect, it } from 'vitest';
import {
  deliveryAmountFromMinor, deliveryRouteRefusal, goodsAmount, loadDeliveryPin, splitGatewayFee, type DeliveryPin,
} from '@/lib/waaiio-delivery/payment';

function client(result: { data: unknown; error: unknown }) {
  const calls: Array<[string, ...unknown[]]> = [];
  const chain: any = {
    from: (t: string) => { calls.push(['from', t]); return chain; },
    select: (c: string) => { calls.push(['select', c]); return chain; },
    eq: (k: string, v: unknown) => { calls.push(['eq', k, v]); return chain; },
    maybeSingle: async () => result,
  };
  return { supabase: chain, calls };
}

const PIN: DeliveryPin = { quoteId: 'q1', feeMinor: 250_000, currency: 'NGN', status: 'awaiting_payment', deliveryAmount: 2500 };

describe('loadDeliveryPin', () => {
  it('no order → no pin, no read', async () => {
    const { supabase, calls } = client({ data: null, error: null });
    expect(await loadDeliveryPin(supabase, null)).toEqual({ ok: true, pin: null });
    expect(calls).toEqual([]);
  });
  it('reads the order\'s record by order_id and converts kobo to naira (AT-13b: 250,000 kobo → 2500)', async () => {
    const { supabase, calls } = client({ data: { quote_id: 'q1', fee_minor: 250000, currency: 'NGN', status: 'awaiting_payment' }, error: null });
    expect(await loadDeliveryPin(supabase, 'o1')).toEqual({ ok: true, pin: PIN });
    expect(calls).toEqual([['from', 'waaiio_delivery_orders'], ['select', 'quote_id, fee_minor, currency, status'], ['eq', 'order_id', 'o1']]);
  });
  it('an order without a record → pin null (every other payment unchanged)', async () => {
    const { supabase } = client({ data: null, error: null });
    expect(await loadDeliveryPin(supabase, 'o1')).toEqual({ ok: true, pin: null });
  });
  it('fails closed on a read error or a malformed record', async () => {
    expect(await loadDeliveryPin(client({ data: null, error: { message: 'x' } }).supabase, 'o1')).toEqual({ ok: false });
    for (const bad of [{ fee_minor: 0 }, { fee_minor: -1 }, { fee_minor: 12.5 }, { fee_minor: 'x' }, { quote_id: null }]) {
      const row = { quote_id: 'q1', fee_minor: 100, currency: 'NGN', status: 'awaiting_payment', ...bad };
      expect(await loadDeliveryPin(client({ data: row, error: null }).supabase, 'o1'), JSON.stringify(bad)).toEqual({ ok: false });
    }
  });
});

describe('goodsAmount (WD-M3: Waaiio\'s fee base)', () => {
  it('is the whole amount without a delivery part, and amount − delivery with one, to the kobo', () => {
    expect(goodsAmount(5000, null)).toBe(5000);
    expect(goodsAmount(5000, undefined)).toBe(5000);
    expect(goodsAmount(7500, 2500)).toBe(5000);
    expect(goodsAmount(12_345.67, 1_234.56)).toBe(11_111.11);
    expect(goodsAmount(0.3, 0.1)).toBe(0.2);
  });
  it('Starter 3% on goods only: ₦5,000 goods + ₦2,500 delivery → ₦150 fee, not ₦225', () => {
    expect(Math.round(goodsAmount(7500, 2500) * 0.03 * 100) / 100).toBe(150);
  });
  it('kobo conversion is exact', () => {
    expect(deliveryAmountFromMinor(250_000)).toBe(2500);
    expect(deliveryAmountFromMinor(123_456)).toBe(1234.56);
  });
});

describe('deliveryRouteRefusal (AT-11c: B1 only)', () => {
  it('accepts Waaiio\'s own Paystack in NGN only', () => {
    expect(deliveryRouteRefusal({ pin: PIN, gateway: 'paystack', currency: 'NGN' })).toBeNull();
    expect(deliveryRouteRefusal({ pin: PIN, gateway: 'paystack', currency: 'ngn' })).toBeNull();
  });
  it('refuses every other route', () => {
    for (const p of [{ gateway: 'stripe', currency: 'NGN' }, { gateway: 'square', currency: 'NGN' }, { gateway: 'flutterwave', currency: 'NGN' },
      { gateway: 'paystack', currency: 'GHS' }, { gateway: 'paystack', currency: '' },
      { gateway: 'paystack', currency: 'NGN', split: true }, { gateway: 'paystack', currency: 'NGN', byo: true },
      { gateway: 'paystack', currency: 'NGN', connect: true }]) {
      expect(deliveryRouteRefusal({ pin: PIN, ...p }), JSON.stringify(p)).toBe('route_not_supported');
    }
    expect(deliveryRouteRefusal({ pin: { ...PIN, currency: 'GHS' }, gateway: 'paystack', currency: 'NGN' })).toBe('route_not_supported');
  });
  it('a paid record refuses a new payment (WD-M10)', () => {
    expect(deliveryRouteRefusal({ pin: { ...PIN, status: 'paid' }, gateway: 'paystack', currency: 'NGN' })).toBe('delivery_already_paid');
  });
});

describe('splitGatewayFee (Q6 = A, NR2, AT-11b)', () => {
  it('splits by amounts and always adds back to the fee to the kobo', () => {
    const cases: Array<[number, number, number]> = [[7500, 2500, 122.5], [1.02, 0.01, 0.03], [2_500.01, 2_500, 100],
      [1_000_000, 4_250, 2_000], [7_777.77, 1_234.56, 0], [100, 99.99, 1.51], [350, 50, 0.01]];
    for (const [amount, delivery, fee] of cases) {
      const s = splitGatewayFee(amount, delivery, fee);
      expect(Math.round(s.goods * 100) + Math.round(s.delivery * 100), `${amount}/${delivery}/${fee}`).toBe(Math.round(fee * 100));
      expect(s.goods).toBeGreaterThanOrEqual(0);
      expect(s.delivery).toBeGreaterThanOrEqual(0);
    }
    expect(splitGatewayFee(7500, 2500, 122.5)).toEqual({ goods: 81.67, delivery: 40.83 });
  });
});
