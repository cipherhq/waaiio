// @vitest-environment jsdom
/**
 * Rider information / FAQ page (app/(marketing)/riders/page.tsx).
 * It is an explainer only. It must:
 *  - describe the Waaiio Delivery POOL (WhatsApp "RIDER JOIN" sign-up, send "On duty" with a
 *    location, a manual dispatch desk at launch) — NOT the shops'-own-riders rider-dispatch web app
 *    (web On-duty toggle, accepting offers, pickup code, max jobs);
 *  - state only pool SIGN-UP as live today (present tense), and put everything not yet built on
 *    origin/main (going on duty, Waaiio hand-assignment, job details / the delivery code, payouts)
 *    under the heading "How it will work when deliveries start" (future tense);
 *  - carry a CTA that prefills RIDER JOIN (the only trigger for pool sign-up) on Waaiio's
 *    Nigerian shared number;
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
  it('has one h1 and a WhatsApp CTA that prefills RIDER JOIN on the NG shared number', () => {
    const { container } = render(<RidersPage />);
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    const ctas = screen.getAllByRole('link', { name: 'Join on WhatsApp' });
    expect(ctas.length).toBeGreaterThanOrEqual(1);
    ctas.forEach((a) => {
      const href = a.getAttribute('href') || '';
      // Waaiio's Nigerian shared number (Owner choice 2026-12-14); inbound reaches pool
      // sign-up via the Meta webhook's handlePoolRiderMessage.
      expect(href).toBe('https://wa.me/2349066270361?text=RIDER%20JOIN');
      const prefill = decodeURIComponent(new URL(href).searchParams.get('text') || '');
      // Pool sign-up only triggers on RIDER_JOIN; any other text is handed to the general bot.
      expect(RIDER_JOIN.test(prefill)).toBe(true);
    });
    // The rider-dispatch web sign-in (/rider) is a different feature and 404s while dispatch is off.
    expect(container.innerHTML).not.toMatch(/href="\/rider(?:\/|")/);
  });

  it('describes the Waaiio Delivery pool, not the rider-dispatch web app', () => {
    const { container } = render(<RidersPage />);
    const text = container.textContent || '';
    expect(text).toContain('send RIDER JOIN');
    expect(text).toContain('On duty with your location');
    expect(text).toContain('the Waaiio team will hand out deliveries by hand');
    // Pool payouts: the desk-check and bank-change holds must be stated (OL8 / bank-change hold),
    // and no timing may be promised for pay (Owner 2026-12-16: riders are mostly paid by hand).
    expect(text).toContain('some payouts will wait for a quick Waaiio check');
    expect(text).toContain('after you change your payout bank account');
    expect(text).not.toMatch(/as soon as|within minutes|once the delivery is confirmed|when each delivery is confirmed|weekly batch/i);
    // Future-section wording: the rider will see a photo of the main item on the order (the shop's
    // product photo), not a photo of the parcel. The pool's own job view is not built yet — the similar
    // loadMainItemPhoto in lib/rider-dispatch/job-view.ts belongs to the shops'-own-riders feature.
    expect(text).toContain('a photo of the main item');
    expect(text).not.toMatch(/photo of the parcel/i);
    // Dispatch-only mechanics must NOT appear (they belong to shops' own riders).
    expect(text).not.toMatch(/tap On duty|pickup code|Max jobs|more than one job|4-digit/i);
  });

  it('states only sign-up as live and puts unbuilt steps under a coming-soon heading', () => {
    const { container } = render(<RidersPage />);
    const text = container.textContent || '';
    // Sign-up is the only part live on origin/main → present tense.
    expect(text).toContain('send RIDER JOIN');
    expect(text).toContain('A Waaiio admin checks your details and approves you');
    // Everything downstream is not built yet → under one clear heading, future tense.
    expect(text).toContain('How it will work when deliveries start');
    // Whole strings, matched exactly, so no timing wording can be added around them.
    screen.getByText('Waaiio pays you by bank transfer for each confirmed delivery. (See how pay works in the questions below.)');
    screen.getByText('Waaiio pays you by bank transfer for each confirmed delivery. There is no wallet. For safety, some payouts will wait for a quick Waaiio check first — for example your first jobs, a job confirmed by phone, or an unusually busy day — and after you change your payout bank account, your pay will go to the new account only after a short hold. You choose the account you are paid into when you join.');
    // The unbuilt hand-assignment must NOT be presented as happening now.
    expect(text).not.toContain('the Waaiio team hands out deliveries by hand');
    // Restored approved phrasings (reviewer A P1-1), with straight apostrophes.
    expect(text).toContain("When you're ready");
    expect(text).toContain("can't reach them");
    // The independent-rider line stays visible (the rider agreement is still a draft).
    expect(text).toContain('you ride as an independent rider');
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
