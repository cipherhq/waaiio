// @vitest-environment jsdom
/**
 * #1557 F3: the /s/<slug> page when the merchant has turned the web storefront OFF. The OFF landing
 * is shown ONLY for a business that would otherwise be eligible (active, not suspended, bot code,
 * ordering on) whose switch is explicitly off. Every other ineligibility keeps today's "Not Found"
 * and must NOT leak the business name or logo. A small in-memory database stands in for Supabase;
 * the page, loadPublicShop and the eligibility rule run for real.
 */
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, seed, product, P1 } from './fake-db';

vi.mock('@/lib/supabase/server', async () => ({ createClient: async () => ({ from: (await import('./fake-db')).query }) }));
vi.mock('@/lib/supabase/service', async () => { const { query } = await import('./fake-db'); return { createServiceClient: () => ({ from: query }) }; });
vi.mock('@/lib/supabase/safe-view-query', async () => ({ queryBusinessesPublic: (await import('./fake-db')).queryBusinessesPublic }));

import PublicShopPage from '../page';

async function renderShop(slug = 'scent-house') {
  render(await PublicShopPage({ params: Promise.resolve({ slug }) }));
}

const OFF_MESSAGE = 'This shop is currently accepting orders on WhatsApp only.';
const NOT_FOUND = 'This business does not exist or is unavailable.';
const OFF = { metadata: { web_shop_enabled: false } };

beforeEach(() => {
  db.selects = []; db.failTable = null; seed();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-15T10:00:00Z'));
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('#1557 F3: storefront OFF landing', () => {
  it('shows the WhatsApp-only landing (name, message, canonical WA link) and no shop content', async () => {
    seed({ biz: OFF });
    await renderShop();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Scent House');
    expect(screen.getByText(OFF_MESSAGE)).toBeTruthy();
    const link = screen.getByRole('link', { name: /Order on WhatsApp/ }) as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe('https://www.waaiio.com/m/SCENT/order');
    // No products, no cart, and NOT the "Not Found" copy.
    expect(screen.queryByText('Oud Royale')).toBeNull();
    expect(screen.queryByText(NOT_FOUND)).toBeNull();
  });
});

describe('#1557 F3 negatives: other ineligibility keeps "Not Found", no name/logo leak', () => {
  const expectNotFound = () => {
    expect(screen.getByText(NOT_FOUND)).toBeTruthy();
    expect(screen.queryByText('Scent House')).toBeNull();
    expect(screen.queryByText('This shop is currently accepting orders on WhatsApp only.')).toBeNull();
  };

  it('a messaging-suspended business (even with the switch off) → Not Found', async () => {
    seed({ biz: { messaging_suspended: true, ...OFF } });
    await renderShop();
    expectNotFound();
  });

  it('a business with no bot code (even with the switch off) → Not Found', async () => {
    seed({ biz: { bot_code: null, ...OFF } });
    await renderShop();
    expectNotFound();
  });

  it('a business with ordering off (even with the switch off) → Not Found', async () => {
    seed({ biz: OFF, caps: [{ business_id: 'biz-1', capability: 'ordering', is_enabled: false, sort_order: 0 }] });
    await renderShop();
    expectNotFound();
  });

  it('a nonexistent slug → Not Found', async () => {
    seed({ biz: OFF });
    await renderShop('no-such-shop');
    expectNotFound();
  });
});

describe('#1557 F2 regression: switch on/unset still renders the shop', () => {
  it('an eligible business with the switch unset shows its products', async () => {
    seed({ products: [product({ id: P1, name: 'Oud Royale', price: 25000 })] });
    await renderShop();
    expect(screen.getByText('Oud Royale')).toBeTruthy();
    expect(screen.queryByText(OFF_MESSAGE)).toBeNull();
  });
});
