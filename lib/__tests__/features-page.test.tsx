// @vitest-environment jsdom
/** The Features page (agreed by the Owner 2026-12-25): each feature in plain words, with the plan it needs. */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';

import FeaturesPage from '@/app/(marketing)/features/page';
import Footer from '@/components/marketing/Footer';
import { checkAIFeature, isLanguageAllowed } from '@/lib/bot/ai-tier-guard';
import { TEAM_LIMITS } from '@/lib/permissions';
import { CAPABILITY_TIER_REQUIREMENTS, PLAN_LABELS, type SelfServiceCapabilityId } from '@/shared/capabilities';

afterEach(() => { cleanup(); vi.unstubAllEnvs(); });

/** The rows in one group as [title, plan label or '']. */
const rows = (group: string) => within(screen.getByRole('heading', { level: 2, name: group }).closest('section')!)
  .getAllByRole('listitem').map((li) => {
    const [title, , plan] = li.querySelector('h3')!.childNodes;
    return [title.textContent, plan?.textContent ?? ''];
  });
const planOf = (title: string) => ['Bookings', 'Selling', 'Getting paid', 'Keeping customers', 'Running the shop']
  .flatMap(rows).find(([name]) => name === title)![1];

describe('Features page', () => {
  it('shows the agreed features, in the agreed groups, with the agreed plans', () => {
    vi.stubEnv('NEXT_PUBLIC_SHOP_URL', 'https://waaiio.shop');
    render(<FeaturesPage />);
    expect(rows('Bookings')).toEqual([
      ['Appointments', ''], ['Tables and sections', ''], ['Hotels, shortlets and car rentals', 'Pro'], ['Classes', 'Pro'],
      ['Reminders', 'Pro'], ['Staff', 'Premium'], ['Queue and waitlist', 'Premium'],
    ]);
    expect(rows('Selling')).toEqual([
      ['Online store', ''], ['Orders on WhatsApp', ''], ['Your own riders', 'Pro'], ['Price quotes', ''], ['Tickets', ''], ['Party invitations', ''],
    ]);
    expect(rows('Getting paid')).toEqual([
      ['Paystack and Stripe', ''], ['Scan to pay', ''], ['Invoices', 'Pro'], ['Subscriptions', 'Pro'], ['Giving', ''],
    ]);
    expect(rows('Keeping customers')).toEqual([
      ['Loyalty points', 'Pro'], ['Broadcasts', 'Pro'], ['Polls', ''], ['Voice notes', 'Pro'], ['Five languages', 'Pro'],
    ]);
    expect(rows('Running the shop')).toEqual([
      ['Ace, your setup assistant', ''], ['Live chat', ''], ['Team logins', 'Pro'], ['Contracts', 'Premium'], ['Custom flows', 'Premium'],
    ]);
  });

  // The page reads these from the same list the dashboard uses. This proves each row reads its own entry.
  it.each<[string, SelfServiceCapabilityId[]]>([
    ['Appointments', ['appointment', 'scheduling']], ['Tables and sections', ['table_reservation']],
    ['Hotels, shortlets and car rentals', ['reservation']], ['Classes', ['class_booking']], ['Reminders', ['reminders']],
    ['Staff', ['staff']], ['Queue and waitlist', ['queue', 'waitlist']], ['Orders on WhatsApp', ['ordering']],
    ['Your own riders', ['delivery']], ['Price quotes', ['estimates']], ['Tickets', ['ticketing']],
    ['Paystack and Stripe', ['payment']], ['Scan to pay', ['payment']], ['Invoices', ['invoice']], ['Subscriptions', ['recurring']],
    ['Giving', ['giving']], ['Loyalty points', ['loyalty']], ['Broadcasts', ['broadcast']], ['Polls', ['poll']],
    ['Live chat', ['chat']], ['Contracts', ['whatsapp_sign']], ['Custom flows', ['custom_flow']],
  ])('%s: the label is the plan the dashboard asks for', (title, capabilities) => {
    render(<FeaturesPage />);
    for (const id of capabilities) {
      const plan = CAPABILITY_TIER_REQUIREMENTS[id];
      expect(planOf(title)).toBe(plan === 'free' ? '' : PLAN_LABELS[plan]);
    }
  });

  it('the three labels written by hand match the limits the app enforces', async () => {
    expect(TEAM_LIMITS.free).toBe(1);
    expect(TEAM_LIMITS.growth).toBeGreaterThan(1);
    expect((await checkAIFeature(null as never, 'shop', 'free', 'voice_transcription')).allowed).toBe(false);
    expect([isLanguageAllowed('free', 'yo'), isLanguageAllowed('growth', 'yo')]).toEqual([false, true]);
  });

  it('leaves the online store out until waaiio.shop is switched on', () => {
    vi.stubEnv('NEXT_PUBLIC_SHOP_URL', '');
    render(<FeaturesPage />);
    expect(document.body.textContent).not.toMatch(/online store|waaiio\.shop/i);
  });

  it('no longer claims what the app does not do', () => {
    render(<FeaturesPage />);
    expect(document.body.textContent).not.toMatch(/webhook|KYC|white.?label|audit trail|billion|\d+\+/i);
  });

  it('every footer link into this page has a group to land on', () => {
    render(<><FeaturesPage /><Footer /></>);
    const links = [...document.querySelectorAll('footer a[href^="/features#"]')];
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) expect(document.getElementById(link.getAttribute('href')!.split('#')[1]), link.textContent!).not.toBeNull();
  });
});
