// @vitest-environment jsdom
/**
 * The practice chat on the home and Delivery pages (agreed by the Owner 2026-12-25). It replaces the demo from #460 and
 * keeps that demo's promises: it waits for the visitor, every button answers, it remembers what was chosen, nothing is
 * "confirmed" before the pretend payment, and nothing leaves the page. Its words are checked against the real bot.
 */
import React from 'react';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';

vi.mock('next/image', () => ({ default: ({ alt, src }: { alt: string; src: string }) => <span role="img" aria-label={alt} data-src={src} /> }));

import PracticeChat from '@/components/marketing/PracticeChat';
import { PRACTICE_CHATS, type Bubble, type Choice, type PracticeId, type Vars } from '@/components/marketing/practice-chats';
import { getFlowCopy } from '@/lib/bot/flows/flow-localization';
import { getCategoryLabels, entityTitle } from '@/lib/categoryConfig';
import { CUSTOMER_WA } from '@/lib/rider-dispatch/whatsapp-copy';

let calm = false;
beforeEach(() => {
  calm = false;
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 25, 9, 0));
  vi.stubGlobal('matchMedia', () => ({ matches: calm }));
  vi.stubGlobal('fetch', vi.fn());
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});
afterEach(() => { expect(fetch).not.toHaveBeenCalled(); cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const open = (start: PracticeId = 'order') => render(<PracticeChat chats={PRACTICE_CHATS} start={start} />);
const settle = () => act(async () => { await vi.runAllTimersAsync(); });
const log = () => screen.getByRole('log');
const chat = () => log().textContent!;
/** The last button with this name that can still be pressed. */
const button = (name: string, where: HTMLElement = log()) => within(where).getAllByRole<HTMLButtonElement>('button', { name }).filter((b) => !b.disabled).at(-1)!;
const press = async (name: string) => { fireEvent.click(button(name)); await settle(); };
/** The rows of the open list, and its Send button. The bar to type in has a Send of its own. */
const sheet = () => within(screen.getByRole('dialog'));
const row = (name: RegExp) => sheet().getByRole<HTMLButtonElement>('radio', { name });
const sendRow = () => sheet().getByRole<HTMLButtonElement>('button', { name: /^Send/ });
const ticked = () => sheet().queryAllByRole('radio', { checked: true }).map((r) => r.textContent);
/** Opens the list in the last message, ticks a row and sends it. */
const pick = async (list: string, name: RegExp) => {
  fireEvent.click(button(list));
  fireEvent.click(row(name));
  fireEvent.click(sendRow());
  await settle();
};
const write = async (words: string) => {
  fireEvent.change(screen.getByLabelText('Type a message'), { target: { value: words } });
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  await settle();
};
/** The shop's side: each line's title and words. */
const shop = () => [...screen.getByText('What the owner sees').parentElement!.nextElementSibling!.children].map((line) => [line.children[0].textContent, line.children[1].textContent]);
const steps = Object.entries(PRACTICE_CHATS).flatMap(([id, c]) => Object.entries(c.steps).map(([step, bubbles]) => ({ id: id as PracticeId, step, bubbles })));
const choices = (b: Bubble): Choice[] => [...(b.buttons ?? []), ...(b.list?.rows ?? []), ...(b.skip ? [b.skip] : [])];

describe('trying the chat', () => {
  it('opens with the shop’s welcome and waits for the visitor', async () => {
    open();
    expect(chat()).toContain('Welcome to Fresh Kitchen! 🛍️ Browse our products and place an order.');
    const before = chat();
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(chat()).toBe(before);
    expect(screen.getAllByRole('button', { pressed: true }).map((b) => b.textContent)).toEqual(['Order food']);
    expect(screen.getByRole('group', { name: 'Pick an example' }).textContent).toBe('Order foodGet a deliveryBook a salonBuy a ticket');
  });

  it('takes a food order from the menu to the receipt, and shows the shop’s side as it happens', async () => {
    open();
    expect(shop()).toEqual([['New chat', 'A customer opened your shop link.'], ['Order placed', 'Waiting'], ['Payment received', 'Waiting'], ['Your turn', 'Waiting']]);
    await pick('View Options', /^Place an Order$/);
    await pick('Browse', /^Fried Rice/);
    await press('2');
    expect(chat()).toContain('✅ Fried Rice x2 added!\n\n🛒 Cart: 1 item — ₦5,600');
    await pick('View Options', /Total: ₦5,600/);
    await press('🏪 Pickup');
    expect(chat()).toContain('• Fried Rice x2 — ₦5,600');
    await press('I Accept & Confirm');
    expect(chat()).toContain('practice link, nothing is charged');
    expect(chat()).not.toContain('Order Confirmed!');
    expect(shop()[1]).toEqual(['Order placed', '2 x Fried Rice, for pickup.']);
    expect(shop()[2]).toEqual(['Payment received', 'Waiting']);
    await press("I've Paid");
    expect(chat()).toContain('✅ Order Confirmed!\n🏢 Fresh Kitchen\n📋 Order DEMO-8134\n💰 Amount: ₦5,600');
    expect(chat()).toContain('receipt-DEMO-8134.pdf');
    expect(shop().map(([, words]) => words)).not.toContain('Waiting');
    expect(chat()).not.toMatch(/[{}*_[\]]/);
  });

  it('keeps the service, staff member, day and time of a booking, and asks for the deposit first', async () => {
    open('book');
    await pick('View Options', /^Our Services$/);
    await pick('Choose', /^Pedicure\$45 • 1hr$/);
    await press('Tomorrow (Sat)');
    await press('Renee');
    expect(chat()).toContain('Pick a time on Saturday, Dec 26:');
    await pick('Choose Time', /^4:15 PM$/);
    expect(chat()).toContain('💇 Bella’s Salon\n📌 Pedicure\n👤 With: Renee\n📅 Saturday, December 26, 2026\n🕐 4:15 PM\n💰 Total: $45 (Deposit: $10)');
    await press('I Accept & Confirm');
    expect(chat()).toContain('💳 Deposit: $10');
    expect(chat()).not.toContain('Appointment Confirmed!');
    await press("I've Paid");
    expect(chat()).toContain('✅ Appointment Confirmed!');
    expect(chat()).toContain('💳 Remaining balance: $35');
    expect(shop()).toEqual([
      ['New chat', 'A customer scanned the QR code on your door.'], ['Booking started', 'Pedicure, Saturday, Dec 26 at 4:15 PM.'],
      ['Deposit paid', '$10 received. The slot is now taken in your calendar.'], ['Reminder set', 'We message the customer before the visit.'],
    ]);
  });

  it('sells tickets and shows every one of them after the payment', async () => {
    open('ticket');
    await pick('View Events', /^Rooftop Highlife Night/);
    await press('4 tickets');
    expect(chat()).toContain('🎟️ 4 tickets\n💰 Total: ₦60,000');
    await press('I Accept & Confirm');
    expect(within(log()).queryAllByRole('img', { name: /ticket/i })).toHaveLength(0);
    await press("I've Paid");
    expect(chat()).toContain('✅ Ticket Confirmed!');
    expect(chat()).toContain('Your 4 tickets for Rooftop Highlife Night');
    fireEvent.click(button('See your tickets full size'));
    const all = screen.getByRole('dialog', { name: 'Your tickets' });
    const pictures = within(all).getAllByRole('img').map((i) => i.dataset.src!);
    expect(pictures).toEqual([1, 2, 3, 4].map((n) => `/marketing/sample-ticket-${n}of4.webp`));
    fireEvent.click(within(all).getByRole('button', { name: 'Close' }));
    expect((all as HTMLDialogElement).open).toBe(false);
  });

  it('follows a delivery from a typed address to the door', async () => {
    open('delivery');
    await pick('Choose Zone', /^Surulere₦1,500$/);
    await write('4 Palm Close');
    expect(chat()).toContain('📍 Your delivery address:\n\n4 Palm Close\n\nIs this correct?');
    await press('Yes, correct');
    expect(chat()).toContain('🚚 Surulere: ₦1,500\n\n💰 Total: ₦4,000');
    await press('I Accept & Confirm');
    await press("I've Paid");
    await press('Skip ahead: a rider takes the job');
    await press('Skip ahead: the food is picked up');
    expect(chat()).toContain('Your delivery code is 4071.');
    await press('Track');
    expect(chat()).toContain('picked up 10 minutes ago, on its way.');
    await press('Skip ahead: Tunde is at the door');
    expect(chat()).toContain('has been delivered. Enjoy!');
    expect(shop().map(([title]) => title)).toEqual(['Paid order comes in', 'You tap Ready', 'Tunde takes it', 'Delivered']);
    expect(shop()[0][1]).toBe('Jollof Rice, for delivery to Surulere.');
  });

  it('shows the shop nothing before it has happened: no paid order before the payment, no delivery on the way', async () => {
    open('delivery');
    const told = () => shop().filter(([, words]) => words !== 'Waiting').map(([title]) => title);
    await pick('Choose Zone', /^Yaba/);
    await write('4 Palm Close');
    await press('Yes, correct');
    await press('I Accept & Confirm');
    expect(told()).toEqual([]);
    await press("I've Paid");
    expect(told()).toEqual(['Paid order comes in', 'You tap Ready']);
    await press('Skip ahead: a rider takes the job');
    await press('Skip ahead: the food is picked up');
    expect(told()).toEqual(['Paid order comes in', 'You tap Ready', 'Tunde takes it']);
    await press('Skip ahead: Tunde is at the door');
    expect(told()).toHaveLength(4);
  });

  it('does not take “back” for an address, and knows the curly apostrophe phones type', async () => {
    open('delivery');
    await pick('Choose Zone', /^Yaba/);
    await write('Back');
    expect(chat()).toContain('Going back works in the real chat. Here, use “Start again” above the chat.');
    expect(chat()).not.toContain('Is this correct?');
    await write('4 Palm Close');
    await press('Yes, correct');
    await press('I Accept & Confirm');
    await write('I’ve paid');
    expect(chat()).toContain('✅ Order Confirmed!');
  });

  it('can change the address, and types one for people who would rather tap', async () => {
    open('delivery');
    await pick('Choose Zone', /^Yaba/);
    await press('Type it for me: 12 Example Street');
    await press('Change address');
    await write('9 *Star* {total} Road');
    expect(chat()).toContain('9 Star {total} Road');
    expect(chat()).toContain('12 Example Street');
  });

  it('keeps what visitors type out of analytics', () => {
    open('delivery');
    expect(log().closest('.ph-no-capture')).toBeTruthy();
    expect(screen.getByLabelText('Type a message').closest('.ph-no-capture')).toBeTruthy();
  });

  it('understands typed choices, but never lets a later one skip ahead', async () => {
    open();
    await write("I've Paid");
    expect(chat()).toContain('This practice chat only knows the choices in the last message.');
    expect(chat()).not.toContain('Confirmed!');
    await write('place an order');
    await write('jollof');
    await write('3');
    expect(chat()).toContain('✅ Jollof Rice x3 added!');
    expect(chat()).toContain('₦7,500');
    expect(chat()).not.toContain('only knows the choices');
  });

  it('answers every button, even the ones this shorter chat leaves out', async () => {
    open();
    await write('place an order'); await write('jollof'); await write('1'); await write('checkout');
    await press('🚚 Delivery');
    expect(chat()).toContain('To follow a delivery, choose “Get a delivery” above the chat.');
    await press('🏪 Pickup');
    await press('Edit Order');
    await press('Add Items');
    expect(chat().split('This practice chat is shorter').length - 1).toBe(1);
    await press('I Accept & Confirm');
    await press('Cancel');
    expect(chat()).toContain('❌ Cancelled.\n👉 Send Hi to start over.');
    expect(shop()[1]).toEqual(['Order placed', 'Waiting']);
    await write('hi');
    expect(chat()).not.toContain('Cancelled');
    expect(button('View Options')).toBeTruthy();
  });

  it('does not undo a payment when someone types cancel afterwards', async () => {
    open('ticket');
    await pick('View Events', /^Rooftop Highlife Night/);
    await press('2 tickets');
    await press('I Accept & Confirm');
    await press("I've Paid");
    const paid = shop();
    for (const word of ['cancel', 'exit']) {
      await write(word);
      expect(chat()).not.toContain('Cancelled');
      expect(chat()).toContain('This practice chat only knows the choices in the last message.');
      expect(document.body.innerHTML).not.toContain('NaN');
      expect(shop()).toEqual(paid);
    }
    fireEvent.click(button('See your tickets full size'));
    expect(within(screen.getByRole('dialog', { name: 'Your tickets' })).getAllByRole('img')).toHaveLength(2);
    await write('hi');
    expect(chat()).not.toContain('Ticket Confirmed!');
  });

  it('can be cancelled by typing at any point before paying', async () => {
    open('delivery');
    await pick('Choose Zone', /^Yaba/);
    await write('Cancel');
    expect(chat()).toContain('❌ Cancelled.\n👉 Send Hi to start over.');
    expect(shop().every(([, words], i) => i === 0 || words === 'Waiting')).toBe(true);
  });

  it('forgets everything, and drops answers still on their way, when starting again or changing example', async () => {
    open();
    await pick('View Options', /Place an Order/);
    fireEvent.click(button('Browse'));
    fireEvent.click(row(/^Jollof Rice/));
    fireEvent.click(sendRow());
    fireEvent.click(screen.getByRole('button', { name: 'Book a salon' }));
    await settle();
    expect(chat()).toContain('Welcome to Bella’s Salon!');
    expect(chat()).not.toContain('Jollof');
    await pick('View Options', /Our Services/);
    fireEvent.click(screen.getByRole('button', { name: 'Start again' }));
    await settle();
    expect(chat()).not.toContain('What would you like to book?');
    expect(shop().slice(1).every(([, words]) => words === 'Waiting')).toBe(true);
  });

  it('works like WhatsApp’s own list: a tap only ticks a row, and Send is what answers', async () => {
    open();
    await pick('View Options', /^Place an Order$/);
    fireEvent.click(button('Browse'));
    const before = chat();
    expect(screen.getByRole('dialog', { name: 'Browse' })).toBeTruthy();
    expect(sheet().getByText('Browse')).toBeTruthy();
    expect(sheet().queryByText('Our Catalog')).toBeNull();
    expect(ticked()).toEqual([]);
    expect(sendRow().disabled).toBe(true);
    expect(sheet().getByText('Tap an item to select it')).toBeTruthy();
    fireEvent.click(sendRow());
    await settle();
    expect(chat()).toBe(before);

    fireEvent.click(row(/^Jollof Rice/));
    await settle();
    expect(ticked()).toEqual(['Jollof Rice₦2,500']);
    expect(chat()).toBe(before);
    expect(sheet().queryByText('Tap an item to select it')).toBeNull();
    expect(sendRow().disabled).toBe(false);
    expect(sendRow().textContent).toBe('Send');
    expect(sendRow().getAttribute('aria-label')).toBe('Send Jollof Rice');

    fireEvent.click(row(/^Fried Rice/));
    await settle();
    expect(ticked()).toEqual(['Fried Rice₦2,800']);
    expect(chat()).toBe(before);

    fireEvent.click(sendRow());
    await settle();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(chat().slice(before.length)).toContain('Fried Rice — ₦2,800');
    expect(chat()).not.toContain('Jollof');
  });

  it('sends nothing when the list is closed with a row ticked, and opens with no tick next time', async () => {
    open();
    const before = chat();
    const ways = [
      () => fireEvent.click(sheet().getByRole('button', { name: 'Close' })),
      () => fireEvent.keyDown(document.activeElement!, { key: 'Escape' }),
      () => fireEvent.click(screen.getByRole('dialog').previousElementSibling!),
    ];
    for (const close of ways) {
      fireEvent.click(button('View Options'));
      expect(ticked()).toEqual([]);
      expect(sendRow().disabled).toBe(true);
      fireEvent.click(row(/^Place an Order$/));
      expect(ticked()).toEqual(['Place an Order']);
      close();
      await settle();
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(chat()).toBe(before);
    }
  });

  it('still answers a reply button on the first press, with no list and no Send', async () => {
    open('ticket');
    await pick('View Events', /^Rooftop Highlife Night/);
    fireEvent.click(button('2 tickets'));
    expect(screen.queryByRole('dialog')).toBeNull();
    await settle();
    expect(chat()).toContain('🎟️ 2 tickets\n💰 Total: ₦30,000');
  });

  it('works with a keyboard: the list keeps the focus, Escape closes it, and the next choice is ready', async () => {
    open();
    const opener = button('View Options');
    opener.focus();
    fireEvent.click(opener);
    expect(screen.getByRole('dialog', { name: 'View Options', description: 'Tap an item to select it' })).toBeTruthy();
    const only = row(/^Place an Order$/);
    const close = sheet().getByRole('button', { name: 'Close' });
    expect(document.activeElement).toBe(only);
    // Send is switched off, so the row is the last stop.
    fireEvent.keyDown(only, { key: 'Tab' });
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(close, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(only);
    fireEvent.keyDown(only, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(opener);
    fireEvent.click(opener);
    fireEvent.click(row(/^Place an Order$/));
    // Now Send is the last stop.
    sendRow().focus();
    fireEvent.keyDown(sendRow(), { key: 'Tab' });
    expect(document.activeElement).toBe(sheet().getByRole('button', { name: 'Close' }));
    fireEvent.keyDown(document.activeElement!, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(sendRow());
    fireEvent.click(sendRow());
    expect(document.activeElement).toBe(log());
    await settle();
    expect(document.activeElement).toBe(button('Browse'));
  });

  it('moves the tick with the arrow keys, and gives the Tab key one stop for the rows', async () => {
    open('book');
    await pick('View Options', /^Our Services$/);
    fireEvent.click(button('Choose'));
    const [manicure, pedicure] = [row(/^Manicure/), row(/^Pedicure/)];
    const stops = () => sheet().getAllByRole('radio').filter((r) => r.tabIndex === 0).map((r) => r.textContent);
    expect(document.activeElement).toBe(manicure);
    expect(stops()).toEqual([manicure.textContent]);
    const before = chat();
    for (const [key, to] of [['ArrowDown', pedicure], ['ArrowDown', manicure], ['ArrowUp', pedicure], ['ArrowRight', manicure], ['ArrowLeft', pedicure]] as const) {
      fireEvent.keyDown(document.activeElement!, { key });
      expect(document.activeElement).toBe(to);
      expect(ticked()).toEqual([to.textContent]);
      expect(stops()).toEqual([to.textContent]);
    }
    await settle();
    expect(chat()).toBe(before);
  });

  it('does not make people who turn motion off wait for the typing dots', async () => {
    calm = true;
    open('delivery');
    fireEvent.click(button('Choose Zone'));
    fireEvent.click(row(/^Yaba/));
    fireEvent.click(sendRow());
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(chat()).toContain('Please type your delivery address');
    const css = readFileSync('components/marketing/PracticeChat.module.css', 'utf8');
    expect(css.slice(css.indexOf('prefers-reduced-motion'))).toMatch(/\.typing i, \.sheet \{ animation: none; \}/);
  });

  it('says it is only practice, and which plans the paid extras need', () => {
    open();
    expect(document.body.textContent).toContain('This is a practice chat with made-up businesses. Nothing is sent, booked or charged. Sending orders to your own riders needs Pro or Premium, and choosing a staff member needs Premium. The free trial has both.');
  });
});

describe('what the chat says', () => {
  it('has no dead end: every choice leads to a step that exists, and every step can be reached', () => {
    for (const { id, step, bubbles } of steps) for (const b of bubbles) for (const to of [...choices(b).map((c) => c.to), b.ask?.to]) {
      if (to) expect(PRACTICE_CHATS[id].steps, `${id}.${step} leads to ${to}`).toHaveProperty(to);
    }
    for (const [id, { steps: all }] of Object.entries(PRACTICE_CHATS)) {
      const seen = new Set(['start']);
      for (const step of seen) for (const b of all[step]) for (const to of [...choices(b).map((c) => c.to), b.ask?.to]) if (to) seen.add(to);
      expect([...seen].sort(), id).toEqual(Object.keys(all).sort());
    }
  });

  it('never shows a blank it could not fill in, whatever is chosen', () => {
    const fill = (text: string, vars: Vars) => text.replace(/\{(\w+)\}/g, (blank, name) => vars[name] ?? blank);
    const day = { tomorrow: 'x', tomorrowDay: 'x', tomorrowInFull: 'x' };
    let checked = 0;
    for (const [id, { steps: all }] of Object.entries(PRACTICE_CHATS)) {
      const seen = new Set<string>();
      const walk = (step: string, vars: Vars) => {
        const key = step + JSON.stringify(vars);
        if (seen.has(key)) return;
        seen.add(key);
        for (const b of all[step]) {
          const words = [b.head, b.body, b.foot, b.tickets, b.receipt, ...choices(b).flatMap((c) => [c.label, c.note])].join(' ');
          expect(fill(words, { ...day, ...vars }), `${id}.${step}`).not.toMatch(/\{\w+\}/);
          checked++;
          for (const c of choices(b)) if (c.to) walk(c.to, c.to === 'start' || c.to === 'cancelled' ? {} : { ...vars, ...Object.fromEntries(Object.entries(c.set ?? {}).map(([k, v]) => [k, fill(v, { ...day, ...vars })])) });
          if (b.ask) walk(b.ask.to, { ...vars, [b.ask.name]: b.ask.example });
        }
      };
      walk('start', {});
    }
    expect(checked).toBeGreaterThan(100);
  });

  // Lines the bot puts together inside a flow, so there is no copy to import. If one changes, change the chat with it.
  // Each is looked for in the chat (or chats) it belongs to.
  it.each<[chats: string, file: string, inTheBot: string, inTheChat: string]>([
    ['order', 'bot/flows/ordering.flow.ts', '`*${productName}*${variantInfo} — ${formatCurrency(d.current_product_price as number, cc)}`', '*{item}* — {price}'],
    ['order', 'bot/flows/ordering.flow.ts', '`✅ *${cartItem.name}*${variantInfo} x${cartItem.quantity} added!\\n\\n🛒 Cart: ${cart.length} item${cart.length !== 1 ? \'s\' : \'\'} — *${formatCurrency(total, cc)}*`', '✅ *{item}* x{count} added!\n\n🛒 Cart: 1 item — *{total}*'],
    ['delivery', 'bot/flows/ordering.flow.ts', '`✅ *${cartItem.name}*${variantInfo} x${cartItem.quantity} added!\\n\\n🛒 Cart: ${cart.length} item${cart.length !== 1 ? \'s\' : \'\'} — *${formatCurrency(total, cc)}*`', '✅ *Jollof Rice* x1 added!\n\n🛒 Cart: 1 item — *₦2,500*'],
    ['delivery', 'bot/flows/ordering.flow.ts', '`📍 Your delivery address:\\n\\n*${address}*\\n\\nIs this correct?`', '📍 Your delivery address:\n\n*{address}*\n\nIs this correct?'],
    ['order', 'bot/flows/ordering.flow.ts', '`• ${label} x${item.quantity} — ${formatCurrency(itemTotal, cc)}`', '• {item} x{count} — {total}'],
    ['delivery', 'bot/flows/ordering.flow.ts', '`• ${label} x${item.quantity} — ${formatCurrency(itemTotal, cc)}`', '• Jollof Rice x1 — ₦2,500'],
    ['order delivery', 'bot/flows/ordering.flow.ts', '`💰 *Total: ${formatCurrency(total, cc)}*`', '💰 *Total: {total}*'],
    ['order delivery', 'bot/flows/ordering.flow.ts', '`👤 ${name}`', '👤 Ngozi Bello'],
    ['delivery', 'bot/flows/ordering.flow.ts', '`📍 ${d.delivery_address}`', '📍 {address}'],
    ['delivery', 'bot/flows/ordering.flow.ts', '`🚚 ${zoneName}: ${', '🚚 {zone}: {fee}'],
    ['order', 'bot/flows/ordering.flow.ts', '`🏪 Pickup`', '🏪 Pickup'],
    ['order delivery', 'bot/flows/shared/templates.ts', '`🛒 ${opts.businessName}`,\n    `🔑 ${getFlowCopy(l, \'confirm.lbl_ref\')} *${opts.referenceCode}*`', `🛒 Fresh Kitchen\n🔑 ${getFlowCopy('en', 'confirm.lbl_ref')} *DEMO-`],
    ['order delivery', 'bot/flows/shared/templates.ts', '`💰 *${getFlowCopy(l, \'confirm.lbl_total\')} ${formatCurrency(opts.totalAmount, cc)}*`', `💰 *${getFlowCopy('en', 'confirm.lbl_total')} {total}*`],
    ['book', 'bot/flows/scheduling.flow.ts', '`What would you like to ${labels.actionVerb.toLowerCase()}?`', 'What would you like to book?'],
    ['book', 'bot/flows/scheduling.flow.ts', '` • ${s.duration_minutes}min`', '$35 • 45min'],
    ['book', 'bot/flows/scheduling.flow.ts', '` • ${Math.floor(s.duration_minutes / 60)}hr', '$45 • 1hr'],
    ['book', 'bot/flows/scheduling.flow.ts', '`Tomorrow (${dayLabel})`', 'Tomorrow ({tomorrowDay})'],
    ['book', 'bot/flows/scheduling.flow.ts', '`Pick a${prefLabel} time on ${dateLabel}:`', 'Pick a time on {date}:'],
    ['book', 'bot/flows/scheduling.flow.ts', '`📋 *${entityTitle(labels)} Summary*`', `📋 *${entityTitle(getCategoryLabels('salon'))} Summary*`],
    ['book', 'bot/flows/scheduling.flow.ts', '`${labels.confirmationEmoji} ${ctx.business?.name || \'Business\'}`', '💇 Bella’s Salon'],
    ['book', 'bot/flows/scheduling.flow.ts', '`📌 ${d.service_name as string}`', '📌 {service}'],
    ['book', 'bot/flows/scheduling.flow.ts', '`👤 With: ${d.staff_name as string}`', '👤 With: Amaka'],
    ['book', 'bot/flows/scheduling.flow.ts', '`📅 ${dateLabel}`', '📅 {fullDate}'],
    ['book', 'bot/flows/scheduling.flow.ts', '`🕐 ${formatTime(d.time as string, confirmUse12hr)}`', '🕐 {time}'],
    ['book', 'bot/flows/scheduling.flow.ts', '`💰 Total: ${formatCurrency(servicePrice, cc)} (Deposit: ${formatCurrency(deposit, cc)})`', '💰 Total: {price} (Deposit: $10)'],
    ['book', 'bot/flows/scheduling.flow.ts', '`🔑 Ref: *${booking.reference_code}*`', '🔑 Ref: *DEMO-4291*'],
    ['book', 'bot/flows/scheduling.flow.ts', '`💳 *${isPrepay || tablePaysInFull(tableOffer(d)) ? \'Payment\' : \'Deposit\'}: ${formatCurrency(totalDeposit, ', '💳 *Deposit: $10*'],
    ['ticket', 'bot/flows/ticketing.flow.ts', '`🎟️ Events at ${ctx.business.name}:\\n\\nType *cancel* to exit.`', '🎟️ Events at Palmwine Social:\n\nType *cancel* to exit.'],
    ['ticket', 'bot/flows/ticketing.flow.ts', '`${dateLabel} • ${pricePrefix}${formatCurrency(displayPrice, cc)} • ${available} left`', '15 May • ₦15,000 • 180 left'],
    ['ticket', 'bot/flows/ticketing.flow.ts', '`🎟️ *${d.event_name}*`', '🎟️ *Rooftop Highlife Night*'],
    ['ticket', 'bot/flows/ticketing.flow.ts', '`📅 ${new Date((d.event_date as string) + \'T00:00\').toLocaleDateString(getLocale((ctx.business?.country_code || \'NG\') as CountryCode), { weekday: \'long\', day: \'numeric\', month: \'long\' })}`', '📅 Saturday, 15 May'],
    ['ticket', 'bot/flows/ticketing.flow.ts', '`📍 ${d.event_venue}`', '📍 The Terrace, Lagos'],
    ['ticket', 'bot/flows/ticketing.flow.ts', ' per ticket`', '💰 ₦15,000 per ticket'],
    ['ticket', 'bot/flows/ticketing.flow.ts', '`🎫 ${available} tickets available`', '🎫 180 tickets available'],
    ['ticket', 'bot/flows/ticketing.flow.ts', '`How many tickets? (max ${maxShow})`', 'How many tickets? (max 10)'],
    ['ticket', 'bot/flows/ticketing.flow.ts', '`🎪 ${d.event_name}`', '🎪 Rooftop Highlife Night'],
    ['ticket', 'bot/flows/ticketing.flow.ts', '`🎟️ ${d.ticket_quantity} ticket${(d.ticket_quantity as number) > 1 ? \'s\' : \'\'}`,\n          `💰 Total: ${formatCurrency(total, cc)}`', '🎟️ {tickets}\n💰 Total: {total}'],
    ['ticket', 'bot/flows/ticketing.flow.ts', '\\n\\n🎟️ ${d.event_name}\\n📅 ${dateLabel}\\n🎟️ ${qty} ticket${qty > 1 ? \'s\' : \'\'}\\n💰 ${formatCurrency(total, cc)}\\n🔑 Ref: *${booking.reference_code}*\\n\\n💳 ', '\n\n🎟️ Rooftop Highlife Night\n📅 Saturday, 15 May\n🎟️ {tickets}\n💰 {total}\n🔑 Ref: *SAMPLE-6720*\n\n💳 '],
    ['order delivery book ticket', 'payments/send-confirmation.ts', '`🏢 ${businessName}`', '🏢 '],
    ['order delivery', 'payments/send-confirmation.ts', '`📋 ${serviceName}`', '📋 Order DEMO-'],
    ['order delivery book ticket', 'payments/send-confirmation.ts', '`💰 ${copy(\'confirm.lbl_amount\')} ${formatCurrency(payment.amount, countryCode)}`', `💰 ${getFlowCopy('en', 'confirm.lbl_amount')} `],
    ['order delivery book ticket', 'payments/send-confirmation.ts', '`🔑 ${copy(\'confirm.lbl_ref\')} *${referenceCode}*`', `🔑 ${getFlowCopy('en', 'confirm.lbl_ref')} *`],
    ['book', 'payments/send-confirmation.ts', '`💳 ${copy(\'confirm.lbl_remaining_balance\')} *${formatCurrency(balanceRemaining, countryCode)}*`', `💳 ${getFlowCopy('en', 'confirm.lbl_remaining_balance')} *{balance}*`],
    ['book', 'calendar/generate-links.ts', '📅 Add to calendar: ', '📅 Add to calendar: '],
    ['order delivery book', 'bot/flows/shared/post-completion.ts', '`receipt-${referenceCode', 'receipt-DEMO-'],
    ['ticket', 'bot/flows/shared/send-tickets.ts', ' - Tickets.pdf`', 'Rooftop Highlife Night - Tickets.pdf'],
    // The catalog opening: ordering.our_catalog carries the possessive, so the body says it once. Both
    // callers of ordering.welcome pass that noun, and this row is what keeps the demo's from drifting.
    ['order', 'bot/flows/ordering.flow.ts', "noun: getFlowCopy(ctx.copyLang, 'ordering.our_catalog').toLowerCase()", `Browse ${getFlowCopy('en', 'ordering.our_catalog').toLowerCase()}:`],
    // The rest of a shop's welcome is the shop's own words, so only the opening is the bot's.
    ['order book', 'bot/bot-intelligence.ts', '`Welcome to ${businessName}! ${emoji} ', 'Welcome to '],
  ])('matches the bot, in the %s chat: %s %s', (chats, file, inTheBot, inTheChat) => {
    expect(readFileSync(`lib/${file}`, 'utf8')).toContain(inTheBot);
    for (const id of chats.split(' ')) {
      const words = Object.values(PRACTICE_CHATS[id as PracticeId].steps).flat().flatMap((b) => [b.head, b.body, b.receipt, b.tickets, ...choices(b).flatMap((c) => [c.label, c.note, ...Object.values(c.set ?? {})])]);
      expect(words.some((w) => w?.includes(inTheChat)), id).toBe(true);
    }
  });

  it('uses the bot’s own copy for the rest, including the rider messages', () => {
    const { order, delivery, ticket } = PRACTICE_CHATS;
    expect(order.steps.summary[0].buttons!.map((b) => b.label)).toEqual(['payment.accept_confirm', 'ordering.add_items', 'ordering.edit_order'].map((k) => getFlowCopy('en', k)));
    expect(ticket.steps.pay[0].body).toContain(getFlowCopy('en', 'ticketing.tickets_reserved'));
    expect(delivery.steps.taken[0].body).toBe(CUSTOMER_WA.accepted('DEMO-2207', 'Fresh Kitchen'));
    expect(delivery.steps.delivered[0].body).toBe(CUSTOMER_WA.delivered('DEMO-2207', 'Fresh Kitchen'));
  });

  it('keeps the bot’s copy, which holds every language, out of what visitors download', () => {
    const source = readFileSync('components/marketing/PracticeChat.tsx', 'utf8');
    const imports = source.match(/^import .*$/gm)!;
    expect(imports.filter((line) => /from '\.\/practice-chats'/.test(line))).toEqual(["import type { Bubble, Choice, Practice, PracticeId, Vars } from './practice-chats';"]);
    expect(imports.some((line) => /@\/lib\//.test(line))).toBe(false);
  });

  it('names only made-up shops, and no payment company', () => {
    expect([...new Set(Object.values(PRACTICE_CHATS).map((c) => c.shop))]).toEqual(['Fresh Kitchen', 'Bella’s Salon', 'Palmwine Social']);
    expect(JSON.stringify(PRACTICE_CHATS)).not.toMatch(/King's Cuts|paystack|stripe|flutterwave|square|paypal|https?:|wa\.me|@/i);
  });
});

describe('home page claims (#460)', () => {
  const home = ['page.tsx', 'HomeHero.tsx'].map((f) => readFileSync(`app/(marketing)/${f}`, 'utf8')).join('\n');
  it('makes no speed, percentage or always-on claim, and counts no countries or business types', () => {
    expect(home).not.toMatch(/\b0s\b|100%|\d+%.*(faster|automated)|89\+|Available in.*\d+ countries|24\/7|Always On|Instant Replies|Response Time/i);
  });
});
