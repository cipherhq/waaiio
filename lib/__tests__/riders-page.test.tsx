// @vitest-environment jsdom
/**
 * Rider information / FAQ page (app/(marketing)/riders/page.tsx).
 * It is an explainer only. It must:
 *  - describe the Waaiio Delivery POOL as shipped (WhatsApp "RIDER JOIN" sign-up, send "On duty" with a
 *    location, a manual dispatch desk at launch) — NOT the shops'-own-riders rider-dispatch web app
 *    (web On-duty toggle, accepting offers, pickup code, max jobs);
 *  - carry a CTA whose prefill actually starts pool sign-up (matches RIDER_JOIN);
 *  - publish no pay rate/tariff and no on-hold per-zone pay / landmark wording;
 *  - stay out of search and the sitemap while the Lagos pilot is not live.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import * as page from '@/app/(marketing)/riders/page';
import { RIDER_JOIN } from '@/lib/waaiio-delivery/riders/copy';
import sitemap from '@/app/sitemap';

const { default: RidersPage, metadata } = page;

afterEach(cleanup);

describe('Riders information page', () => {
  it('has one h1 and a WhatsApp CTA whose prefill starts pool sign-up (RIDER JOIN)', () => {
    const { container } = render(<RidersPage />);
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    const ctas = screen.getAllByRole('link', { name: 'Join on WhatsApp' });
    expect(ctas.length).toBeGreaterThanOrEqual(1);
    ctas.forEach((a) => {
      const href = a.getAttribute('href') || '';
      // A wa.me link with a prefill (the number itself is an open Owner choice: US vs NG).
      expect(href).toMatch(/^https:\/\/wa\.me\/\d+\?text=/);
      const prefill = decodeURIComponent(new URL(href).searchParams.get('text') || '');
      // Pool sign-up only triggers on RIDER_JOIN; any other text is handed to the general bot.
      expect(RIDER_JOIN.test(prefill)).toBe(true);
    });
    // The rider-dispatch web sign-in (/rider) is a different feature and 404s while dispatch is off.
    expect(container.innerHTML).not.toMatch(/href="\/rider(?:\/|")/);
  });

  it('describes the Waaiio Delivery pool as shipped, not the rider-dispatch web app', () => {
    const { container } = render(<RidersPage />);
    const text = container.textContent || '';
    expect(text).toContain('send RIDER JOIN');
    expect(text).toContain('On duty with your location');
    expect(text).toContain('the Waaiio team hands out deliveries by hand');
    // Pool payouts: the desk-check and bank-change holds must be stated (OL8 / bank-change hold),
    // and pay must not be promised unconditionally ("as soon as").
    expect(text).toContain('some payouts wait for a quick Waaiio check');
    expect(text).toContain('after you change your payout bank account');
    expect(text).not.toMatch(/as soon as/i);
    // The job photo is the shop's product photo (job-view.ts loadMainItemPhoto), not a photo of the parcel.
    expect(text).toContain('a photo of the main item');
    expect(text).not.toMatch(/photo of the parcel/i);
    // Dispatch-only mechanics must NOT appear (they belong to shops' own riders).
    expect(text).not.toMatch(/tap On duty|pickup code|Max jobs|more than one job|4-digit/i);
  });

  it('makes no unsupported claim: no pay rate, split, tariff, guarantee or on-hold feature', () => {
    const { container } = render(<RidersPage />);
    const text = container.textContent || '';
    expect(text).toContain('paid online before a rider is sent');
    expect(text).toContain('you never carry cash');
    expect(text).toContain('Lagos first');
    expect(text).toContain('not endorsed by it');
    // No pay rate, split, tariff or guarantee is published (an open decision); the per-zone pay /
    // landmark display feature is on hold, so neither appears.
    expect(text).not.toMatch(/\d\s*%|₦\s*\d|\bper km\b|guarantee|unlimited|landmark/i);
  });

  it('stays out of search results and the sitemap while the pilot is not live', async () => {
    expect(metadata.robots).toEqual({ index: false, follow: true });
    expect(metadata.alternates?.canonical).toBe('/riders');
    const urls = (await sitemap()).map((entry) => entry.url);
    expect(urls.some((url) => url.includes('/riders'))).toBe(false);
  });
});
