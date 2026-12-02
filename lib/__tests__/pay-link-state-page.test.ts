/** Wording and layout of a pay link that does not open. The real page, every state. */
import { describe, expect, it } from 'vitest';
import { payLinkStatePage } from '@/lib/payments/pay-link-state-page';
import type { PayLinkState, PayLinkThing } from '@/lib/payments/pay-link-state';

const THINGS: PayLinkThing[] = ['order', 'booking', 'ticket', 'stay', 'invoice'];

const EXPECTED: [PayLinkState, string, string][] = [
  [{ state: 'already_paid' }, 'This link has been paid',
    "Please don't pay again. If your confirmation hasn't arrived, contact Ace Bar."],
  ...THINGS.map((thing): [PayLinkState, string, string] => [{ state: 'paid_another_way', thing }, `This ${thing} has already been paid`,
    "It was paid another way, so this link no longer opens. Please don't pay again. If you paid here too, contact Ace Bar."]),
  [{ state: 'timed_out' }, 'This payment link has timed out',
    "The time to pay for this order ran out. If you've already paid, please don't pay again and contact Ace Bar. If not, you can order again in your WhatsApp chat."],
  [{ state: 'stripe_timed_out' }, 'This payment link has timed out',
    "If you've already paid, please don't pay again. Contact Ace Bar for help or a new link."],
  ...THINGS.map((thing): [PayLinkState, string, string] => [{ state: 'closed', thing }, `This ${thing} is closed`,
    "This link no longer opens. If you've already paid, please don't pay again and contact Ace Bar."]),
  [{ state: 'refunded' }, 'This payment was refunded', 'If you have a question, contact Ace Bar.'],
];

const render = (state: PayLinkState, businessName = 'Ace Bar', whiteLabel = false) =>
  payLinkStatePage({ state, businessName, whiteLabel }).text();
const text = (html: string) => html.replace(/<[^>]+>/g, '').replace(/&#039;/g, "'").replace(/&amp;/g, '&');

function contrast(a: string, b: string): number {
  const light = (hex: string) => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map(c => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
    .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
  const [hi, lo] = [light(a), light(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

describe.each(EXPECTED)('%o', (state, heading, body) => {
  it('says exactly the listed words', async () => {
    const html = await render(state);
    expect(text(/<h1>(.*?)<\/h1>/.exec(html)![1])).toBe(heading);
    expect(text(/<p>(.*?)<\/p>/.exec(html)![1])).toBe(body);
    expect(text(/<title>(.*?)<\/title>/.exec(html)![1])).toBe(heading);
    expect(text(html.replace(/<head>.*<\/head>/, ''))).toBe(`${heading}${body}Powered by Waaiio`);
  });

  it('never says whether money was taken or who holds it, and has nothing to press', async () => {
    const html = await render(state);
    expect(text(html)).not.toMatch(/not (been )?charged|no money|we have|we received|we've received|your money|will be refunded/i);
    expect(html).not.toMatch(/<a[\s>]|<button|<form|<script|href/i);
    expect(text(html.replace(/<head>.*<\/head>/, ''))).not.toMatch(/[*{}]/);
  });
});

describe('layout', () => {
  it('has a language, one heading, a main area and a mobile width', async () => {
    const html = await render({ state: 'refunded' });
    expect(html).toContain('<html lang="en">');
    expect(html).toContain('content="width=device-width,initial-scale=1"');
    expect(html.match(/<h1>/g)).toHaveLength(1);
    expect(html.match(/<main>/g)).toHaveLength(1);
    expect(html).toMatch(/main\{max-width:24rem;width:100%;overflow-wrap:anywhere\}/);
  });

  it('every text colour has at least 4.5:1 contrast', async () => {
    const html = await render({ state: 'refunded' });
    const background = /background:(#[0-9a-f]{6})/.exec(html)![1];
    const colours = [...html.matchAll(/[{;]color:(#[0-9a-f]{6})/g)].map(m => m[1]);
    expect(colours).toHaveLength(3);
    for (const colour of colours) expect(contrast(colour, background)).toBeGreaterThanOrEqual(4.5);
  });

  it('a business name cannot add markup or a placeholder', async () => {
    const html = await render({ state: 'refunded' }, '</strong><script>x</script>{biz}$&');
    expect(html).not.toContain('<script');
    expect(html).toContain('<strong>&lt;/strong&gt;&lt;script&gt;x&lt;/script&gt;{biz}$&amp;</strong>');
  });
});
