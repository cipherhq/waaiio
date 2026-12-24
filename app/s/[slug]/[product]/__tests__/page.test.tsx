// @vitest-environment jsdom
/**
 * #1201 web shop step 1: the rendered product page /s/<slug>/<productId>. Same in-memory database
 * as the shop page test; the page, loadPublicProduct and the bot's availability helpers run for real.
 */
import React from 'react';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, seed, product, P1, P2, OTHER_BIZ_PRODUCT } from '../../__tests__/fake-db';

vi.mock('@/lib/supabase/server', async () => ({ createClient: async () => ({ from: (await import('../../__tests__/fake-db')).query }) }));
vi.mock('@/lib/supabase/service', async () => { const { query } = await import('../../__tests__/fake-db'); return { createServiceClient: () => ({ from: query }) }; });
vi.mock('@/lib/supabase/safe-view-query', async () => ({ queryBusinessesPublic: (await import('../../__tests__/fake-db')).queryBusinessesPublic }));

// #1550: permanentRedirect throws in Next to halt rendering; the mock records the target and throws the same way.
const { redirectSpy } = vi.hoisted(() => ({ redirectSpy: vi.fn() }));
vi.mock('next/navigation', () => ({
  permanentRedirect: (url: string) => { redirectSpy(url); throw new Error('NEXT_REDIRECT'); },
}));

import PublicProductPage, { generateMetadata } from '../page';
import { PUBLIC_PRODUCT_COLUMNS, PUBLIC_VARIANT_COLUMNS } from '@/lib/shop/public-shop';

const NOT_FOUND = 'This business does not exist or is unavailable.';
const params = (product: string, slug = 'scent-house') => ({ params: Promise.resolve({ slug, product }) });

async function renderProduct(product: string, slug?: string) {
  render(await PublicProductPage(params(product, slug)));
}

function seedRose(variantOptions: unknown = [{ name: 'Size', values: ['50ml', '100ml', '250ml'] }]) {
  seed({ products: [product({
    id: P1, name: 'Rose Oud', price: 0, has_variants: true, variant_options: variantOptions, category: 'Perfumes',
    description: 'A soft rose.\nLasts all day.', image_url: 'https://cdn.example/a.jpg',
    gallery_urls: ['https://cdn.example/b.jpg', 'https://cdn.example/c.jpg', 'https://cdn.example/d.jpg'],
  })], variants: [
    { id: 'v1', product_id: P1, label: '250ml', price: 100000, stock_quantity: null, is_active: true, sort_order: 3 },
    { id: 'v2', product_id: P1, label: '50ml', price: 25000, stock_quantity: 3, is_active: true, sort_order: 1 },
    { id: 'v3', product_id: P1, label: '100ml', price: 45000, stock_quantity: 0, is_active: true, sort_order: 2 },
    { id: 'v4', product_id: P1, label: '500ml', price: 180000, stock_quantity: null, is_active: false, sort_order: 4 },
  ] });
}

beforeEach(() => {
  db.selects = []; db.failTable = null; redirectSpy.mockClear(); seed();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-15T10:00:00Z')); // Tuesday in Lagos
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('a valid product', () => {
  it('shows back link, photos, category, name, From price, full description, options and the button', async () => {
    seedRose();
    await renderProduct(P1);
    const back = screen.getByRole('link', { name: '← Scent House' });
    expect(back.getAttribute('href')).toBe('/s/scent-house');
    expect(screen.getAllByRole('img')).toHaveLength(4);
    expect(screen.getAllByRole('button', { name: /^Photo \d of 4$/ })).toHaveLength(4);
    expect(screen.getByText('Perfumes')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Rose Oud');
    expect(screen.getByText('From ₦25,000')).toBeTruthy();
    expect(screen.getByText(/A soft rose\.\s+Lasts all day\./)).toBeTruthy();
    expect(screen.getByText('Powered by Waaiio')).toBeTruthy();
  });

  it('options: "Sizes" for a size option type; one row per in-stock active option, label and price', async () => {
    seedRose();
    await renderProduct(P1);
    const list = screen.getByRole('heading', { name: 'Sizes' }).parentElement!.querySelector('ul')!;
    const rows = within(list).getAllByRole('listitem').map(li => Array.from(li.children).map(c => c.textContent));
    expect(rows).toEqual([['50ml', '₦25,000'], ['250ml', '₦100,000']]); // 100ml sold out, 500ml inactive
  });

  it('"Options" when the option type is not a size', async () => {
    seedRose([{ name: 'Colour', values: ['Red', 'Gold'] }]);
    await renderProduct(P1);
    expect(screen.getByRole('heading', { name: 'Options' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Sizes' })).toBeNull();
  });

  it('a simple product shows its single price and no options list', async () => {
    await renderProduct(P1);
    expect(screen.getByText('₦25,000')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: /Sizes|Options/ })).toBeNull();
  });

  it('the button is the waaiio.com/m order link with no query string, never wa.me', async () => {
    await renderProduct(P1);
    const href = screen.getByRole('link', { name: 'Order on WhatsApp' }).getAttribute('href')!;
    expect(href).toBe('https://www.waaiio.com/m/SCENT/order');
    expect(new URL(href).search).toBe('');
    expect(document.body.innerHTML).not.toContain('wa.me');
  });
});

describe('unavailable', () => {
  it("another business's product under this shop's slug → unavailable", async () => {
    await renderProduct(OTHER_BIZ_PRODUCT);
    expect(screen.getByText(NOT_FOUND)).toBeTruthy();
    expect(document.body.textContent).not.toContain('Foreign Musk');
  });

  it.each([
    ['inactive', { is_active: false }],
    ['deleted', { deleted_at: '2026-12-01' }],
    ['not on sale today', { available_days: [1] }],
    ['sold out', { track_inventory: true, stock_quantity: 0 }],
  ])('%s product → unavailable', async (_l, over) => {
    seed({ products: [product({ id: P1, name: 'Hidden One', price: 100 }), product({ id: P2, name: 'Visible', price: 100, ...over })] });
    await renderProduct(P2);
    expect(screen.getByText(NOT_FOUND)).toBeTruthy();
    expect(document.body.textContent).not.toContain('Visible');
  });

  it.each([
    ['the shop turned its web shop page off', { metadata: { web_shop_enabled: false } }],
    ['messaging suspended', { messaging_suspended: true }],
    ['the business is pending (not yet active)', { status: 'pending' }],
  ])('%s → unavailable', async (_l, biz) => {
    seed({ biz });
    await renderProduct(P1);
    expect(screen.getByText(NOT_FOUND)).toBeTruthy();
  });

  it('white-label switch on hides the "Powered by Waaiio" footer on the product page too', async () => {
    seedRose();
    db.tables.businesses = db.tables.businesses.map(b => (b.id === 'biz-1' ? { ...b, is_whitelabel: true } : b));
    await renderProduct(P1);
    expect(screen.getByText('Rose Oud')).toBeTruthy();
    expect(screen.queryByText('Powered by Waaiio')).toBeNull();
  });

  it('a shop with no active products still has its page, but every product id is unavailable', async () => {
    seed({ products: [product({ id: P1, name: 'Gone', price: 1, is_active: false })] });
    await renderProduct(P1);
    expect(screen.getByText(NOT_FOUND)).toBeTruthy();
    cleanup();
    await renderProduct('12345678-1234-4234-8234-123456789012');
    expect(screen.getByText(NOT_FOUND)).toBeTruthy();
  });

  it('not an id, or an unknown one → unavailable, no 500', async () => {
    await renderProduct('../../etc');
    expect(screen.getByText(NOT_FOUND)).toBeTruthy();
    cleanup();
    await renderProduct('12345678-1234-4234-8234-123456789012');
    expect(screen.getByText(NOT_FOUND)).toBeTruthy();
  });
});

describe('slug URLs (#1550)', () => {
  it('resolves a product by its per-shop slug, with canonical, OG and JSON-LD on the slug URL', async () => {
    seed({ products: [product({ id: P1, slug: 'rose-oud', name: 'Rose Oud', price: 25000, description: 'A soft rose.', image_url: 'https://cdn.example/a.jpg' })] });
    await renderProduct('rose-oud');
    expect(redirectSpy).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Rose Oud');
    const jsonLd = JSON.parse(document.querySelector('script[type="application/ld+json"]')!.innerHTML);
    expect(jsonLd.url).toBe('https://www.waaiio.com/s/scent-house/rose-oud');

    const meta = await generateMetadata(params('rose-oud'));
    expect(meta.alternates?.canonical).toBe('https://www.waaiio.com/s/scent-house/rose-oud');
    expect((meta.openGraph as { url?: string }).url).toBe('https://www.waaiio.com/s/scent-house/rose-oud');
  });

  it('an old UUID link permanently redirects to the slug URL', async () => {
    seed({ products: [product({ id: P1, slug: 'rose-oud', name: 'Rose Oud', price: 25000 })] });
    await expect(renderProduct(P1)).rejects.toThrow('NEXT_REDIRECT');
    expect(redirectSpy).toHaveBeenCalledWith('/s/scent-house/rose-oud');
  });

  it('a product with no slug yet still renders at its id, with no redirect', async () => {
    seed({ products: [product({ id: P1, slug: null, name: 'Legacy', price: 25000 })] });
    await renderProduct(P1);
    expect(redirectSpy).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Legacy');
    expect((await generateMetadata(params(P1))).alternates?.canonical).toBe(`https://www.waaiio.com/s/scent-house/${P1}`);
  });

  it("a slug that belongs to another shop's product is unavailable under this slug", async () => {
    seed({ products: [product({ id: P1, slug: 'rose-oud', name: 'Rose Oud', price: 100 })] });
    await renderProduct('foreign-musk'); // not a product of scent-house
    expect(redirectSpy).not.toHaveBeenCalled();
    expect(screen.getByText(NOT_FOUND)).toBeTruthy();
  });
});

describe('private data and metadata', () => {
  it('reads only public columns; no stock counts, costs, metadata or business id on the page', async () => {
    seedRose();
    await renderProduct(P1);
    expect(db.selects.filter(s => s.table === 'products').map(s => s.columns)).toEqual([PUBLIC_PRODUCT_COLUMNS]);
    expect(db.selects.filter(s => s.table === 'product_variants').map(s => s.columns)).toEqual([PUBLIC_VARIANT_COLUMNS]);
    const html = document.body.innerHTML;
    for (const leak of ['999', 'secret', 'biz-1', 'v1', 'left']) expect(html).not.toContain(leak);
  });

  it('title "<Product> — <Business> | Waaiio", OpenGraph = product photo, canonical product URL', async () => {
    seedRose();
    const meta = await generateMetadata(params(P1));
    expect(meta.title).toBe('Rose Oud — Scent House | Waaiio');
    expect((meta.openGraph?.images as Array<{ url: string }>)[0].url).toBe('https://cdn.example/a.jpg');
    expect(meta.alternates?.canonical).toBe(`https://www.waaiio.com/s/scent-house/${P1}`);
  });

  it('meta description: the product description, else "<Product> from <Business>. Order on WhatsApp."', async () => {
    seedRose();
    expect((await generateMetadata(params(P1))).description).toBe('A soft rose.\nLasts all day.');
    seed({ products: [product({ id: P2, name: 'Plain Musk', price: 5000 })] });
    expect((await generateMetadata(params(P2))).description).toBe('Plain Musk from Scent House. Order on WhatsApp.');
  });

  it('unavailable product → the not-found title', async () => {
    const meta = await generateMetadata(params(OTHER_BIZ_PRODUCT));
    expect(meta.title).toBe('Business Not Found | Waaiio');
  });

  it('Product JSON-LD', async () => {
    seedRose();
    await renderProduct(P1);
    const data = JSON.parse(document.querySelector('script[type="application/ld+json"]')!.innerHTML);
    expect(data).toMatchObject({ '@type': 'Product', name: 'Rose Oud', category: 'Perfumes', brand: { name: 'Scent House' } });
    expect(data.image).toHaveLength(4);
  });
});
