import { describe, expect, it } from 'vitest';
import { buildOrderLines, parseCartLines, type AddonRow, type ProductRow, type VariantRow } from '@/lib/shop/web-checkout-lines';

const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';
const V1 = '33333333-3333-4333-8333-333333333333';
const A1 = '44444444-4444-4444-8444-444444444444';
const A2 = '55555555-5555-4555-8555-555555555555';
const TODAY = { date: '2026-12-16', weekday: 3 } as const;

const product = (over: Partial<ProductRow> = {}): ProductRow => ({
  id: P1, name: 'Jollof', price: 1000, is_active: true, has_variants: false, min_order_qty: 1,
  available_days: null, available_from: null, available_until: null, ...over,
});
const addon = (over: Partial<AddonRow> = {}): AddonRow => ({
  id: A1, product_id: P1, name: 'Plantain', price: 300, price_type: 'fixed',
  min_quantity: 1, max_quantity: null, is_required: false, is_negotiable: false, ...over,
});
const variant = (over: Partial<VariantRow> = {}): VariantRow => ({ id: V1, product_id: P1, label: 'Large', price: 1500, is_active: true, ...over });
const rows = (p: ProductRow[], v: VariantRow[] = [], a: AddonRow[] = []) => ({ products: p, variants: v, addons: a });

describe('parseCartLines', () => {
  it('accepts a normal cart and rejects bad shapes', () => {
    expect(parseCartLines([{ product_id: P1, quantity: 2, unit_price: 1000 }])).toHaveLength(1);
    expect(parseCartLines([])).toBeNull();
    expect(parseCartLines([{ product_id: 'x', quantity: 1, unit_price: 1 }])).toBeNull();
    expect(parseCartLines([{ product_id: P1, quantity: 0, unit_price: 1 }])).toBeNull();
    expect(parseCartLines([{ product_id: P1, quantity: 1.5, unit_price: 1 }])).toBeNull();
    expect(parseCartLines([{ product_id: P1, quantity: 1, unit_price: 1, addons: [{ id: 'bad' }] }])).toBeNull();
    expect(parseCartLines(Array.from({ length: 51 }, () => ({ product_id: P1, quantity: 1, unit_price: 1 })))).toBeNull();
  });
});

describe('buildOrderLines — database is the only source of names and prices', () => {
  it('uses the database variant label and add-on name and price, ignoring the browser', () => {
    const cart = parseCartLines([{ product_id: P1, variant_id: V1, quantity: 2, unit_price: 1500,
      addons: [{ id: A1, quantity: 1 }], variant_label: 'FREE', name: 'hacked' }])!;
    const r = buildOrderLines(cart, rows([product({ has_variants: true })], [variant()], [addon()]), TODAY);
    expect(r).toEqual({ ok: true, subtotal: 3000, addonsTotal: 300, lines: [{
      product_id: P1, quantity: 2, unit_price: 1500, variant_id: V1, variant_label: 'Large',
      addons: [{ id: A1, name: 'Plantain', price: 300, quantity: 1 }],
    }] });
  });

  it('keeps separately selected repeated variants with different add-ons as distinct ordered rows', () => {
    const cart = parseCartLines([{ product_id: P1, variant_id: V1, quantity: 1, unit_price: 1500 },
      { product_id: P1, variant_id: V1, quantity: 2, unit_price: 1500, addons: [{ id: A1 }] }])!;
    expect(buildOrderLines(cart, rows([product({ has_variants: true })], [variant()], [addon()]), TODAY)).toEqual({
      ok: true, subtotal: 4500, addonsTotal: 300, lines: [
        { product_id: P1, quantity: 1, unit_price: 1500, variant_id: V1, variant_label: 'Large', addons: null },
        { product_id: P1, quantity: 2, unit_price: 1500, variant_id: V1, variant_label: 'Large', addons: [{ id: A1, name: 'Plantain', price: 300, quantity: 1 }] },
      ],
    });
  });

  it('reports a changed price instead of charging it', () => {
    const r = buildOrderLines(parseCartLines([{ product_id: P1, quantity: 1, unit_price: 900 }])!, rows([product()]), TODAY);
    expect(r).toMatchObject({ ok: false, code: 'PRICE_CHANGED', staleItems: [{ product_id: P1, oldPrice: 900, newPrice: 1000 }] });
  });

  it('refuses price-on-request items (WhatsApp only)', () => {
    const r = buildOrderLines(parseCartLines([{ product_id: P1, quantity: 1, unit_price: 0 }])!, rows([product({ price: 0 })]), TODAY);
    expect(r).toMatchObject({ ok: false, code: 'WHATSAPP_ONLY' });
  });

  it('refuses a product with a negotiable or quote add-on even when it is not chosen (WS-E4(d))', () => {
    const plain = parseCartLines([{ product_id: P1, quantity: 1, unit_price: 1000 }])!;
    expect(buildOrderLines(plain, rows([product()], [], [addon({ is_negotiable: true })]), TODAY)).toMatchObject({ code: 'WHATSAPP_ONLY' });
    expect(buildOrderLines(plain, rows([product()], [], [addon({ price_type: 'quote' })]), TODAY)).toMatchObject({ code: 'WHATSAPP_ONLY' });
  });

  it('refuses a chosen negotiable or quote add-on (WhatsApp only)', () => {
    const cart = parseCartLines([{ product_id: P1, quantity: 1, unit_price: 1000, addons: [{ id: A1 }] }])!;
    expect(buildOrderLines(cart, rows([product()], [], [addon({ is_negotiable: true })]), TODAY)).toMatchObject({ code: 'WHATSAPP_ONLY' });
    expect(buildOrderLines(cart, rows([product()], [], [addon({ price_type: 'quote' })]), TODAY)).toMatchObject({ code: 'WHATSAPP_ONLY' });
  });

  it('requires every required add-on and a size when the product has sizes', () => {
    const plain = parseCartLines([{ product_id: P1, quantity: 1, unit_price: 1000 }])!;
    expect(buildOrderLines(plain, rows([product()], [], [addon({ is_required: true })]), TODAY)).toMatchObject({ code: 'CHOICE_REQUIRED' });
    expect(buildOrderLines(plain, rows([product({ has_variants: true })], [variant()]), TODAY)).toMatchObject({ code: 'CHOICE_REQUIRED' });
    const withReq = parseCartLines([{ product_id: P1, quantity: 1, unit_price: 1000, addons: [{ id: A1 }] }])!;
    expect(buildOrderLines(withReq, rows([product()], [], [addon({ is_required: true })]), TODAY)).toMatchObject({ ok: true });
  });

  it('refuses add-ons of another product, duplicates, and per-unit quantities outside the limits', () => {
    const other = parseCartLines([{ product_id: P1, quantity: 1, unit_price: 1000, addons: [{ id: A2 }] }])!;
    expect(buildOrderLines(other, rows([product()], [], [addon(), addon({ id: A2, product_id: P2 })]), TODAY)).toMatchObject({ code: 'CHOICE_REQUIRED' });
    const dup = parseCartLines([{ product_id: P1, quantity: 1, unit_price: 1000, addons: [{ id: A1 }, { id: A1 }] }])!;
    expect(buildOrderLines(dup, rows([product()], [], [addon()]), TODAY)).toMatchObject({ code: 'CHOICE_REQUIRED' });
    const many = parseCartLines([{ product_id: P1, quantity: 1, unit_price: 1000, addons: [{ id: A1, quantity: 6 }] }])!;
    expect(buildOrderLines(many, rows([product()], [], [addon({ price_type: 'per_unit', max_quantity: 5 })]), TODAY)).toMatchObject({ code: 'CHOICE_REQUIRED' });
  });

  it('counts a fixed add-on once whatever quantity the browser sends', () => {
    const cart = parseCartLines([{ product_id: P1, quantity: 1, unit_price: 1000, addons: [{ id: A1, quantity: 9 }] }])!;
    expect(buildOrderLines(cart, rows([product()], [], [addon()]), TODAY)).toMatchObject({ ok: true, addonsTotal: 300 });
  });

  it('enforces minimum quantity, active products, other-business ids and selling dates', () => {
    expect(buildOrderLines(parseCartLines([{ product_id: P1, quantity: 1, unit_price: 1000 }])!, rows([product({ min_order_qty: 3 })]), TODAY))
      .toMatchObject({ code: 'BELOW_MIN_QTY', belowMin: [{ product_id: P1, quantity: 1, min: 3 }] });
    expect(buildOrderLines(parseCartLines([{ product_id: P1, quantity: 1, unit_price: 1000 }])!, rows([product({ is_active: false })]), TODAY))
      .toMatchObject({ code: 'ITEM_UNAVAILABLE' });
    expect(buildOrderLines(parseCartLines([{ product_id: P2, quantity: 1, unit_price: 1000 }])!, rows([product()]), TODAY))
      .toMatchObject({ code: 'ITEM_UNAVAILABLE', productIds: [P2] });
    expect(buildOrderLines(parseCartLines([{ product_id: P1, quantity: 1, unit_price: 1000 }])!, rows([product({ available_until: '2026-12-01' })]), TODAY))
      .toMatchObject({ code: 'NOT_AVAILABLE_TODAY' });
  });

  it('refuses a size from another product or an inactive size', () => {
    const cart = parseCartLines([{ product_id: P1, variant_id: V1, quantity: 1, unit_price: 1500 }])!;
    expect(buildOrderLines(cart, rows([product({ has_variants: true })], [variant({ product_id: P2 })]), TODAY)).toMatchObject({ code: 'ITEM_UNAVAILABLE' });
    expect(buildOrderLines(cart, rows([product({ has_variants: true })], [variant({ is_active: false })]), TODAY)).toMatchObject({ code: 'ITEM_UNAVAILABLE' });
  });
});
