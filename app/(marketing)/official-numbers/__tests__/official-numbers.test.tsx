// @vitest-environment jsdom
/**
 * Official numbers page: all five Waaiio numbers show, Ghana never does,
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
  it('shows heading, all five numbers with country, and the warning with support email', () => {
    const { container } = render(<OfficialNumbersPage />);
    expect(screen.getByRole('heading', { level: 1, name: 'Our official WhatsApp numbers' })).toBeTruthy();
    for (const n of ['+234 814 726 8098', '+234 903 756 4008', '+44 7476 950664', '+1 202-922-6251', '+1 639-739-1803']) {
      expect(screen.getByText(n)).toBeTruthy();
    }
    expect(screen.getByText('+234 814 726 8098').closest('li')?.textContent).toContain('Default for new shared-number shops');
    expect(screen.getByText('+234 903 756 4008').closest('li')?.textContent).toContain('Existing shops and fallback');
    for (const c of ['Nigeria', 'United Kingdom', 'United States', 'Canada']) {
      expect(screen.getAllByText(c).length).toBeGreaterThan(0);
    }
    expect(container.querySelectorAll('li')).toHaveLength(7);
    expect(container.textContent).toContain("don't share codes or payment details");
    expect(screen.getByRole('link', { name: 'support@waaiio.com' }).getAttribute('href')).toBe('mailto:support@waaiio.com');
  });

  it('shows the team support-chat section with both team numbers', () => {
    render(<OfficialNumbersPage />);
    expect(screen.getByRole('heading', { level: 2, name: 'Waaiio team (support chat)' })).toBeTruthy();
    expect(screen.getByText('+1 571 274 6425')).toBeTruthy();
    expect(screen.getByText('+234 906 627 0361')).toBeTruthy();
  });

  it('keeps the approved intro and closing sentences verbatim', () => {
    const { container } = render(<OfficialNumbersPage />);
    const text = (container.textContent ?? '').replace(/\s+/g, ' ');
    expect(text).toContain("Waaiio only messages you from the numbers below. Shops on Waaiio can also use their own WhatsApp number \u2014 you'll reach them through a waaiio.com link.");
    expect(text).toContain("If someone contacts you from another number claiming to be Waaiio, don't share codes or payment details. Email support@waaiio.com.");
  });

  it('lists no Ghana number and no wa.me link', () => {
    const { container } = render(<OfficialNumbersPage />);
    expect(container.textContent).not.toMatch(/ghana/i);
    expect(container.textContent).not.toContain('+233');
    expect(container.innerHTML).not.toContain('wa.me');
    expect(OFFICIAL_WHATSAPP_NUMBERS).toHaveLength(5);
    expect(container.querySelectorAll('li')).toHaveLength(7);
  });

  it('is linked from the site footer', () => {
    render(<Footer />);
    expect(screen.getByRole('link', { name: 'Official WhatsApp Numbers' }).getAttribute('href')).toBe('/official-numbers');
  });
});
