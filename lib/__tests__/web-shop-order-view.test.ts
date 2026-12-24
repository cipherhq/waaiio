/**
 * #1201 step 2: the pure rules behind the web order routes — masking (WS-OP2), the provider check
 * used before any cancel (WS-O2/WS-O5), the 30-minute hold, and the "Order again" refill (WS-OP3).
 */
import { describe, expect, it } from 'vitest';
import {
  classifyProviderCheck, combineChecks, isOrderId, isPaidOrderStatus, isPastHold, maskAddress, phoneLast4, refillLine,
} from '@/app/api/web-shop/order/[id]/order-view';
import type { ShopProduct } from '@/lib/shop/public-shop';

const ID = '7a1c2b3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';

function product(over: Partial<ShopProduct['cart']> = {}, id = 'p1'): ShopProduct {
  return {
    id, slug: null, name: 'Jollof rice', category: null, description: null, price: '₦2,500', rawPrice: 2500,
    hasOptions: false, optionsHeading: 'Options', images: ['https://img/j.jpg'], options: [],
    cart: { mode: 'quick', basePrice: 2500, minOrderQty: 1, variants: [], addons: [], ...over },
  };
}

describe('masking (WS-OP2)', () => {
  it('phone: last 4 digits only', () => {
    expect(phoneLast4('+2348012345678')).toBe('5678');
    expect(phoneLast4('12')).toBe('');
    expect(phoneLast4(null)).toBe('');
  });
  it('address: first line of a multi-line address', () => {
    expect(maskAddress('12 Allen Ave\nIkeja\nLagos')).toBe('12 Allen Ave');
  });
  it('address: a one-line address is cut at the first comma', () => {
    expect(maskAddress('12 Allen Ave, Ikeja, Lagos')).toBe('12 Allen Ave');
    expect(maskAddress('Shop 4 Balogun market')).toBe('Shop 4 Balogun market');
    expect(maskAddress('')).toBe('');
  });
  it('order ids: UUIDs only', () => {
    expect(isOrderId(ID)).toBe(true);
    expect(isOrderId('WA-OR-1234')).toBe(false);
    expect(isOrderId(undefined)).toBe(false);
  });
});

describe('provider check before a cancel (WS-O2/WS-O5)', () => {
  it('a verified charge is paid; a terminal unpaid is unpaid', () => {
    expect(classifyProviderCheck({ providerOutcome: 'verified' })).toBe('paid');
    expect(classifyProviderCheck({ providerOutcome: 'not_paid', providerReason: 'paystack_status: abandoned' })).toBe('unpaid');
  });
  it('a charge still processing is in flight', () => {
    expect(classifyProviderCheck({ providerOutcome: 'retryable_error', providerReason: 'paystack_status_indeterminate: ongoing' })).toBe('in_flight');
    expect(classifyProviderCheck({ providerOutcome: 'retryable_error', providerReason: 'stripe_pi_indeterminate: processing' })).toBe('in_flight');
  });
  it('an open, unpaid Stripe checkout is unpaid (a later payment is a late payment)', () => {
    expect(classifyProviderCheck({
      providerOutcome: 'retryable_error', providerReason: 'stripe_checkout_indeterminate: status=open payment_status=unpaid',
    })).toBe('unpaid');
  });
  it('a provider that cannot be read is an error, never a cancel', () => {
    expect(classifyProviderCheck({ providerOutcome: 'retryable_error', providerReason: 'paystack_network_error' })).toBe('error');
    expect(classifyProviderCheck({ providerOutcome: 'config_error', providerReason: 'paystack_credential_missing' })).toBe('error');
    expect(classifyProviderCheck({ providerOutcome: 'retryable_error', providerReason: 'stripe_checkout_indeterminate: status=complete payment_status=unpaid' })).toBe('error');
  });
  it('several payments: paid wins, then error, then in flight', () => {
    expect(combineChecks(['unpaid', 'paid', 'error'])).toBe('paid');
    expect(combineChecks(['unpaid', 'in_flight', 'error'])).toBe('error');
    expect(combineChecks(['unpaid', 'in_flight'])).toBe('in_flight');
    expect(combineChecks([])).toBe('unpaid');
  });
});

describe('30-minute hold and paid statuses', () => {
  const now = new Date('2026-12-16T12:00:00Z');
  it('only orders 30 minutes or older are past the hold', () => {
    expect(isPastHold('2026-12-16T11:30:00Z', now)).toBe(true);
    expect(isPastHold('2026-12-16T11:31:00Z', now)).toBe(false);
    expect(isPastHold(null, now)).toBe(false);
  });
  it('pending and cancelled orders are not paid', () => {
    expect(isPaidOrderStatus('confirmed')).toBe(true);
    expect(isPaidOrderStatus('pending')).toBe(false);
    expect(isPaidOrderStatus('cancelled')).toBe(false);
  });
});

describe('"Order again" refill (WS-OP3)', () => {
  const line = { product_id: 'p1', variant_id: null, quantity: 2, addons: null, products: { name: 'Jollof rice' } };

  it("today's price, not the old one, and no promo field", () => {
    const item = refillLine(line, product({ basePrice: 3000 }));
    expect(item).toMatchObject({ product_id: 'p1', name: 'Jollof rice', price: 3000, quantity: 2 });
    expect(item).not.toHaveProperty('promo');
  });
  it('a product not in today\'s shop, or WhatsApp-only, is unavailable', () => {
    expect(refillLine(line, undefined)).toBeNull();
    expect(refillLine(line, product({ mode: 'whatsapp' }))).toBeNull();
  });
  it('a size no longer offered is unavailable; an offered size takes today\'s price', () => {
    const sized = product({ mode: 'options', variants: [{ id: 'v-big', label: 'Big', price: 4000 }] });
    expect(refillLine({ ...line, variant_id: 'v-small' }, sized)).toBeNull();
    expect(refillLine({ ...line, variant_id: 'v-big' }, sized)).toMatchObject({ price: 4000, variant_label: 'Big' });
  });
  it('add-ons: names and prices from today; a removed add-on or a missing required one makes it unavailable', () => {
    const addon = { id: 'a1', name: 'Plantain', price: 500, priceType: 'fixed' as const, unitLabel: null, minQuantity: 1, maxQuantity: null, isRequired: false };
    const withAddon = product({ mode: 'options', addons: [addon] });
    expect(refillLine({ ...line, addons: [{ id: 'a1', quantity: 3 }] }, withAddon)?.addons)
      .toEqual([{ id: 'a1', name: 'Plantain', price: 500, quantity: 1 }]);
    expect(refillLine({ ...line, addons: [{ id: 'gone' }] }, withAddon)).toBeNull();
    const required = product({ mode: 'options', addons: [{ ...addon, isRequired: true }] });
    expect(refillLine(line, required)).toBeNull();
  });
  it('quantity is raised to the product minimum', () => {
    expect(refillLine({ ...line, quantity: 1 }, product({ minOrderQty: 3 }))?.quantity).toBe(3);
  });
});
