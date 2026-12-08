// @vitest-environment jsdom
/**
 * Own number S4 part D (D3): the legal rows the Owner approved exactly as written (OQ1, 2026-12-07), shown only
 * while it is open to everyone (I10). G2 and the lawyer rows stay out. Pages are rendered; only the open value
 * is stubbed.
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';

const H = vi.hoisted(() => ({ open: false }));
vi.mock('@/lib/channels/own-number-open', () => ({ ownNumberOpenToEveryone: async () => H.open }));
vi.mock('@/components/marketing/AnimatedSection', () => ({ default: ({ children }: { children?: React.ReactNode }) => <div>{children}</div> }));
vi.mock('next/link', () => ({ default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a> }));

import PrivacyPage, { dynamic as privacyDynamic } from '@/app/(marketing)/privacy/page';
import TermsPage, { dynamic as termsDynamic } from '@/app/(marketing)/terms/page';
import DataDeletionPage, { dynamic as deletionDynamic } from '@/app/(marketing)/data-deletion/page';

/** The approved text, typed out here so a change to the words module cannot pass unnoticed. */
const G1 = 'If you connect your own WhatsApp number: the number and display name, your Meta account and number references, the access key Meta gives us (stored encrypted), and the email you confirm for number notices.';
const G4 = 'After you stop using a number, we keep access for up to 30 days so receipts already started can be sent, and keep a record of the number so no one else can connect it for 30 days. We may keep connection and security records longer.';
const G5 = "If your shop has its own WhatsApp number, deleting your account counts as leaving that number. It stays on your Meta account. Another shop can't use it on Waaiio for 30 days.";
const G6 = 'You connect it with your own Meta account and payment method. Meta bills you for WhatsApp messages. Waaiio charges no WhatsApp message fee for messages sent on it. Plan, transaction, SMS and other Waaiio charges still apply.';
const G2 = 'under your terms with Meta';

const text = () => (document.body.textContent || '').replace(/\s+/g, ' ');
async function show(page: () => Promise<React.ReactElement>, open: boolean) {
  H.open = open;
  render(await page());
  return text();
}

afterEach(() => cleanup());

describe('legal rows (G1, G4, G5, G6)', () => {
  it('pages read the open value fresh on every request', () => {
    expect([privacyDynamic, termsDynamic, deletionDynamic]).toEqual(['force-dynamic', 'force-dynamic', 'force-dynamic']);
  });

  it('off: none of the rows, and the pages are otherwise as before', async () => {
    const privacy = await show(PrivacyPage, false);
    expect(privacy).toContain('Subscription plan and billing history');
    expect(privacy).toContain('Error logs: Retained for 90 days.');
    for (const row of [G1, G4, G2]) expect(privacy).not.toContain(row);
    cleanup();
    const terms = await show(TermsPage, false);
    expect(terms).toContain('5.4 Refund Policy');
    expect(terms).not.toContain('5.5');
    expect(terms).not.toContain(G6);
    cleanup();
    const deletion = await show(DataDeletionPage, false);
    expect(deletion).toContain('sessions are deactivated');
    expect(deletion).not.toContain(G5);
  });

  it('open: Privacy shows G1 in what we collect and G4 in how long we keep data; never G2', async () => {
    await show(PrivacyPage, true);
    const items = [...document.querySelectorAll('li')].map(li => (li.textContent || '').replace(/\s+/g, ' ').trim());
    expect(items).toContain(G1);
    expect(items).toContain(G4);
    expect(items.indexOf(G1)).toBe(items.indexOf('Subscription plan and billing history') + 1);
    expect(items.indexOf(G4)).toBe(items.indexOf('Error logs: Retained for 90 days.') + 1);
    expect(text()).not.toContain(G2);
  });

  it('open: Terms shows G6 as 5.5, after 5.4, inside Payment Terms', async () => {
    await show(TermsPage, true);
    const headings = [...document.querySelectorAll('h2, h3')].map(h => h.textContent);
    const at = headings.indexOf('5.5 Your own WhatsApp number');
    expect(at).toBe(headings.indexOf('5.4 Refund Policy') + 1);
    expect(headings[at + 1]).toBe('6. Intellectual Property');
    const heading = [...document.querySelectorAll('h3')].find(h => h.textContent === '5.5 Your own WhatsApp number')!;
    expect((heading.nextElementSibling?.textContent || '').replace(/\s+/g, ' ')).toBe(G6);
  });

  it('open: Data deletion shows G5 in what happens to your data', async () => {
    await show(DataDeletionPage, true);
    const items = [...document.querySelectorAll('li')].map(li => (li.textContent || '').replace(/\s+/g, ' ').trim());
    expect(items).toContain(G5);
  });
});
