// @vitest-environment jsdom
/** The Delivery page (agreed by the Owner 2026-12-25): what shops can do with their own riders today, and no more. */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

vi.mock('@/lib/channels/own-number-open', () => ({ ownNumberOpenToEveryone: async () => false }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => { throw new Error('no database in this test'); } }));

import DeliveryPage from '@/app/(marketing)/delivery/page';
import FaqPage from '@/app/(marketing)/faq/page';
import sitemap from '@/app/sitemap';
import { CUSTOMER_WA, RIDER_WA } from '@/lib/rider-dispatch/whatsapp-copy';

afterEach(cleanup);

const text = () => document.body.textContent!;
/** The answer under a question, wherever it is on the page. */
const answer = (question: string) => screen.getByText(question, { selector: 'summary' }).parentElement!.querySelector('p')!.textContent;
/** The messages in one of the sample chats, in order. */
const messages = (owner: string) => [...screen.getByText(owner).parentElement!.querySelectorAll('div[data-solid]')].map((m) => m.textContent!);
/** What the bot sends, without the stars WhatsApp turns into bold. */
const sent = (words: string) => words.replace(/\*/g, '');

describe('Delivery page', () => {
  it('says whether Waaiio has riders in the Owner’s exact words, the same as the FAQ page', async () => {
    render(<DeliveryPage />);
    expect(answer('Will Waaiio provide riders?')).toBe('Not yet. Shops arrange their own delivery today.');
    cleanup();
    render(await FaqPage());
    expect(answer('Will Waaiio provide riders?')).toBe('Not yet. Shops arrange their own delivery today.');
  });

  it('names no place or time for Waaiio’s own riders, and never sells the service', () => {
    render(<DeliveryPage />);
    expect(text()).not.toMatch(/lagos|abuja|coming soon|waaiio delivery|\bour riders|sign up to ride|launch|\b20\d\d\b/i);
  });

  it('says who can use it, and that it has to be switched on', () => {
    render(<DeliveryPage />);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Send orders to your own riders on WhatsApp.');
    expect(text()).toContain('On Pro and Premium, and in your free trial.');
    expect(answer('How do I set it up?')).toBe('Open Delivery riders in your dashboard. Add each rider and turn on sending them your paid orders. Your rider accepts the invite on WhatsApp, and sends “On duty” when they start work.');
  });

  it('explains the four steps in order', () => {
    render(<DeliveryPage />);
    const steps = [...document.querySelectorAll('#how ol > li')];
    expect(steps.map((s) => s.querySelector('h3')!.textContent)).toEqual(['You mark the order Ready', 'A rider accepts', 'You check the code', 'The customer confirms']);
    expect(steps[0].textContent).toContain('It has to be paid in full first. Your riders who are on duty and free all get the job at once.');
  });

  it('is honest about what Waaiio does not do', () => {
    render(<DeliveryPage />);
    const list = screen.getByRole('heading', { name: 'Good to know' }).nextElementSibling!;
    expect([...list.children].map((x) => x.textContent)).toEqual([
      'Waaiio doesn’t check ID for your own riders. Add people you trust',
      'The rider who accepts sees the customer’s first name, phone number and address. That message stays in their WhatsApp',
      'You agree pay with your riders. Waaiio doesn’t pay them',
      'If nobody accepts, your dashboard says so. Send it again, choose a rider, or take it yourself',
      'Customers can ask where their order is and get a text update. There’s no live map',
    ]);
    expect(answer('Can customers pay on delivery?')).toBe('Orders sent to riders through Waaiio must be paid first.');
  });

  it('shows the messages the bot really sends, with one order and one code throughout', () => {
    render(<DeliveryPage />);
    const shop = 'Amaka’s Kitchen';
    const order = 'WA-OR-3629';
    const [offer, accepted] = messages(`Tunde, a rider for ${shop}`);
    expect(offer).toBe(`${sent(RIDER_WA.offer({ shop, pickupArea: 'Yaba', dropoffArea: 'Surulere', items: 3, ref: order, ready: RIDER_WA.readyNow }))}8:40 PMAcceptCan't take it`);
    expect(accepted).toBe('Accept8:41 PM');
    const rider = messages('Tunde, your rider');
    expect(rider).toEqual([
      `${sent(RIDER_WA.pickedUp(order))}8:52 PMDelivered`, 'Delivered9:10 PM', `${sent(RIDER_WA.askCode(order))}9:10 PM`, '40719:11 PM', `${sent(RIDER_WA.delivered(order))}9:11 PM`,
    ]);
    const customer = messages('Dami, your customer');
    expect(customer).toEqual([
      `${sent(CUSTOMER_WA.onTheWay(order, shop, 'Tunde', '4071'))}8:52 PMTrackAll good 👍`, 'Track9:00 PM',
      `${sent(CUSTOMER_WA.trackPickedUp(order, 8))}9:00 PM`, `${sent(CUSTOMER_WA.delivered(order, shop))}9:11 PM`,
    ]);
    expect(text()).not.toContain('*');
  });

  it('shows the bot’s bold words in bold', () => {
    render(<DeliveryPage />);
    expect(screen.getByText('New delivery job — Amaka’s Kitchen').tagName).toBe('B');
    expect(screen.getAllByText('4071').some((x) => x.tagName === 'B')).toBe(true);
  });

  it('every link goes somewhere real', () => {
    render(<DeliveryPage />);
    const links = [...new Set(screen.getAllByRole('link').map((l) => l.getAttribute('href')!))].sort();
    expect(links).toEqual(['#how', '/faq', '/get-started']);
    expect(document.getElementById('how')).not.toBeNull();
  });

  it('is in the sitemap', async () => {
    expect((await sitemap()).map((p) => new URL(p.url).pathname)).toContain('/delivery');
  });
});
