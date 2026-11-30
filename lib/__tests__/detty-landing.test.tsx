// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import DettyPage, { metadata } from '@/app/(marketing)/detty/page';
import sitemap from '@/app/sitemap';

afterEach(cleanup);

describe('Detty December landing page', () => {
  it('sends every sign-up button to the existing sign-up form', () => {
    render(<DettyPage />);
    const buttons = screen.getAllByRole('link', { name: 'Start free' });
    expect(buttons).toHaveLength(2);
    buttons.forEach((b) => expect(b.getAttribute('href')).toBe('/get-started'));
    expect(screen.getByRole('link', { name: 'See pricing' }).getAttribute('href')).toBe('/pricing');
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  });

  it('makes only claims the product supports', () => {
    const { container } = render(<DettyPage />);
    const text = container.textContent || '';
    expect(text).toContain('You pay a Waaiio fee on each paid transaction, plus payment gateway fees.');
    expect(text).toContain('not endorsed by it');
    // Waaiio does not answer Instagram DMs; fees vary, so no rate is hardcoded.
    expect(text).not.toMatch(/\bDMs?\b|partner|tickets?|no fees|\d\s*%/i);
  });

  it('runs no ad tracking', () => {
    const { container } = render(<DettyPage />);
    expect(container.querySelectorAll('script, iframe, img')).toHaveLength(0);
  });

  it('stays out of search results and the sitemap', async () => {
    expect(metadata.robots).toEqual({ index: false, follow: true });
    const urls = (await sitemap()).map((entry) => entry.url);
    expect(urls.length).toBeGreaterThan(10);
    expect(urls.some((url) => url.includes('/detty'))).toBe(false);
  });
});
