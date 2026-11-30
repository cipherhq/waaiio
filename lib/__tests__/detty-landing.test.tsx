// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import DettyPage, { metadata } from '@/app/(marketing)/detty/page';
import sitemap from '@/app/sitemap';
import { WORDMARK_ALT } from '@/lib/brand';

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

  it('shows labelled example phones and no Instagram inbox', () => {
    const { container } = render(<DettyPage />);
    for (const text of ['Without Waaiio', 'With your Waaiio link', '1. They order', '2. They pay', '3. Payment received', '4. They get confirmation', '5. Their PDF receipt', '🛒 Request to buy', '2 items · ₦7,800 (estimated)', '4 unread messages', 'Payment Received!', 'Order Confirmed!', 'receipt-WA-OR-0000.pdf', 'Your payment receipt', 'RECEIPT']) {
      expect(screen.getByText(text)).toBeTruthy();
    }
    expect(container.querySelectorAll('div[class*="self-end"]')).toHaveLength(2);
    expect(container.textContent).toContain('Example conversations and receipt.');
    // The payment page is a picture: nothing on it can be filled in or tapped.
    expect(container.querySelectorAll('input, button, form, select, textarea')).toHaveLength(0);
    // Instagram appears once: as a place to put the link.
    expect((container.textContent || '').match(/Instagram/g)).toHaveLength(1);
    expect(container.innerHTML).not.toMatch(/whatsapp-|25D366/);
  });

  it('runs no ad tracking', () => {
    const { container } = render(<DettyPage />);
    expect(container.querySelectorAll('script, iframe')).toHaveLength(0);
    // The only image is the Waaiio logo on the receipt.
    expect([...container.querySelectorAll('img')].map((i) => i.getAttribute('alt'))).toEqual([WORDMARK_ALT]);
  });

  it('stays out of search results and the sitemap', async () => {
    expect(metadata.robots).toEqual({ index: false, follow: true });
    const urls = (await sitemap()).map((entry) => entry.url);
    expect(urls.length).toBeGreaterThan(10);
    expect(urls.some((url) => url.includes('/detty'))).toBe(false);
  });
});
