// @vitest-environment jsdom
/** The home page and FAQ page agreed by the Owner on 2026-12-25, rendered and used like a visitor would. */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';

vi.mock('@/lib/channels/own-number-open', () => ({ ownNumberOpenToEveryone: async () => false }));
vi.mock('next/image', () => ({ default: ({ alt }: { alt: string }) => <span role="img" aria-label={alt} /> }));
vi.mock('@/components/marketing/LiveBotDemo', () => ({ default: () => <p>demo</p> }));

import HomePage from '@/app/(marketing)/page';
import HomeHero from '@/app/(marketing)/HomeHero';
import FaqPage from '@/app/(marketing)/faq/page';
import { LANGUAGE_CATALOG } from '@/lib/bot/languages';
import { fillFlowCopy, getFlowCopy } from '@/lib/bot/flows/flow-localization';

const HEADLINES = [
  'Your shop keeps taking orders on WhatsApp after you close.',
  'Your salon keeps taking bookings on WhatsApp after you close.',
  'Your event keeps selling tickets on WhatsApp while you sleep.',
  'Your restaurant keeps taking table bookings on WhatsApp after you close.',
  'Your church can receive offerings on WhatsApp any day.',
  'Your riders get delivery jobs on WhatsApp when an order is ready.',
  'Your customers choose their language and shop on WhatsApp.',
];
const RIDERS = 5;
const LANGUAGE = 6;

let calm = false;
let onScreen: (visible: boolean) => void;
beforeEach(() => {
  calm = false;
  vi.stubGlobal('IntersectionObserver', class {
    constructor(tell: (entries: { isIntersecting: boolean }[]) => void) { onScreen = (isIntersecting) => tell([{ isIntersecting }]); }
    observe() {} disconnect() {}
  });
  vi.stubGlobal('matchMedia', () => ({ matches: calm }));
  vi.useFakeTimers();
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

const headline = () => screen.getByRole('heading', { level: 1 }).textContent!;
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
const text = () => document.body.textContent!.replace(/\s+/g, ' ');

describe('opening section', () => {
  it.each(HEADLINES.map((h, i) => [i, h] as const))('example %i: "%s"', (start, expected) => {
    render(<HomeHero start={start} />);
    expect(headline()).toBe(expected);
  });

  it('is in the page before any script runs, and only one example is read out', () => {
    render(<HomeHero start={0} />);
    expect(screen.getAllByRole('heading')).toHaveLength(1);
    expect(screen.getByText('Amaka’s Kitchen, closed since 9:00 PM').closest('[aria-hidden="true"]')).toBeNull();
    expect(screen.getByText('Tasha’s Salon, closed since 8:00 PM').closest('[aria-hidden="true"]')).not.toBeNull();
  });

  it('never opens on the riders, whatever number comes up', async () => {
    const seen = new Set<string>();
    for (let i = 0; i < 6; i++) {
      vi.spyOn(Math, 'random').mockReturnValue(i / 6 + 0.01);
      render(await HomePage());
      seen.add(headline());
      cleanup();
    }
    expect([...seen].sort()).toEqual(HEADLINES.filter((_, i) => i !== RIDERS).sort());
  });

  it('"Next example" shows all seven before repeating one', () => {
    render(<HomeHero start={2} />);
    const seen = [headline()];
    for (let i = 0; i < 6; i++) { press('Next example'); seen.push(headline()); }
    expect([...seen].sort()).toEqual([...HEADLINES].sort());
    for (let i = 0; i < 20; i++) { const before = headline(); press('Next example'); expect(headline()).not.toBe(before); }
  });

  it('moves on by itself, and Pause stops it and every moving icon', () => {
    render(<HomeHero start={0} />);
    wait(8500);
    expect(headline()).not.toBe(HEADLINES[0]);
    press('Pause');
    expect(document.documentElement.hasAttribute('data-still')).toBe(true);
    const held = headline();
    wait(60_000);
    expect(headline()).toBe(held);
    press('Play');
    expect(document.documentElement.hasAttribute('data-still')).toBe(false);
    wait(8500);
    expect(headline()).not.toBe(held);
  });

  it('holds still while the mouse is on the chat or the section is off screen', () => {
    render(<HomeHero start={0} />);
    const box = screen.getByTestId('hero-example');
    fireEvent.pointerEnter(box, { pointerType: 'mouse' });
    wait(30_000);
    expect(headline()).toBe(HEADLINES[0]);
    fireEvent.pointerLeave(box);
    act(() => onScreen(false));
    wait(30_000);
    expect(headline()).toBe(HEADLINES[0]);
    act(() => onScreen(true));
    wait(8500);
    expect(headline()).not.toBe(HEADLINES[0]);
  });

  it('does not move at all for people who turn motion off, but they can still step through', () => {
    calm = true;
    render(<HomeHero start={0} />);
    wait(60_000);
    expect(headline()).toBe(HEADLINES[0]);
    expect(screen.queryByRole('button', { name: 'Pause' })).toBeNull();
    press('Next example');
    expect(headline()).not.toBe(HEADLINES[0]);
  });

  it('leaves no paused page behind when the visitor goes to another page', () => {
    const { unmount } = render(<HomeHero start={0} />);
    press('Pause');
    unmount();
    expect(document.documentElement.hasAttribute('data-still')).toBe(false);
  });
});

describe('language example', () => {
  const list = () => screen.getByRole('group', { name: 'Choose Language' });

  it('offers exactly the languages that are switched on in the bot', () => {
    render(<HomeHero start={LANGUAGE} />);
    const live = LANGUAGE_CATALOG.filter((l) => l.certified).map((l) => l.nativeName).sort();
    expect(within(list()).getAllByRole('button').map((b) => b.querySelector('span')!.textContent!.replace(/^\S+ /, '')).sort()).toEqual(live);
  });

  it.each([['pcm', 'Naijá'], ['yo', 'Yorùbá'], ['ig', 'Igbo'], ['ha', 'Hausa'], ['en', 'English']])('%s answers in the bot’s own words', (code, name) => {
    render(<HomeHero start={LANGUAGE} />);
    fireEvent.click(within(list()).getByRole('button', { name: new RegExp(name) }));
    const answer = document.querySelector(`[lang="${code}"]`)!.textContent!.normalize('NFC');
    expect(answer).toContain(fillFlowCopy(code, 'ordering.welcome_categories', { businessName: 'Kemi’s Fabrics', emoji: '🛍️' }).normalize('NFC'));
    expect(answer).toContain(getFlowCopy(code, 'ordering.view_categories').normalize('NFC'));
    expect(within(list()).getAllByRole('button', { pressed: true })).toHaveLength(1);
  });

  it('stays up for longer once someone tries a language', () => {
    render(<HomeHero start={LANGUAGE} />);
    fireEvent.click(within(list()).getByRole('button', { name: /Hausa/ }));
    wait(29_000);
    expect(headline()).toBe(HEADLINES[LANGUAGE]);
    wait(1000);
    expect(headline()).not.toBe(HEADLINES[LANGUAGE]);
  });
});

describe('online store wording waits for waaiio.shop', () => {
  it.each([['', false], ['https://waaiio.shop', true]])('NEXT_PUBLIC_SHOP_URL=%s', async (url, shown) => {
    vi.stubEnv('NEXT_PUBLIC_SHOP_URL', url);
    render(await HomePage());
    expect(/online store|waaiio\.shop/i.test(text())).toBe(shown);
    cleanup();
    render(await FaqPage());
    expect(/online store|waaiio\.shop/i.test(text())).toBe(shown);
  });
});

describe('payment providers (Owner 2026-12-25: only Paystack and Stripe)', () => {
  it.each([['home', HomePage], ['FAQ', FaqPage]] as const)('%s names exactly these two, on the page and to Google', async (_name, Page) => {
    vi.stubEnv('NEXT_PUBLIC_SHOP_URL', 'https://waaiio.shop');
    render(await Page());
    // The text includes the page's data for Google.
    const named = text().match(/Paystack|Stripe|Flutterwave|Square|PayPal/gi)!;
    expect([...new Set(named)].sort()).toEqual(['Paystack', 'Stripe']);
  });
});

describe('home page', () => {
  it('has one main heading, then the day in order', async () => {
    vi.stubEnv('NEXT_PUBLIC_SHOP_URL', 'https://waaiio.shop');
    render(await HomePage());
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual([
      '7:30 am. Last night’s orders are on your dashboard.',
      'Now you. Try the chat.',
      '10:00 am. Someone finds your online store.',
      '12:20 pm. Your rider gets the job on WhatsApp.',
      '3:15 pm. A client books Saturday and pays the deposit.',
      '7:00 pm. Doors open. Scan the ticket and let them in.',
      'How you get paid',
      'Before you start',
      'Try Waaiio with your own business.',
    ]);
  });

  it('says the fee also applies during the trial wherever it offers one', async () => {
    render(await HomePage());
    expect(text().match(/Your first 14 days include most features of our paid plans, Pro and Premium\. Our fee on payments depends on your plan and also applies during the trial\./g)).toHaveLength(2);
  });

  it('gives no prices, fees or limits, which live on the pricing page', async () => {
    render(await HomePage());
    expect(text()).not.toMatch(/\d(\.\d)?%|per month|\/month/);
    expect(screen.getByRole('link', { name: 'See plans and fees' }).getAttribute('href')).toBe('/pricing');
  });

  it.each([['', 0], ['https://waaiio.shop', 1]])('the sample orders add up, and one is from the web only with NEXT_PUBLIC_SHOP_URL=%s', async (url, web) => {
    vi.stubEnv('NEXT_PUBLIC_SHOP_URL', url);
    render(await HomePage());
    const orders = within(screen.getByRole('img', { name: /orders page with sample orders/ }));
    const count = (words: RegExp) => orders.queryAllByText(words).length;
    const tile = (name: string) => orders.getAllByText(name)[0].nextElementSibling!.textContent;
    expect(tile('Total Orders')).toBe(String(count(/^WA-OR-\d+$/)));
    // The real Orders page counts confirmed and processing orders as pending.
    expect(tile('Pending')).toBe(String(count(/^(confirmed|processing)$/)));
    expect(count(/^Web$/)).toBe(web);
  });

  it('every link on the home and FAQ pages goes somewhere real', async () => {
    render(<>{await HomePage()}{await FaqPage()}</>);
    const links = [...new Set(screen.getAllByRole('link', { hidden: true }).map((l) => l.getAttribute('href')!))];
    for (const href of links.filter((h) => h.includes('#'))) expect(document.getElementById(href.split('#')[1]), href).not.toBeNull();
    expect(links.filter((h) => !h.startsWith('#')).sort()).toEqual(['/faq', '/faq#delivery', '/get-started', '/pricing', '/privacy']);
  });
});

describe('FAQ page', () => {
  const search = (value: string) => fireEvent.change(screen.getByRole('searchbox', { name: 'Search the questions' }), { target: { value } });
  const questions = () => [...document.querySelectorAll('details')];

  it('tells Google exactly what the page says', async () => {
    render(await FaqPage());
    const data = JSON.parse(document.querySelector('script[type="application/ld+json"]')!.textContent!);
    expect(data.mainEntity.length).toBeGreaterThan(15);
    expect(data.mainEntity.map((e: { name: string; acceptedAnswer: { text: string } }) => [e.name, e.acceptedAnswer.text]))
      .toEqual(questions().map((d) => [d.querySelector('summary')!.textContent, d.querySelector('p')!.textContent]));
  });

  it('promises no Waaiio riders, city or date', async () => {
    render(await FaqPage());
    expect(screen.getByText('Will Waaiio provide riders?').nextElementSibling!.textContent).toBe('Not yet. Shops arrange their own delivery today.');
    expect(text()).not.toContain('Lagos');
  });

  it('search keeps only matching questions, opens them, and closes them again', async () => {
    render(await FaqPage());
    const all = questions().length;
    expect(questions().some((d) => d.open)).toBe(false);
    search('  Refund ');
    expect(questions().length).toBeGreaterThan(0);
    expect(questions().length).toBeLessThan(all);
    for (const d of questions()) { expect(d.open).toBe(true); expect(d.textContent!.toLowerCase()).toContain('refund'); }
    search('');
    expect(questions()).toHaveLength(all);
    expect(questions().some((d) => d.open)).toBe(false);
  });

  it('says so when nothing matches, with a way to reach the team', async () => {
    render(await FaqPage());
    search('zebra');
    expect(questions()).toHaveLength(0);
    expect(screen.getByRole('status').textContent).toBe('Nothing matches that. Try another word, or message our team on WhatsApp.');
    expect(screen.getByRole('link', { name: 'message our team on WhatsApp' }).getAttribute('href')).toBe('/contact');
  });
});
