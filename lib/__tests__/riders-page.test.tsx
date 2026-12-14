// @vitest-environment jsdom
/**
 * Rider information / FAQ page (app/(marketing)/riders/page.tsx).
 * It is an explainer only: it must make no claim the pilot does not support, must not
 * publish a pay rate or tariff, must never promise cash handling, and must stay out of
 * search and the sitemap while Waaiio Delivery is a Lagos pilot that is not live yet.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import * as page from '@/app/(marketing)/riders/page';
import sitemap from '@/app/sitemap';

const { default: RidersPage, metadata } = page;

afterEach(cleanup);

describe('Riders information page', () => {
  it('has exactly one h1 and a WhatsApp call to action, with no dead sign-in link', () => {
    const { container } = render(<RidersPage />);
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    const ctas = screen.getAllByRole('link', { name: 'Message us to ride' });
    expect(ctas.length).toBeGreaterThanOrEqual(1);
    ctas.forEach((a) => expect(a.getAttribute('href')).toContain('wa.me/12029226251'));
    // The rider web sign-in (/rider) 404s while dispatch is off, so the page never links to it.
    expect(container.innerHTML).not.toMatch(/href="\/rider(?:\/|")/);
  });

  it('describes the real model and makes no unsupported claim', () => {
    const { container } = render(<RidersPage />);
    const text = container.textContent || '';
    expect(text).toContain('paid online before you are sent');
    expect(text).toContain('you never carry cash');
    expect(text).toContain('Lagos first');
    expect(text).toContain('4-digit code');
    expect(text).toContain('not endorsed by it');
    // No pay rate, split, tariff or guarantee is published on this page (an open decision);
    // the per-zone pay / landmark display feature is on hold, so neither appears.
    expect(text).not.toMatch(/\d\s*%|₦\s*\d|\bper km\b|guarantee|unlimited|landmark/i);
  });

  it('stays out of search results and the sitemap while the pilot is not live', async () => {
    expect(metadata.robots).toEqual({ index: false, follow: true });
    expect(metadata.alternates?.canonical).toBe('/riders');
    const urls = (await sitemap()).map((entry) => entry.url);
    expect(urls.some((url) => url.includes('/riders'))).toBe(false);
  });
});
