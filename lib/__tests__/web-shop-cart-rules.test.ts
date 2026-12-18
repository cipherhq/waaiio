/**
 * #1201 web shop step 2 (PR #1407 review fixes): cart line identity, minimum order quantity,
 * product cart facts (variants/add-ons/negotiable/price 0), the product-page choice rules and the
 * stock rules used by /api/web-shop/cart/stock. Pure functions, run for real.
 */
import { describe, expect, it } from 'vitest';
import { cartLineKey, calculateWebCartTotal, type WebCartItem } from '@/lib/shop/web-shop-types';
import { mergeCartItem, setCartLineQuantity } from '@/lib/shop/use-web-cart';
import { cartFacts, type AddonRow } from '@/lib/shop/public-shop';
import { initialAddonChoice, validateCartChoice, choiceLinePrice } from '@/lib/shop/cart-choice';
import { checkCartLines, type StockProductRow } from '@/lib/shop/cart-stock-rules';

const item = (over: Partial<WebCartItem> = {}): WebCartItem => ({ product_id: 'p1', name: 'Jollof', quantity: 1, price: 2500, ...over });

describe('cart lines', () => {
  it('same product + variant + same add-ons (any order) is one line; different add-ons are two lines', () => {
    const a = item({ variant_id: 'v1', addons: [{ id: 'a1', name: 'Egg', price: 300, quantity: 1 }, { id: 'a2', name: 'Plantain', price: 500, quantity: 2 }] });
    const b = item({ variant_id: 'v1', addons: [{ id: 'a2', name: 'x', price: 0, quantity: 2 }, { id: 'a1', name: 'y', price: 0, quantity: 1 }] });
    const c = item({ variant_id: 'v1', addons: [{ id: 'a1', name: 'Egg', price: 300, quantity: 1 }] });
    expect(cartLineKey(a)).toBe(cartLineKey(b));
    expect(cartLineKey(a)).not.toBe(cartLineKey(c));
    let cart = mergeCartItem([], a);
    cart = mergeCartItem(cart, b);
    cart = mergeCartItem(cart, c);
    expect(cart).toHaveLength(2);
    expect(cart[0].quantity).toBe(2);
  });

  it('a different variant or add-on quantity is a separate line', () => {
    expect(cartLineKey(item({ variant_id: 'v1' }))).not.toBe(cartLineKey(item({ variant_id: 'v2' })));
    const one = item({ addons: [{ id: 'a1', name: 'E', price: 1, quantity: 1 }] });
    const two = item({ addons: [{ id: 'a1', name: 'E', price: 1, quantity: 2 }] });
    expect(cartLineKey(one)).not.toBe(cartLineKey(two));
  });

  it('a new line starts at the product minimum', () => {
    const cart = mergeCartItem([], item({ quantity: 1, min_order_qty: 3 }));
    expect(cart[0].quantity).toBe(3);
  });

  it('going below the minimum removes the line instead of leaving it under the minimum', () => {
    const cart = mergeCartItem([], item({ quantity: 3, min_order_qty: 3 }));
    const key = cartLineKey(cart[0]);
    expect(setCartLineQuantity(cart, key, 4)[0].quantity).toBe(4);
    expect(setCartLineQuantity(cart, key, 2)).toEqual([]);
    expect(setCartLineQuantity(cart, key, 0)).toEqual([]);
  });

  it('the total counts add-ons by their quantity', () => {
    expect(calculateWebCartTotal([item({ quantity: 2, addons: [{ id: 'a', name: 'E', price: 300, quantity: 3 }] })])).toBe(2 * 2500 + 900);
  });
});

const addon = (over: Partial<AddonRow> = {}): AddonRow => ({
  id: 'a1', product_id: 'p1', name: 'Egg', price: 300, price_type: 'fixed', unit_label: null,
  min_quantity: 1, max_quantity: null, is_required: false, is_negotiable: false, ...over,
});
const variant = (over: Record<string, unknown> = {}) => ({ id: 'v1', product_id: 'p1', label: 'Large', price: 4000, stock_quantity: null, is_active: true, ...over }) as {
  id: string; product_id: string; label: string; price: number; stock_quantity: number | null; is_active: boolean;
};

describe('product cart facts', () => {
  it('no variants, no add-ons, price above 0 → quick add', () => {
    expect(cartFacts({ id: 'p1', price: 2500, has_variants: false }, [], []).mode).toBe('quick');
  });

  it('price on request (0) → WhatsApp only', () => {
    expect(cartFacts({ id: 'p1', price: 0, has_variants: false }, [], []).mode).toBe('whatsapp');
  });

  it('variants → choose options, listing only active in-stock priced variants', () => {
    const f = cartFacts({ id: 'p1', price: 0, has_variants: true }, [
      variant(), variant({ id: 'v2', stock_quantity: 0 }), variant({ id: 'v3', is_active: false }), variant({ id: 'v4', price: 0 }), variant({ id: 'v5', product_id: 'p2' }),
    ], []);
    expect(f.mode).toBe('options');
    expect(f.variants.map(v => v.id)).toEqual(['v1']);
  });

  it('variants all sold out → WhatsApp only', () => {
    expect(cartFacts({ id: 'p1', price: 0, has_variants: true }, [variant({ stock_quantity: 0 })], []).mode).toBe('whatsapp');
  });

  it('any add-on (required or optional) → choose options', () => {
    expect(cartFacts({ id: 'p1', price: 100, has_variants: false }, [], [addon()]).mode).toBe('options');
    expect(cartFacts({ id: 'p1', price: 100, has_variants: false }, [], [addon({ is_required: true })]).mode).toBe('options');
  });

  it('a negotiable or quote-priced add-on → WhatsApp only (WS-E4)', () => {
    expect(cartFacts({ id: 'p1', price: 100, has_variants: false }, [], [addon(), addon({ id: 'a2', is_negotiable: true })]).mode).toBe('whatsapp');
    expect(cartFacts({ id: 'p1', price: 100, has_variants: false }, [], [addon({ price_type: 'quote' })]).mode).toBe('whatsapp');
  });

  it("another product's add-ons do not count; a failed add-on read blocks online ordering", () => {
    expect(cartFacts({ id: 'p1', price: 100, has_variants: false }, [], [addon({ product_id: 'p2', is_negotiable: true })]).mode).toBe('quick');
    expect(cartFacts({ id: 'p1', price: 100, has_variants: false }, [], [], true).mode).toBe('whatsapp');
  });

  it('minimum order quantity defaults to 1 and is kept when set', () => {
    expect(cartFacts({ id: 'p1', price: 1, has_variants: false }, [], []).minOrderQty).toBe(1);
    expect(cartFacts({ id: 'p1', price: 1, has_variants: false, min_order_qty: 6 }, [], []).minOrderQty).toBe(6);
  });

  it('offers at most 9 add-ons, like the bot', () => {
    const many = Array.from({ length: 12 }, (_, i) => addon({ id: `a${i}` }));
    expect(cartFacts({ id: 'p1', price: 1, has_variants: false }, [], many).addons).toHaveLength(9);
  });
});

describe('product page choice (bot rules)', () => {
  const facts = cartFacts({ id: 'p1', price: 0, has_variants: true, min_order_qty: 2 }, [variant(), variant({ id: 'v2', label: 'Small', price: 2500 })], [
    addon({ id: 'box', name: 'Box', price: 200, is_required: true }),
    addon({ id: 'meat', name: 'Meat', price: 500, price_type: 'per_unit', min_quantity: 2, max_quantity: 4 }),
  ]);

  it('required add-ons start selected; per-unit add-ons start at their minimum', () => {
    expect(initialAddonChoice(facts.addons)).toEqual([
      { id: 'box', selected: true, quantity: 1 },
      { id: 'meat', selected: false, quantity: 2 },
    ]);
  });

  it('needs a variant', () => {
    expect(validateCartChoice(facts, '', initialAddonChoice(facts.addons), 2)).toBe('Please choose an option.');
    expect(validateCartChoice(facts, 'nope', initialAddonChoice(facts.addons), 2)).toBe('Please choose an option.');
  });

  it('a required add-on cannot be left out', () => {
    expect(validateCartChoice(facts, 'v1', [{ id: 'box', selected: false, quantity: 1 }], 2)).toBe('Box is required.');
  });

  it('per-unit add-on quantity must be within min and max', () => {
    const base = initialAddonChoice(facts.addons);
    const withMeat = (q: number) => base.map(a => (a.id === 'meat' ? { ...a, selected: true, quantity: q } : a));
    expect(validateCartChoice(facts, 'v1', withMeat(1), 2)).toBe('Meat: choose at least 2.');
    expect(validateCartChoice(facts, 'v1', withMeat(5), 2)).toBe('Meat: choose no more than 4.');
    expect(validateCartChoice(facts, 'v1', withMeat(3), 2)).toBeNull();
  });

  it('quantity below the product minimum is refused', () => {
    expect(validateCartChoice(facts, 'v1', initialAddonChoice(facts.addons), 1)).toBe('The minimum order is 2.');
  });

  it('running price includes the variant and chosen add-ons', () => {
    const choice = initialAddonChoice(facts.addons).map(a => (a.id === 'meat' ? { ...a, selected: true, quantity: 3 } : a));
    expect(choiceLinePrice(facts, 'v2', choice, 2)).toBe(2500 * 2 + 200 + 500 * 3);
    expect(choiceLinePrice(facts, '', choice, 2)).toBeNull();
  });
});

describe('stock rules', () => {
  const prod = (over: Partial<StockProductRow> = {}): StockProductRow => ({
    id: 'p1', has_variants: false, track_inventory: true, stock_quantity: 5, is_active: true, deleted_at: null,
    available_days: null, available_from: null, available_until: null, ...over,
  });
  const always = () => true;

  it('enough stock → ok; lines of the same product add up', () => {
    expect(checkCartLines([{ productId: 'p1', quantity: 5 }], [prod()], [], always)[0].ok).toBe(true);
    const r = checkCartLines([{ productId: 'p1', quantity: 3 }, { productId: 'p1', quantity: 3 }], [prod()], [], always);
    expect(r[0]).toMatchObject({ ok: false, reason: 'insufficient', availableQuantity: 5 });
  });

  it('a product not in the list (other business) → not_found; inactive → unavailable; not today → not_today', () => {
    expect(checkCartLines([{ productId: 'px', quantity: 1 }], [prod()], [], always)[0].reason).toBe('not_found');
    expect(checkCartLines([{ productId: 'p1', quantity: 1 }], [prod({ is_active: false })], [], always)[0].reason).toBe('unavailable');
    expect(checkCartLines([{ productId: 'p1', quantity: 1 }], [prod()], [], () => false)[0].reason).toBe('not_today');
  });

  it('tracked stock with no count is not on sale (bot rule); untracked is always ok', () => {
    expect(checkCartLines([{ productId: 'p1', quantity: 1 }], [prod({ stock_quantity: null })], [], always)[0].reason).toBe('out_of_stock');
    expect(checkCartLines([{ productId: 'p1', quantity: 99 }], [prod({ track_inventory: false, stock_quantity: 0 })], [], always)[0].ok).toBe(true);
  });

  it('variants: stock is the variant stock; variant must belong to the product and be active', () => {
    const p = prod({ has_variants: true, stock_quantity: 0 });
    const vs = [
      { id: 'v1', product_id: 'p1', stock_quantity: 2, is_active: true },
      { id: 'v2', product_id: 'p1', stock_quantity: null, is_active: false },
      { id: 'v9', product_id: 'p9', stock_quantity: null, is_active: true },
    ];
    expect(checkCartLines([{ productId: 'p1', variantId: 'v1', quantity: 2 }], [p], vs, always)[0].ok).toBe(true);
    expect(checkCartLines([{ productId: 'p1', variantId: 'v1', quantity: 3 }], [p], vs, always)[0].reason).toBe('insufficient');
    expect(checkCartLines([{ productId: 'p1', variantId: 'v2', quantity: 1 }], [p], vs, always)[0].reason).toBe('unavailable');
    expect(checkCartLines([{ productId: 'p1', variantId: 'v9', quantity: 1 }], [p], vs, always)[0].reason).toBe('not_found');
    expect(checkCartLines([{ productId: 'p1', quantity: 1 }], [p], vs, always)[0].reason).toBe('variant_required');
  });
});
