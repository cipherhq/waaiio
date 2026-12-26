// @vitest-environment jsdom
/**
 * What a delivery rider is told about a customer, in the Privacy Policy and the Data Processing Agreement.
 * The words were approved by the Owner exactly as written (2026-12-26). Both pages are rendered.
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';

vi.mock('@/lib/channels/own-number-open', () => ({ ownNumberOpenToEveryone: async () => false }));
vi.mock('@/components/marketing/AnimatedSection', () => ({ default: ({ children }: { children?: React.ReactNode }) => <div>{children}</div> }));

import DPAPage from '@/app/(marketing)/dpa/page';
import PrivacyPage from '@/app/(marketing)/privacy/page';

const PRIVACY = 'When a business uses Waaiio to send an order with a delivery rider, we share the customer’s first name, phone number, delivery address, order items and any order note with that rider, so they can complete the delivery.';
const DPA = 'Passing delivery details to the delivery rider for an order (the customer’s first name, phone number, delivery address, order items and any order note), so the rider can complete the delivery';

const words = (el: Element) => (el.textContent || '').replace(/\s+/g, ' ').trim();
/** Every paragraph or list line in the part of the page under this heading. */
const under = (heading: string, tag: 'p' | 'li') => {
  const section = [...document.querySelectorAll('section')].find((s) => s.querySelector('h2')?.textContent === heading);
  return [...section!.querySelectorAll(tag)].map(words);
};

afterEach(() => cleanup());

describe('delivery riders in the legal pages', () => {
  it('the Privacy Policy says what a rider receives, among who we share data with', async () => {
    render(await PrivacyPage());
    expect(under('4. Who We Share Data With', 'p')).toContain(PRIVACY);
    expect(under('1. Information We Collect', 'li')).toContain('Delivery address (for delivery orders)');
  });

  it('the Data Processing Agreement says it too, among what we process', () => {
    render(<DPAPage />);
    const lines = under('2. Scope and Purpose of Processing', 'li');
    expect(lines).toContain(DPA);
    expect(lines).toContain('Contact information: names, phone numbers, email addresses, delivery addresses');
  });

  // The tables list our service providers and come with their own terms (data processing agreements, and 14 days'
  // notice of changes to the sub-processor list). Independent riders are named in a sentence instead.
  it('riders are not listed in either table', async () => {
    render(<><DPAPage />{await PrivacyPage()}</>);
    const tables = [...document.querySelectorAll('table')].map(words);
    expect(tables).toHaveLength(2);
    for (const table of tables) expect(table).not.toMatch(/rider/i);
  });
});
