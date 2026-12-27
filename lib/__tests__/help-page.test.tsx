// @vitest-environment jsdom
/** The Help page (agreed by the Owner 2026-12-25): steps for shop owners that match the dashboard as it is today. */
import React from 'react';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';

vi.mock('@/lib/channels/own-number-open', () => ({ ownNumberOpenToEveryone: async () => false }));

import HelpPage from '@/app/(marketing)/help/page';
import { faqTopics } from '@/app/(marketing)/faq/questions';
import { helpTopics } from '@/app/(marketing)/help/questions';

afterEach(() => { cleanup(); vi.unstubAllEnvs(); });

const search = (value: string) => fireEvent.change(screen.getByRole('searchbox', { name: 'Search the help' }), { target: { value } });
const questions = () => [...document.querySelectorAll('details')];
const source = (file: string) => readFileSync(file, 'utf8').replaceAll('&amp;', '&');

describe('Help page', () => {
  it('has the agreed topics, each with its questions, and a menu that reaches them', async () => {
    render(await HelpPage());
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Help for your shop');
    const menu = within(screen.getByRole('navigation', { name: 'Topics' })).getAllByRole('link');
    expect(menu.map((a) => a.textContent)).toEqual([
      'Getting started', 'Bookings and appointments', 'Payments and payouts', 'The WhatsApp bot', 'Your own WhatsApp number', 'Your account',
    ]);
    for (const a of menu) expect(document.getElementById(a.getAttribute('href')!.slice(1))!.querySelectorAll('details').length).toBeGreaterThan(0);
  });

  it('shows where to go in the dashboard above the answer', async () => {
    render(await HelpPage());
    const [path, answer] = screen.getByText('How do I set my opening hours?').closest('details')!.querySelectorAll('p');
    expect(path.textContent).toBe('In your dashboard: Settings › Business › Operating Hours');
    expect(answer.textContent).toMatch(/^Choose your open days and times, then click Save Hours\./);
  });

  it('search finds a question by its place in the dashboard, and says so when nothing matches', async () => {
    render(await HelpPage());
    const all = questions().length;
    search('operating hours');
    expect(questions().map((d) => d.querySelector('summary')!.textContent)).toContain('How do I set my opening hours?');
    expect(questions().length).toBeLessThan(all);
    expect(questions().every((d) => d.open)).toBe(true);
    search('zebra');
    expect(questions()).toHaveLength(0);
    expect(screen.getByRole('status').textContent).toBe('Nothing matches that. Try another word, or message our team on WhatsApp.');
  });

  // If one of these is renamed in the dashboard, the Help answer has to change with it.
  const sidebar = source('components/dashboard/Sidebar.tsx');
  const places = helpTopics({ ownNumberOpen: false, storeOpen: true }).flatMap((t) => t.questions).flatMap((x) => (x.path ? [x.path] : []));
  it.each([...new Set(places)])('"%s" is in the dashboard menu', (path) => {
    expect(sidebar).toContain(`label: '${path.split(' › ')[0]}'`);
  });
  it.each([
    ['app/dashboard/settings/page.tsx', ['Payments & Delivery']],
    ['app/dashboard/settings/tabs/BusinessTab.tsx', ['Operating Hours', 'Save Hours', 'WhatsApp & Booking']],
    ['app/dashboard/settings/tabs/FeaturesTab.tsx', ['Web storefront', 'Save Ordering Settings']],
    ['app/dashboard/chat/page.tsx', ['End Session']],
  ])('%s still has the names the answers use', (file, names) => {
    for (const name of names) expect(source(file)).toContain(name);
  });

  it.each([['', false], ['https://waaiio.shop', true]])('store address "%s": the answer about turning the store off shows only once stores are open', async (url, shown) => {
    vi.stubEnv('NEXT_PUBLIC_SHOP_URL', url);
    render(await HelpPage());
    expect(screen.queryByText('Can I turn off my online store?') !== null).toBe(shown);
  });

  it('stopping a plan and deleting an account read the same as on the FAQ page', () => {
    const all = { ownNumberOpen: false, storeOpen: false };
    const answer = (topics: ReturnType<typeof helpTopics>, q: string) => topics.flatMap((t) => t.questions).find((x) => x.q === q)!.a;
    expect(answer(helpTopics(all), 'Can I downgrade or cancel anytime?')).toBe(answer(faqTopics(all), 'Can I stop paying for a plan?'));
    expect(answer(helpTopics(all), 'How do I delete my account?')).toBe(answer(faqTopics(all), 'How do I delete my account?'));
  });

  it('ends with ways to reach the team', async () => {
    render(await HelpPage());
    expect(screen.getByRole('link', { name: 'Message our team' }).getAttribute('href')).toBe('/contact');
    expect(screen.getByRole('link', { name: 'Email us' }).getAttribute('href')).toBe('mailto:support@waaiio.com');
  });
});
