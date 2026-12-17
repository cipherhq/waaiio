// @vitest-environment jsdom
/**
 * #1201 step 2 (PR #1407 review fixes WS-C2..C6, F19): the rendered shop and product pages with the
 * in-memory database, plus the cart drawer's keyboard behaviour. Pages, loaders and cart
 * components run for real; only Supabase and the stock-check fetch are stood in for.
 */
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, seed, product, P1, P2, P3, P4 } from '../../app/s/[slug]/__tests__/fake-db';

vi.mock('@/lib/supabase/server', async () => ({ createClient: async () => ({ from: (await import('../../app/s/[slug]/__tests__/fake-db')).query }) }));
vi.mock('@/lib/supabase/service', async () => { const { query } = await import('../../app/s/[slug]/__tests__/fake-db'); return { createServiceClient: () => ({ from: query }) }; });
vi.mock('@/lib/supabase/safe-view-query', async () => ({ queryBusinessesPublic: (await import('../../app/s/[slug]/__tests__/fake-db')).queryBusinessesPublic }));

import PublicShopPage from '@/app/s/[slug]/page';
import PublicProductPage from '@/app/s/[slug]/[product]/page';
import { CartFloatingButton } from '@/app/s/[slug]/web-cart-ui';
import type { WebShopConfig } from '@/lib/shop/web-shop-types';

const CART_KEY = 'waaiio_cart_biz-1';
const stockOk = { available: true, items: [] as unknown[] };
let stockReply: unknown = stockOk;

function onlineShop(products: Record<string, unknown>[], addons: Record<string, unknown>[] = [], variants: Record<string, unknown>[] = []) {
  seed({ products, variants });
  db.tables.countries = [{ code: 'NG', is_active: true, payment_gateway: 'paystack', currency_code: 'NGN' }];
  db.tables.product_addons = addons.map(a => ({ is_active: true, sort_order: 0, price_type: 'fixed', unit_label: null, min_quantity: 1, max_quantity: null, is_required: false, is_negotiable: false, business_id: 'biz-1', ...a }));
}

async function renderShop() {
  render(await PublicShopPage({ params: Promise.resolve({ slug: 'scent-house' }) }));
}
async function renderProduct(id: string) {
  render(await PublicProductPage({ params: Promise.resolve({ slug: 'scent-house', product: id }) }));
}
const cart = () => JSON.parse(localStorage.getItem(CART_KEY) || '[]');

beforeEach(() => {
  db.selects = []; db.failTable = null;
  localStorage.clear();
  stockReply = stockOk;
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(stockReply), { status: 200 })));
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-15T10:00:00Z'));
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('shop list page buttons', () => {
  it('quick add for plain products, "Choose options" for variants or add-ons, nothing for price on request or negotiable', async () => {
    onlineShop([
      product({ id: P1, name: 'Plain Rice', price: 2500 }),
      product({ id: P2, name: 'Shirt', price: 0, has_variants: true }),
      product({ id: P3, name: 'Cake', price: 0 }),
      product({ id: P4, name: 'Catering', price: 9000 }),
    ], [{ id: 'ad1', product_id: P4, name: 'Chef', price: 0, is_negotiable: true }],
    [{ id: 'v1', product_id: P2, label: 'M', price: 5000, stock_quantity: null, is_active: true, sort_order: 1 }]);
    await renderShop();
    expect(screen.getByRole('button', { name: 'Add Plain Rice to cart' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Choose options for Shirt' }).getAttribute('href')).toBe(`/s/scent-house/${P2}`);
    expect(screen.queryByRole('button', { name: /Cake/ })).toBeNull();
    expect(screen.queryByRole('link', { name: /Choose options for Cake/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Catering/ })).toBeNull();
    expect(screen.queryByRole('link', { name: /Choose options for Catering/ })).toBeNull();
    // add-on facts: one batched read
    expect(db.selects.filter(s => s.table === 'product_addons')).toHaveLength(1);
  });

  it('a shop that cannot take orders online (no Paystack/Stripe) shows no cart buttons', async () => {
    onlineShop([product({ id: P1, name: 'Plain Rice', price: 2500 })]);
    db.tables.countries = [{ code: 'NG', is_active: true, payment_gateway: 'flutterwave', currency_code: 'NGN' }];
    await renderShop();
    expect(screen.getByText('Plain Rice')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /to cart/ })).toBeNull();
  });

  it('quick add puts the product minimum in the cart and announces it', async () => {
    onlineShop([product({ id: P1, name: 'Puff Puff', price: 100, min_order_qty: 5 })]);
    await renderShop();
    const btn = screen.getByRole('button', { name: 'Add Puff Puff to cart' });
    expect(btn.textContent).toContain('Add 5');
    vi.useRealTimers();
    fireEvent.click(btn);
    await waitFor(() => expect(cart()).toHaveLength(1));
    expect(cart()[0]).toMatchObject({ product_id: P1, quantity: 5, min_order_qty: 5, price: 100 });
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Puff Puff added to cart'));
  });

  it('a refused stock check shows a clear message and adds nothing', async () => {
    onlineShop([product({ id: P1, name: 'Puff Puff', price: 100 })]);
    stockReply = { available: false, items: [{ productId: P1, ok: false, reason: 'insufficient', availableQuantity: 0 }] };
    await renderShop();
    vi.useRealTimers();
    fireEvent.click(screen.getByRole('button', { name: 'Add Puff Puff to cart' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Puff Puff: Only 0 available.'));
    expect(cart()).toHaveLength(0);
  });
});

describe('product page picker', () => {
  it('variants and add-ons: required add-on is forced, a variant is needed, the line keeps both', async () => {
    onlineShop(
      [product({ id: P1, name: 'Jollof Pack', price: 0, has_variants: true })],
      [
        { id: 'box', product_id: P1, name: 'Takeaway box', price: 200, is_required: true, sort_order: 1 },
        { id: 'meat', product_id: P1, name: 'Extra meat', price: 500, price_type: 'per_unit', min_quantity: 1, max_quantity: 3, sort_order: 2 },
      ],
      [
        { id: 'v1', product_id: P1, label: 'Small', price: 2000, stock_quantity: null, is_active: true, sort_order: 1 },
        { id: 'v2', product_id: P1, label: 'Big', price: 3500, stock_quantity: null, is_active: true, sort_order: 2 },
      ],
    );
    await renderProduct(P1);
    expect(screen.getByRole('group', { name: 'Choose an option' })).toBeTruthy();
    const box = screen.getByRole('checkbox', { name: /Takeaway box \(Required\)/ }) as HTMLInputElement;
    expect(box.checked).toBe(true);
    expect(box.disabled).toBe(true);
    expect(screen.getByRole('link', { name: 'Order on WhatsApp' })).toBeTruthy();

    vi.useRealTimers();
    fireEvent.click(screen.getByRole('button', { name: 'Add to cart' }));
    expect(screen.getByRole('alert').textContent).toBe('Please choose an option.');

    fireEvent.click(screen.getByRole('radio', { name: /Big/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Extra meat/ }));
    fireEvent.change(screen.getByLabelText('How many'), { target: { value: '4' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add to cart' }));
    expect(screen.getByRole('alert').textContent).toBe('Extra meat: choose no more than 3.');

    fireEvent.change(screen.getByLabelText('How many'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add to cart' }));
    await waitFor(() => expect(cart()).toHaveLength(1));
    expect(cart()[0]).toMatchObject({
      product_id: P1, variant_id: 'v2', variant_label: 'Big', price: 3500, quantity: 1,
      addons: [{ id: 'box', quantity: 1 }, { id: 'meat', quantity: 2 }],
    });
  });

  it('quantity starts at the minimum and − cannot go below it', async () => {
    onlineShop([product({ id: P1, name: 'Chin Chin', price: 300, min_order_qty: 3 })], [{ id: 'a', product_id: P1, name: 'Gift wrap', price: 50 }]);
    await renderProduct(P1);
    const minus = screen.getByRole('button', { name: 'One fewer Chin Chin' }) as HTMLButtonElement;
    expect(minus.disabled).toBe(true);
    expect(screen.getByRole('group', { name: 'Quantity of Chin Chin' }).textContent).toContain('3');
    fireEvent.click(screen.getByRole('button', { name: 'One more Chin Chin' }));
    expect(minus.disabled).toBe(false);
  });

  it('negotiable add-on or price 0 → no picker, WhatsApp button only', async () => {
    onlineShop([product({ id: P1, name: 'Event Catering', price: 50000 })], [{ id: 'n', product_id: P1, name: 'Chef', price: 0, is_negotiable: true }]);
    await renderProduct(P1);
    expect(screen.queryByRole('button', { name: 'Add to cart' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Order on WhatsApp' })).toBeTruthy();
  });

  it('custom-order shop → no picker', async () => {
    onlineShop([product({ id: P1, name: 'Tailored Agbada', price: 50000 })]);
    db.tables.businesses = db.tables.businesses.map(b => (b.id === 'biz-1' ? { ...b, metadata: { custom_order_mode: true } } : b));
    await renderProduct(P1);
    expect(screen.queryByRole('button', { name: 'Add to cart' })).toBeNull();
  });
});

describe('cart drawer', () => {
  const config: WebShopConfig = { businessId: 'biz-1', slug: 'scent-house', currency: 'NGN', countryCode: 'NG', orderUrl: 'https://www.waaiio.com/m/SCENT/order', webEligible: true };

  it('focus goes in, Tab stays inside, Escape closes and focus returns; − at the minimum removes; money uses the shared format', async () => {
    localStorage.setItem(CART_KEY, JSON.stringify([
      { product_id: P1, name: 'Puff Puff', price: 100, quantity: 5, min_order_qty: 5, addons: [{ id: 'a', name: 'Sauce', price: 50, quantity: 2 }] },
    ]));
    render(<CartFloatingButton config={config} />);
    const trigger = screen.getByRole('button', { name: 'Open cart, 5 items' });
    trigger.focus();
    fireEvent.click(trigger);

    const dialog = screen.getByRole('dialog', { name: 'Your cart' });
    const close = screen.getByRole('button', { name: 'Close cart' });
    expect(document.activeElement).toBe(close);
    expect(dialog.textContent).toContain('₦600'); // 5 × 100 + 2 × 50
    expect(dialog.textContent).toContain('Minimum 5');

    // Shift+Tab from the first control wraps to the last one inside the dialog
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(close);

    const minus = screen.getByRole('button', { name: 'One fewer Puff Puff (removes it, minimum 5)' });
    expect(minus.className).toContain('h-11');
    expect(screen.getByRole('button', { name: 'One more Puff Puff' }).className).toContain('w-11');

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('− at the minimum removes the line', async () => {
    localStorage.setItem(CART_KEY, JSON.stringify([{ product_id: P1, name: 'Puff Puff', price: 100, quantity: 5, min_order_qty: 5 }]));
    render(<CartFloatingButton config={config} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open cart, 5 items' }));
    act(() => { fireEvent.click(screen.getByRole('button', { name: 'One fewer Puff Puff (removes it, minimum 5)' })); });
    expect(cart()).toEqual([]);
  });
});
