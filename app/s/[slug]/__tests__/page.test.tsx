// @vitest-environment jsdom
/**
 * #1201 web shop step 1: the rendered /s/<slug> page. A small in-memory database stands in for
 * Supabase; the page, loadPublicShop and the bot's availability helpers run for real.
 */
import React from 'react';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, seed, product, P1, P2, P3, P4, P5 } from './fake-db';

vi.mock('@/lib/supabase/server', async () => ({ createClient: async () => ({ from: (await import('./fake-db')).query }) }));
vi.mock('@/lib/supabase/service', async () => { const { query } = await import('./fake-db'); return { createServiceClient: () => ({ from: query }) }; });
vi.mock('@/lib/supabase/safe-view-query', async () => ({ queryBusinessesPublic: (await import('./fake-db')).queryBusinessesPublic }));

import PublicShopPage, { generateMetadata } from '../page';
import { PUBLIC_PRODUCT_COLUMNS, PUBLIC_VARIANT_COLUMNS } from '@/lib/shop/public-shop';

async function renderShop(slug = 'scent-house') {
  render(await PublicShopPage({ params: Promise.resolve({ slug }) }));
}

beforeEach(() => {
  db.selects = []; db.failTable = null; seed();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-15T10:00:00Z')); // Tuesday in Lagos
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

const NOT_FOUND = 'This business does not exist or is unavailable.';

describe('who gets a shop page', () => {
  it('an active business with a bot code, ordering on and active products gets its page', async () => {
    await renderShop();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Scent House');
    expect(screen.getByText('Oud Royale')).toBeTruthy();
    expect(screen.getByText('12 Allen Ave, Ikeja')).toBeTruthy();
    expect(screen.getByText('Perfumes in Lagos')).toBeTruthy();
    expect(screen.getByText('Powered by Waaiio')).toBeTruthy();
  });

  it('shows no opening hours (Owner 2026-12-15)', async () => {
    await renderShop();
    expect(document.body.textContent).not.toMatch(/Opening hours|09:00|Mon\b/);
  });

  it.each([
    ['the business white-label switch is on (plan says branded)', true, false],
    ['the business white-label switch is off', false, true],
    ['no business switch: the plan decides (growth is branded)', null, true],
  ])('"Powered by Waaiio" footer follows the bot rule: %s', async (_l, isWhitelabel, shown) => {
    seed({ biz: { is_whitelabel: isWhitelabel } });
    await renderShop();
    expect(screen.getByText('Oud Royale')).toBeTruthy();
    expect(screen.queryByText('Powered by Waaiio') !== null).toBe(shown);
  });

  it('a business hidden from the directory still has its page (hidden = directory page only)', async () => {
    seed({ biz: { discovery_enabled: false }, hidden: ['biz-1'] });
    await renderShop();
    expect(screen.getByText('Oud Royale')).toBeTruthy();
  });

  it.each([
    ['suspended', { status: 'suspended' }],
    ['pending (not yet active)', { status: 'pending' }],
    ['messaging suspended', { messaging_suspended: true }],
    ['no bot code', { bot_code: null }],
    // NB (#1557): "web shop switched off" no longer maps here — it now renders the WhatsApp-only
    // landing (Owner 2026-12-24), asserted in ./off-state.test.tsx, not the not-available page.
  ])('%s → the neutral not-available page', async (_l, biz) => {
    seed({ biz });
    await renderShop();
    expect(screen.getByText(NOT_FOUND)).toBeTruthy();
    expect(document.body.textContent).not.toContain('Oud Royale');
  });

  it('the web shop switch is on by default (no metadata key)', async () => {
    seed({ biz: { metadata: { other: 1 } } });
    await renderShop();
    expect(screen.getByText('Oud Royale')).toBeTruthy();
  });

  it('ordering switched off → not available', async () => {
    seed({ caps: [{ business_id: 'biz-1', capability: 'ordering', is_enabled: false, sort_order: 0 }] });
    await renderShop();
    expect(screen.getByText(NOT_FOUND)).toBeTruthy();
  });

  it('no active products (inactive or deleted only) → the shop page with header, button and "Nothing available" line', async () => {
    seed({ products: [product({ id: P1, name: 'Gone', price: 1, is_active: false }), product({ id: P2, name: 'Deleted', price: 1, deleted_at: '2026-12-01' })] });
    await renderShop();
    expect(screen.queryByText(NOT_FOUND)).toBeNull();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Scent House');
    expect(screen.getByRole('link', { name: /Order on WhatsApp/ }).getAttribute('href')).toBe('https://www.waaiio.com/m/SCENT/order');
    expect(screen.getByText('Nothing available right now. Check back later!')).toBeTruthy();
    expect(document.body.textContent).not.toContain('Gone');
    expect(document.body.textContent).not.toContain('Deleted');
  });

  it('unknown slug → not available, no 500', async () => {
    await renderShop('no-such-shop');
    expect(screen.getByText(NOT_FOUND)).toBeTruthy();
  });

  it('a database error → the same neutral page, never partial data', async () => {
    db.failTable = 'products';
    await renderShop();
    expect(screen.getByText(NOT_FOUND)).toBeTruthy();
    expect(document.body.textContent).not.toContain('Scent House');
  });
});

describe('products follow the bot rules', () => {
  it('hides items not on sale today (business timezone) and sold-out items', async () => {
    seed({ products: [
      product({ id: P1, name: 'Every Day', price: 100, sort_order: 1 }),
      product({ id: P2, name: 'Monday Only', price: 100, available_days: [1], sort_order: 2 }),
      product({ id: P3, name: 'Ended', price: 100, available_until: '2026-12-01', sort_order: 3 }),
      product({ id: P4, name: 'Sold Out', price: 100, track_inventory: true, stock_quantity: 0, sort_order: 4 }),
      product({ id: P5, name: 'All Sizes Gone', price: 100, has_variants: true, sort_order: 5 }),
    ], variants: [{ id: 'v1', product_id: P5, label: '50ml', price: 100, stock_quantity: 0, is_active: true, sort_order: 0 }] });
    await renderShop();
    expect(screen.getByText('Every Day')).toBeTruthy();
    for (const hidden of ['Monday Only', 'Ended', 'Sold Out', 'All Sizes Gone']) expect(screen.queryByText(hidden)).toBeNull();
  });

  it("Today's Menu first, then the rest by category, \"Other items\" last; pills link to each section", async () => {
    seed({ products: [
      product({ id: P4, name: 'Loose Item', price: 100, sort_order: 0 }),
      product({ id: P1, name: 'Body Mist', price: 5000, category: 'Mists', sort_order: 1 }),
      product({ id: P2, name: 'Tuesday Special', price: 9000, available_days: [2], category: 'Perfumes', sort_order: 2 }),
      product({ id: P3, name: 'Oud', price: 25000, category: 'Perfumes', sort_order: 3 }),
    ] });
    await renderShop();
    const headings = screen.getAllByRole('heading', { level: 2 }).map(h => h.textContent);
    expect(headings).toEqual(["Today's Menu", 'Mists', 'Perfumes', 'Other items']);
    const today = screen.getByRole('heading', { name: "Today's Menu" }).parentElement as HTMLElement;
    expect(within(today).getByText('Tuesday Special')).toBeTruthy();
    expect(within(today).queryByText('Oud')).toBeNull();
    const pills = within(screen.getByRole('navigation', { name: 'Categories' })).getAllByRole('link');
    expect(pills.map(a => a.textContent)).toEqual(headings);
    for (const [i, a] of pills.entries()) {
      const id = a.getAttribute('href')!.slice(1);
      expect(document.getElementById(id)!.querySelector('h2')!.textContent).toBe(headings[i]);
    }
  });

  it("no Today's Menu when every item on sale is day-limited (bot rule)", async () => {
    seed({ products: [product({ id: P1, name: 'Tue A', price: 1, available_days: [2], category: 'A' })] });
    await renderShop();
    expect(screen.queryByText("Today's Menu")).toBeNull();
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe('A');
  });

  it('active products but nothing on sale today → header, button and the bot words', async () => {
    seed({ products: [product({ id: P1, name: 'Monday Only', price: 1, available_days: [1] })] });
    await renderShop();
    expect(screen.getByText('Nothing available right now. Check back later!')).toBeTruthy();
    expect(screen.getAllByRole('link', { name: 'Order on WhatsApp' })).toHaveLength(1);
  });

  it('cards show photo, name and the price in the business currency ("From" with options) and link to the product page', async () => {
    seed({ products: [
      product({ id: P1, name: 'Oud Royale', price: 25000, image_url: 'https://cdn.example/a.jpg', gallery_urls: ['https://cdn.example/b.jpg'] }),
      product({ id: P2, name: 'Rose', price: 0, has_variants: true, sort_order: 1 }),
    ], variants: [
      { id: 'v1', product_id: P2, label: '100ml', price: 30000, stock_quantity: null, is_active: true, sort_order: 2 },
      { id: 'v2', product_id: P2, label: '50ml', price: 18000, stock_quantity: 4, is_active: true, sort_order: 1 },
      { id: 'v3', product_id: P2, label: '10ml', price: 5000, stock_quantity: 0, is_active: true, sort_order: 0 },
    ] });
    await renderShop();
    expect(screen.getByText('₦25,000')).toBeTruthy();
    expect(screen.getByText('From ₦18,000')).toBeTruthy(); // the sold-out 10ml is not the "From" price
    const card = screen.getByText('Oud Royale').closest('a') as HTMLElement;
    expect(card.getAttribute('href')).toBe(`/s/scent-house/${P1}`);
    expect(within(card).getAllByRole('img')).toHaveLength(1);
    expect(within(card).getByRole('img').getAttribute('src')).toBe('https://cdn.example/a.jpg');
  });
});

describe('Order on WhatsApp and private data', () => {
  it('the header button is the waaiio.com/m order link with no query string, never wa.me', async () => {
    await renderShop();
    const links = screen.getAllByRole('link', { name: 'Order on WhatsApp' });
    expect(links).toHaveLength(1);
    const href = links[0].getAttribute('href')!;
    expect(href).toBe('https://www.waaiio.com/m/SCENT/order');
    expect(new URL(href).search).toBe('');
    expect(document.body.innerHTML).not.toContain('wa.me');
  });

  it('a bot code that is not a canonical short code uses the permanent /m/<businessId>/order link', async () => {
    seed({ biz: { bot_code: 'scent house' } });
    await renderShop();
    expect(screen.getByRole('link', { name: 'Order on WhatsApp' }).getAttribute('href')).toBe('https://www.waaiio.com/m/biz-1/order');
  });

  it('reads only public columns and shows no stock counts, costs, metadata or business id', async () => {
    seed({ products: [product({ id: P1, name: 'Low Stock', price: 100, track_inventory: true, stock_quantity: 2 })] });
    await renderShop();
    expect(db.selects.filter(s => s.table === 'products').map(s => s.columns)).toEqual([PUBLIC_PRODUCT_COLUMNS]);
    for (const col of ['cost', 'metadata', '*', 'whatsapp_product_id', 'low_stock']) expect(PUBLIC_PRODUCT_COLUMNS).not.toContain(col);
    for (const col of ['cost', 'metadata', '*']) expect(PUBLIC_VARIANT_COLUMNS).not.toContain(col);
    expect(db.selects.filter(s => s.table === 'businesses_public')[0].columns).not.toMatch(/messaging_suspended|metadata|operating_hours/);
    const html = document.body.innerHTML;
    for (const leak of ['left', '999', 'secret', 'biz-1', 'growth']) expect(html).not.toContain(leak);
  });
});

describe('product slug URLs (#1550)', () => {
  it('card href and ItemList JSON-LD use the product slug when it has one', async () => {
    seed({ products: [product({ id: P1, name: 'Oud Royale', slug: 'oud-royale', price: 25000, image_url: 'https://cdn.example/a.jpg' })] });
    await renderShop();
    const card = screen.getByText('Oud Royale').closest('a') as HTMLElement;
    expect(card.getAttribute('href')).toBe('/s/scent-house/oud-royale');
    const data = JSON.parse(document.querySelector('script[type="application/ld+json"]')!.innerHTML);
    expect(data.itemListElement[0].url).toBe('https://www.waaiio.com/s/scent-house/oud-royale');
  });

  it('falls back to the product id in the URL when it has no slug yet', async () => {
    seed({ products: [product({ id: P1, name: 'Legacy', slug: null, price: 25000 })] });
    await renderShop();
    const card = screen.getByText('Legacy').closest('a') as HTMLElement;
    expect(card.getAttribute('href')).toBe(`/s/scent-house/${P1}`);
  });
});

describe('metadata and structured data', () => {
  it('title, canonical /s/<slug> and OpenGraph image (first product photo when there is no logo)', async () => {
    const meta = await generateMetadata({ params: Promise.resolve({ slug: 'scent-house' }) });
    expect(meta.title).toBe('Scent House — Shop | Waaiio');
    expect(meta.alternates?.canonical).toBe('https://www.waaiio.com/s/scent-house');
    expect((meta.openGraph?.images as Array<{ url: string }>)[0].url).toBe('https://cdn.example/oud.jpg');
  });

  it('fallback description when the business has none: "See products and prices from <Business>, and order on WhatsApp."', async () => {
    seed({ biz: { description: null } });
    const meta = await generateMetadata({ params: Promise.resolve({ slug: 'scent-house' }) });
    expect(meta.description).toBe('See products and prices from Scent House, and order on WhatsApp.');
  });

  it('uses the logo for OpenGraph when there is one', async () => {
    seed({ biz: { logo_url: 'https://cdn.example/logo.png' } });
    const meta = await generateMetadata({ params: Promise.resolve({ slug: 'scent-house' }) });
    expect((meta.openGraph?.images as Array<{ url: string }>)[0].url).toBe('https://cdn.example/logo.png');
  });

  it('an unavailable shop gets the /b/ not-found title', async () => {
    seed({ biz: { messaging_suspended: true } });
    const meta = await generateMetadata({ params: Promise.resolve({ slug: 'scent-house' }) });
    expect(meta.title).toBe('Business Not Found | Waaiio');
  });

  it('emits ItemList / Product JSON-LD, escaped', async () => {
    seed({ products: [product({ id: P1, name: 'Bad </script> name', price: 100 })] });
    await renderShop();
    const script = document.querySelector('script[type="application/ld+json"]')!;
    expect(script.innerHTML).not.toContain('</script>');
    const data = JSON.parse(script.innerHTML);
    expect(data['@type']).toBe('ItemList');
    expect(data.itemListElement[0].item).toMatchObject({ '@type': 'Product', name: 'Bad </script> name' });
  });
});
