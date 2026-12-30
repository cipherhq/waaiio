// @vitest-environment jsdom
/**
 * #1691 (Owner choice 2026-12-30, "Top-bar cart + Added note"): the rendered shop and product
 * pages with the in-memory database. A top-bar cart icon with the count opens the existing cart
 * panel; a successful add shows "Added: <name>" with Checkout and Keep shopping. Only Supabase
 * and the stock-check fetch are stood in for.
 */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, seed, product, P1, P2 } from '../../app/s/[slug]/__tests__/fake-db';

vi.mock('@/lib/supabase/server', async () => ({ createClient: async () => ({ from: (await import('../../app/s/[slug]/__tests__/fake-db')).query }) }));
vi.mock('@/lib/supabase/service', async () => { const { query } = await import('../../app/s/[slug]/__tests__/fake-db'); return { createServiceClient: () => ({ from: query }) }; });
vi.mock('@/lib/supabase/safe-view-query', async () => ({ queryBusinessesPublic: (await import('../../app/s/[slug]/__tests__/fake-db')).queryBusinessesPublic }));

import PublicShopPage from '@/app/s/[slug]/page';
import PublicProductPage from '@/app/s/[slug]/[product]/page';
import { CartTopBarButton, QuickAddButton } from '@/app/s/[slug]/web-cart-ui';
import type { WebShopConfig } from '@/lib/shop/web-shop-types';

const CART_KEY = 'waaiio_cart_biz-1';
const stockOk = { available: true, items: [] as unknown[] };
let stockReply: unknown = stockOk;

function onlineShop(products: Record<string, unknown>[], addons: Record<string, unknown>[] = []) {
  seed({ products });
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
const topBarCart = () => screen.getByRole('button', { name: /^Cart, / });

beforeEach(() => {
  db.selects = []; db.failTable = null;
  localStorage.clear();
  stockReply = stockOk;
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(stockReply), { status: 200 })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('top-bar cart icon', () => {
  it('shop page: shows the count, updates after an add, and opens the existing cart panel with the checkout link', async () => {
    onlineShop([product({ id: P1, name: 'Linen Shirt', price: 2500 })]);
    await renderShop();
    expect(topBarCart().getAttribute('aria-label')).toBe('Cart, 0 items');
    expect(topBarCart().className).toContain('h-11'); // 44px tap target
    expect(topBarCart().className).toContain('dark:');

    fireEvent.click(screen.getByRole('button', { name: 'Add Linen Shirt to cart' }));
    await waitFor(() => expect(topBarCart().getAttribute('aria-label')).toBe('Cart, 1 item'));
    expect(topBarCart().textContent).toBe('1');

    const trigger = topBarCart();
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = screen.getByRole('dialog', { name: 'Your cart' });
    expect(within(dialog).getByRole('link', { name: 'Checkout' }).getAttribute('href')).toBe('/s/scent-house/checkout');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('product page: shows the count from the saved cart', async () => {
    localStorage.setItem(CART_KEY, JSON.stringify([{ product_id: P2, name: 'Candle', price: 100, quantity: 12 }]));
    onlineShop([product({ id: P1, name: 'Linen Shirt', price: 2500 })]);
    await renderProduct(P1);
    expect(topBarCart().getAttribute('aria-label')).toBe('Cart, 12 items');
    expect(topBarCart().textContent).toBe('9+');
  });

  it('a shop that cannot take orders online shows no top-bar cart on either page', async () => {
    onlineShop([product({ id: P1, name: 'Linen Shirt', price: 2500 })]);
    db.tables.countries = [{ code: 'NG', is_active: true, payment_gateway: 'flutterwave', currency_code: 'NGN' }];
    await renderShop();
    expect(screen.queryByRole('button', { name: /^Cart, / })).toBeNull();
    cleanup();
    await renderProduct(P1);
    expect(screen.getByRole('heading', { name: 'Linen Shirt' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Cart, / })).toBeNull();
  });

  it('renders nothing for a config that is not web-eligible', () => {
    const config: WebShopConfig = { businessId: 'biz-1', slug: 'scent-house', currency: 'NGN', countryCode: 'NG', orderUrl: 'https://www.waaiio.com/m/SCENT/order', webEligible: false };
    render(<CartTopBarButton config={config} />);
    expect(screen.queryByRole('button', { name: /^Cart, / })).toBeNull();
  });
});

describe('"Added" note', () => {
  it('quick add: note with Checkout and Keep shopping; the live region still announces; Keep shopping closes it and returns focus', async () => {
    onlineShop([product({ id: P1, name: 'Linen Shirt', price: 2500 })]);
    await renderShop();
    const add = screen.getByRole('button', { name: 'Add Linen Shirt to cart' });
    fireEvent.click(add);
    const note = await screen.findByRole('region', { name: 'Added to cart' });
    expect(note.textContent).toContain('Added: Linen Shirt');
    expect(within(note).getByRole('link', { name: 'Checkout' }).getAttribute('href')).toBe('/s/scent-house/checkout');
    expect(note.className).toContain('dark:bg-gray-900');
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Linen Shirt added to cart'));
    // Keyboard order: the note sits right after its add button in the document.
    expect(add.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(within(note).getByRole('button', { name: 'Keep shopping' }));
    expect(screen.queryByRole('region', { name: 'Added to cart' })).toBeNull();
    expect(document.activeElement).toBe(add);
    expect(cart()).toHaveLength(1);
  });

  it('Escape closes the note', async () => {
    onlineShop([product({ id: P1, name: 'Linen Shirt', price: 2500 })]);
    await renderShop();
    fireEvent.click(screen.getByRole('button', { name: 'Add Linen Shirt to cart' }));
    const note = await screen.findByRole('region', { name: 'Added to cart' });
    fireEvent.keyDown(within(note).getByRole('link', { name: 'Checkout' }), { key: 'Escape' });
    expect(screen.queryByRole('region', { name: 'Added to cart' })).toBeNull();
  });

  it('only one note at a time: the latest add owns it', async () => {
    onlineShop([product({ id: P1, name: 'Linen Shirt', price: 2500 }), product({ id: P2, name: 'Desk Lamp', price: 9000 })]);
    await renderShop();
    fireEvent.click(screen.getByRole('button', { name: 'Add Linen Shirt to cart' }));
    await screen.findByText('Added: Linen Shirt');
    fireEvent.click(screen.getByRole('button', { name: 'Add Desk Lamp to cart' }));
    await screen.findByText('Added: Desk Lamp');
    expect(screen.getAllByRole('region', { name: 'Added to cart' })).toHaveLength(1);
    expect(screen.queryByText('Added: Linen Shirt')).toBeNull();
  });

  it('a refused stock check shows the error and no note', async () => {
    onlineShop([product({ id: P1, name: 'Linen Shirt', price: 2500 })]);
    stockReply = { available: false, items: [{ productId: P1, ok: false, reason: 'insufficient', availableQuantity: 0 }] };
    await renderShop();
    fireEvent.click(screen.getByRole('button', { name: 'Add Linen Shirt to cart' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Linen Shirt: Only 0 available.'));
    expect(screen.queryByRole('region', { name: 'Added to cart' })).toBeNull();
    expect(cart()).toHaveLength(0);
  });

  it('product page picker: a validation error shows no note; a good add shows it', async () => {
    onlineShop([product({ id: P1, name: 'Gift Box', price: 3000 })], [{ id: 'm', product_id: P1, name: 'Extra card', price: 500, price_type: 'per_unit', min_quantity: 1, max_quantity: 3 }]);
    await renderProduct(P1);
    fireEvent.click(screen.getByRole('checkbox', { name: /Extra card/ }));
    fireEvent.change(screen.getByLabelText('How many'), { target: { value: '9' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add to cart' }));
    expect(screen.getByRole('alert').textContent).toBe('Extra card: choose no more than 3.');
    expect(screen.queryByRole('region', { name: 'Added to cart' })).toBeNull();

    fireEvent.change(screen.getByLabelText('How many'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add to cart' }));
    const note = await screen.findByRole('region', { name: 'Added to cart' });
    expect(note.textContent).toContain('Added: Gift Box');
    expect(within(note).getByRole('link', { name: 'Checkout' }).getAttribute('href')).toBe('/s/scent-house/checkout');
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Gift Box added to cart'));
  });

  it('a WhatsApp-only product shows no add button and no note', async () => {
    onlineShop([product({ id: P1, name: 'Custom Portrait', price: 0 })]);
    await renderShop();
    expect(screen.queryByRole('button', { name: /to cart/ })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Added to cart' })).toBeNull();
    cleanup();
    const config: WebShopConfig = { businessId: 'biz-1', slug: 'scent-house', currency: 'NGN', countryCode: 'NG', orderUrl: 'https://www.waaiio.com/m/SCENT/order', webEligible: true };
    render(<QuickAddButton product={{ id: P1, name: 'Custom Portrait', imageUrl: null, cart: { mode: 'whatsapp' } as never }} config={config} />);
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('white label', () => {
  it('a white-label shop keeps no "Powered by" footer with the top-bar cart on', async () => {
    onlineShop([product({ id: P1, name: 'Linen Shirt', price: 2500 })]);
    db.tables.businesses = db.tables.businesses.map(b => (b.id === 'biz-1' ? { ...b, is_whitelabel: true } : b));
    await renderShop();
    expect(topBarCart()).toBeTruthy();
    expect(screen.queryByText(/Powered by/i)).toBeNull();
  });
});
