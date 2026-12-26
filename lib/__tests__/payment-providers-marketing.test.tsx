// @vitest-environment jsdom
/**
 * Owner 2026-12-25: Waaiio names exactly two payment companies, Paystack and Stripe. The home and FAQ pages are
 * held to it in home-page.test.tsx; these are the other public pages that name them. Each page is read as the
 * server sends it, and must state the true list, so deleting the sentence fails as surely as adding a company.
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';

vi.mock('@/lib/channels/own-number-open', () => ({ ownNumberOpenToEveryone: async () => false }));

import AboutPage from '@/app/(marketing)/about/page';
import DpaPage from '@/app/(marketing)/dpa/page';
import FeaturesPage from '@/app/(marketing)/features/page';
import PrivacyPage from '@/app/(marketing)/privacy/page';
import RefundPolicyPage from '@/app/(marketing)/refund-policy/page';
import TermsPage from '@/app/(marketing)/terms/page';
import { llmsText } from '@/app/llms.txt/content';

const open = async (Page: () => React.ReactNode | Promise<React.ReactNode>) => {
  document.body.innerHTML = renderToStaticMarkup(<>{await Page()}</>);
};
const clean = (el: Element) => el.textContent!.replace(/\s+/g, ' ').trim();
const text = () => clean(document.body);
/** The rows about payments in the page's table, cell by cell. */
const paymentRows = () => [...document.querySelectorAll('tbody tr')]
  .map((row) => [...row.children].map(clean)).filter(([, purpose]) => /payment/i.test(purpose));
const named = (words: string) => [...new Set(words.match(/Paystack|Stripe|Flutterwave|Square|PayPal/gi))].sort();

afterEach(() => { document.body.innerHTML = ''; });

describe('payment providers (Owner 2026-12-25: only Paystack and Stripe)', () => {
  it.each([
    ['Terms', TermsPage], ['Privacy Policy', PrivacyPage], ['Refund Policy', RefundPolicyPage],
    ['Data Processing Agreement', DpaPage], ['Features', FeaturesPage], ['About', AboutPage],
  ] as const)('%s names exactly these two', async (_name, Page) => {
    await open(Page);
    expect(named(text())).toEqual(['Paystack', 'Stripe']);
  });

  it('Terms 5.2: whose fees come on top of ours', async () => {
    await open(TermsPage);
    expect(text()).toContain('These fees are in addition to any fees charged by payment gateway providers (Stripe or Paystack).');
  });

  it('Privacy Policy: the sentence and the provider table', async () => {
    await open(PrivacyPage);
    expect(text()).toContain('Payment processing: Facilitating transactions through Stripe and Paystack.');
    expect(paymentRows()).toEqual([
      ['Stripe', 'Payment processing (US, UK, CA)', 'Transaction amounts, customer identifiers'],
      ['Paystack', 'Payment processing (Nigeria, Ghana)', 'Transaction amounts, customer identifiers'],
    ]);
  });

  it('Data Processing Agreement: the sub-processor table, and the 14-day promise still stands', async () => {
    await open(DpaPage);
    expect(paymentRows()).toEqual([
      ['Stripe', 'Payment processing (US, UK, Canada)', 'US'],
      ['Paystack', 'Payment processing (Nigeria, Ghana)', 'Nigeria'],
    ]);
    expect(text()).toContain('Waaiio shall notify the Controller of any intended changes to the list of sub-processors at least 14 days in advance');
  });

  it('the Privacy Policy and the Data Processing Agreement list the same payment companies', async () => {
    await open(PrivacyPage);
    const privacy = paymentRows().map(([company]) => company);
    await open(DpaPage);
    expect(privacy).toEqual(['Stripe', 'Paystack']);
    expect(paymentRows().map(([company]) => company)).toEqual(privacy);
  });

  it('Refund Policy: whose fees are not refunded, and how long each takes', async () => {
    await open(RefundPolicyPage);
    expect(text()).toContain('charged by third-party providers (Stripe and Paystack) are non-refundable.');
    const times = [...document.querySelectorAll('li')].map(clean).filter((line) => /: \d+-\d+ business days/.test(line));
    expect(times).toEqual([
      'Stripe (US, UK, CA): 5-10 business days to the original card or bank account.',
      'Paystack (Nigeria, Ghana): 5-10 business days to the original payment source.',
    ]);
  });

  it('Features: the count and the two boxes', async () => {
    await open(FeaturesPage);
    expect(text()).toContain('2 payment gateways covering 4 countries, with Ghana coming soon.');
    const boxes = [...document.querySelectorAll('#payments p.font-semibold')].map((name) => [clean(name), clean(name.nextElementSibling!)]);
    expect(boxes).toEqual([['Paystack', 'Nigeria; Ghana coming soon'], ['Stripe', 'US, UK, Canada']]);
  });

  it('About: the sentence, each country and the count', async () => {
    await open(AboutPage);
    expect(text()).toContain('Paystack for Africa (Nigeria; Ghana coming soon). Stripe for the US, UK and Canada.');
    const provider = (country: string) => [...document.querySelectorAll('h3')].find((h) => clean(h) === country)!.parentElement!.querySelector('span.text-brand')!;
    expect(['Nigeria', 'United States', 'United Kingdom', 'Canada', 'Ghana'].map((c) => clean(provider(c)))).toEqual(['Paystack', 'Stripe', 'Stripe', 'Stripe', 'Paystack']);
    const label = [...document.querySelectorAll('p')].find((p) => clean(p) === 'Payment Gateways')!;
    expect(clean(label.previousElementSibling!)).toBe('2');
  });

  it.each([true, false])('llms.txt: the line AI assistants read (own numbers open: %s)', (own) => {
    const words = llmsText(own, ['Nigeria']);
    expect(words).toContain('- **2 Payment Gateways**: Paystack, Stripe\n');
    expect(named(words)).toEqual(['Paystack', 'Stripe']);
  });
});
