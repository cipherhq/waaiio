// @vitest-environment jsdom
/**
 * Official numbers page: all four Waaiio numbers show, Ghana never does,
 * and the footer links to the page.
 */
import React from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import OfficialNumbersPage from '../page';
import Footer from '@/components/marketing/Footer';
import { OFFICIAL_WHATSAPP_NUMBERS } from '@/lib/official-whatsapp-numbers';

afterEach(() => cleanup());

describe('Official numbers page', { timeout: 20_000 }, () => {
  it('shows heading, all 4 numbers with country, and the warning with support email', () => {
    const { container } = render(<OfficialNumbersPage />);
    expect(screen.getByRole('heading', { level: 1, name: 'Our official WhatsApp numbers' })).toBeTruthy();
    for (const n of ['+234 903 756 4008', '+44 7476 950664', '+1 202-922-6251', '+1 639-739-1803']) {
      expect(screen.getByText(n)).toBeTruthy();
    }
    for (const c of ['Nigeria', 'United Kingdom', 'United States', 'Canada']) {
      expect(screen.getByText(c)).toBeTruthy();
    }
    expect(container.querySelectorAll('li')).toHaveLength(4);
    expect(container.textContent).toContain("don't share codes or payment details");
    expect(screen.getByRole('link', { name: 'support@waaiio.com' }).getAttribute('href')).toBe('mailto:support@waaiio.com');
  });

  it('lists no Ghana number and no wa.me link', () => {
    const { container } = render(<OfficialNumbersPage />);
    expect(container.textContent).not.toMatch(/ghana/i);
    expect(container.textContent).not.toContain('+233');
    expect(container.innerHTML).not.toContain('wa.me');
    expect(OFFICIAL_WHATSAPP_NUMBERS).toHaveLength(4);
  });

  it('is linked from the site footer', () => {
    render(<Footer />);
    expect(screen.getByRole('link', { name: 'Official WhatsApp Numbers' }).getAttribute('href')).toBe('/official-numbers');
  });
});
