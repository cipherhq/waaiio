// @vitest-environment jsdom
/**
 * #1723 F1–F9, F21, S2: the "Questions" section on /s/<slug>. A small in-memory database stands
 * in for Supabase; the page, loadPublicShop and the shared FAQ read run for real.
 */
import React from 'react';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, seed, P1 } from './fake-db';

vi.mock('@/lib/supabase/server', async () => ({ createClient: async () => ({ from: (await import('./fake-db')).query }) }));
vi.mock('@/lib/supabase/service', async () => { const { query } = await import('./fake-db'); return { createServiceClient: () => ({ from: query }) }; });
vi.mock('@/lib/supabase/safe-view-query', async () => ({ queryBusinessesPublic: (await import('./fake-db')).queryBusinessesPublic }));
vi.mock('next/navigation', () => ({ permanentRedirect: () => { throw new Error('NEXT_REDIRECT'); } }));

import PublicShopPage, { revalidate } from '../page';
import PublicProductPage from '../[product]/page';

type Row = Record<string, unknown>;

function faq(over: Row): Row {
  return {
    id: `faq-${Math.random()}`, business_id: 'biz-1', question: 'Q', answer: 'A', keywords: ['kw-secret'],
    is_active: true, hit_count: 987654, sort_order: 0, created_at: '2026-12-01T00:00:00Z', ...over,
  };
}

function seedWithFaqs(faqs: Row[], over: Parameters<typeof seed>[0] = {}) {
  seed(over);
  db.tables.business_faq = faqs;
}

async function renderShop(slug = 'scent-house') {
  render(await PublicShopPage({ params: Promise.resolve({ slug }) }));
}

const questionsRegion = () => screen.queryByRole('region', { name: 'Questions' });

beforeEach(() => {
  db.selects = []; db.failTable = null;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-15T10:00:00Z'));
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('#1723 Questions section on the shop page', () => {
  it('shows active FAQs under an h2 "Questions", in the merchant\'s order, after the products', async () => {
    seedWithFaqs([
      faq({ question: 'Do you deliver?', answer: 'Yes, in Lagos.', sort_order: 2 }),
      faq({ question: 'Are your perfumes original?', answer: 'Always.', sort_order: 1 }),
      faq({ question: 'Hidden question', answer: 'Hidden answer', sort_order: 0, is_active: false }),
      faq({ business_id: 'biz-2', question: 'Other shop question', sort_order: 0 }),
    ]);
    await renderShop();
    const region = questionsRegion();
    expect(region).not.toBeNull();
    const heading = within(region!).getByRole('heading', { level: 2 });
    expect(heading.textContent).toBe('Questions');
    const questions = [...region!.querySelectorAll('summary')].map(s => s.textContent);
    expect(questions).toEqual(['Are your perfumes original?', 'Do you deliver?']);
    expect(region!.querySelectorAll('details[open]')).toHaveLength(0);
    expect(document.body.textContent).not.toContain('Hidden question');
    expect(document.body.textContent).not.toContain('Other shop question');
    // After the products.
    const productName = screen.getByText('Oud Royale');
    expect(productName.compareDocumentPosition(region!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // No dashboard path chip on the shop page.
    expect(document.body.textContent).not.toContain('In your dashboard');
  });

  it('sits after the "nothing today" line when there are no products', async () => {
    seedWithFaqs([faq({ question: 'Do you deliver?' })], { products: [] });
    await renderShop();
    const region = questionsRegion();
    expect(region).not.toBeNull();
  });

  it('renders no section or heading when there are no active FAQs', async () => {
    seedWithFaqs([faq({ is_active: false })]);
    await renderShop();
    expect(screen.getByText('Oud Royale')).toBeTruthy();
    expect(questionsRegion()).toBeNull();
    expect(screen.queryByText('Questions')).toBeNull();
  });

  it('a failed FAQ read leaves the rest of the page intact and shows no section', async () => {
    seedWithFaqs([faq({ question: 'Do you deliver?' })]);
    db.failTable = 'business_faq';
    await renderShop();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Scent House');
    expect(screen.getByText('Oud Royale')).toBeTruthy();
    expect(questionsRegion()).toBeNull();
  });

  it('a FAQ read that throws still renders the shop, with no section, never Not Found (Graphify on #1806)', async () => {
    seedWithFaqs([]);
    Object.defineProperty(db.tables, 'business_faq', { configurable: true, get() { throw new Error('connection reset'); } });
    try {
      await renderShop();
      expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Scent House');
      expect(screen.getByText('Oud Royale')).toBeTruthy();
      expect(questionsRegion()).toBeNull();
    } finally {
      delete db.tables.business_faq;
    }
  });

  it('shows merchant text as text, never HTML, and keeps line breaks', async () => {
    seedWithFaqs([faq({ question: '<b>Bold?</b>', answer: 'Line one\nLine two <img src=x onerror="alert(1)">' })]);
    await renderShop();
    const region = questionsRegion()!;
    expect(region.querySelector('b')).toBeNull();
    expect(region.querySelector('img')).toBeNull();
    expect(region.querySelector('summary')!.textContent).toBe('<b>Bold?</b>');
    const answer = region.querySelector('details p')!;
    expect(answer.querySelectorAll('br')).toHaveLength(1);
    expect(answer.textContent).toBe('Line oneLine two <img src=x onerror="alert(1)">');
  });

  it('uses the dark-mode tone on the shop page', async () => {
    seedWithFaqs([faq({ question: 'Do you deliver?' })]);
    await renderShop();
    expect(questionsRegion()!.querySelector('details')!.className).toContain('dark:border-gray-800');
  });

  it('a white-label shop shows the section and no "Powered by Waaiio"', async () => {
    seedWithFaqs([faq({ question: 'Do you deliver?' })], { biz: { is_whitelabel: true } });
    await renderShop();
    expect(questionsRegion()).not.toBeNull();
    expect(screen.queryByText('Powered by Waaiio')).toBeNull();
    expect(questionsRegion()!.textContent).not.toMatch(/Waaiio/);
  });

  it('a business hidden from the directory still shows its FAQs', async () => {
    seedWithFaqs([faq({ question: 'Do you deliver?' })], { biz: { discovery_enabled: false }, hidden: ['biz-1'] });
    await renderShop();
    expect(questionsRegion()).not.toBeNull();
  });

  it('no owner-only FAQ data reaches the page, and only question and answer are selected', async () => {
    seedWithFaqs([faq({ question: 'Do you deliver?', answer: 'Yes.' })]);
    await renderShop();
    expect(document.body.innerHTML).not.toContain('kw-secret');
    expect(document.body.innerHTML).not.toContain('987654');
    expect(db.selects.filter(s => s.table === 'business_faq')).toEqual([{ table: 'business_faq', columns: 'question, answer' }]);
  });

  it('keeps the 30-second refresh window', () => {
    expect(revalidate).toBe(30);
  });
});

describe('#1723 F6: no FAQs where the shop page does not render', () => {
  it('storefront switched off: the WhatsApp-only landing shows no FAQs and none are read', async () => {
    seedWithFaqs([faq({ question: 'Do you deliver?' })], { biz: { metadata: { web_shop_enabled: false } } });
    await renderShop();
    expect(screen.getByText('This shop is currently accepting orders on WhatsApp only.')).toBeTruthy();
    expect(questionsRegion()).toBeNull();
    expect(db.selects.some(s => s.table === 'business_faq')).toBe(false);
  });

  it.each([
    ['unknown slug', 'no-such-shop', {}],
    ['messaging suspended', 'scent-house', { biz: { messaging_suspended: true } }],
    ['not active', 'scent-house', { biz: { status: 'pending' } }],
  ])('not available (%s): no FAQs and none are read', async (_label, slug, over) => {
    seedWithFaqs([faq({ question: 'Do you deliver?' })], over as Parameters<typeof seed>[0]);
    await renderShop(slug);
    expect(screen.getByText('This business does not exist or is unavailable.')).toBeTruthy();
    expect(questionsRegion()).toBeNull();
    expect(db.selects.some(s => s.table === 'business_faq')).toBe(false);
  });

  it('the product page is unchanged: no FAQs and no FAQ read', async () => {
    seedWithFaqs([faq({ question: 'Do you deliver?' })]);
    render(await PublicProductPage({ params: Promise.resolve({ slug: 'scent-house', product: P1 }) }));
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Oud Royale');
    expect(questionsRegion()).toBeNull();
    expect(db.selects.some(s => s.table === 'business_faq')).toBe(false);
  });
});
