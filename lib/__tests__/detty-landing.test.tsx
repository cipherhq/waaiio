// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import * as page from '@/app/(marketing)/detty/page';
import sitemap from '@/app/sitemap';
import { WORDMARK_ALT, WORDMARK_PATH } from '@/lib/brand';
import { TIER_TRANSACTION_LIMITS } from '@/lib/constants';
import { CAPABILITY_TIER_REQUIREMENTS } from '@/shared/capabilities';
import { getFlowCopy, fillFlowCopy } from '@/lib/bot/flows/flow-localization';

const { default: DettyPage, metadata } = page;

afterEach(cleanup);

// One phone or receipt, with the gaps between lines removed (the chat's *bold* too).
const flat = (s: string) => s.replace(/[*\s]+/g, '');
const phone = (label: string) => flat(screen.getByText(label).closest('figure')!.textContent || '');

describe('Detty December landing page', () => {
  it('sends every sign-up button to the existing sign-up form', async () => {
    render(await DettyPage());
    const buttons = screen.getAllByRole('link', { name: 'Start free' });
    expect(buttons).toHaveLength(2);
    buttons.forEach((b) => expect(b.getAttribute('href')).toBe('/get-started'));
    expect(screen.getByRole('link', { name: 'See pricing' }).getAttribute('href')).toBe('/pricing');
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  });

  it('makes only claims the product supports', async () => {
    const { container } = render(await DettyPage());
    const text = container.textContent || '';
    expect(text).toContain('You pay a Waaiio fee on each paid transaction, plus payment gateway fees.');
    expect(text).toContain('not endorsed by it');
    expect(text).toContain(`Starter includes up to ${TIER_TRANSACTION_LIMITS.free.orders} orders and ${TIER_TRANSACTION_LIMITS.free.bookings} bookings a month.`);
    // Waaiio does not answer Instagram DMs; fees vary, so no rate is hardcoded.
    expect(text).not.toMatch(/\bDMs?\b|partner|tickets?|no fees|unlimited|guarantee|\d\s*%/i);
    expect(container.innerHTML).not.toContain('wa.me');
    expect(text).not.toMatch(/\bmeta\b/i);
    expect(text.match(/endors/gi)).toHaveLength(1);
  });

  it('shows labelled example phones and no Instagram inbox', async () => {
    const { container } = render(await DettyPage());
    for (const text of ['Without Waaiio', 'With your Waaiio link', '1. They order', '2. They pay', '3. Payment received', '4. They get confirmation', '5. Their PDF receipt', '🛒 Request to buy', '2 items · ₦7,800 (estimated)', '4 unread messages', 'Payment Received!', 'Order Confirmed!', 'receipt-WA-OR-0000.pdf', 'Your payment receipt', 'RECEIPT']) {
      expect(screen.getByText(text)).toBeTruthy();
    }
    expect(container.querySelectorAll('div[class*="self-end"]')).toHaveLength(2);
    expect(container.textContent).toContain("Shortened examples on Waaiio's shared number; real messages and payment page vary.");
    // The payment page is a picture: nothing on it can be filled in or tapped.
    expect(container.querySelectorAll('input, button, form, select, textarea')).toHaveLength(0);
    // Instagram appears once: as a place to put the link.
    expect((container.textContent || '').match(/Instagram/g)).toHaveLength(1);
    expect(container.innerHTML).not.toMatch(/whatsapp-|25D366/);
  });

  it('keeps the pay link out of the order summary, with the real wording', async () => {
    const { container } = render(await DettyPage());
    const bubble = (has: string) => {
      const found = [...container.querySelectorAll('div[class*="max-w-[92%]"]')].filter((b) => b.textContent!.includes(has));
      expect(found).toHaveLength(1);
      return flat(found[0].textContent!);
    };
    const summary = bubble('Order Summary');
    expect(summary).toContain(flat(getFlowCopy('en', 'ordering.order_summary')));
    expect(summary).toContain(flat(getFlowCopy('en', 'payment.accept_confirm')));
    expect(summary).toContain('📎Terms:');
    expect(summary).not.toMatch(/Payhere|paymentlink|I'vePaid/);
    const pay = bubble('Pay here');
    expect(pay).toContain(flat(fillFlowCopy('en', 'ordering.pay_here', {
      paymentUrl: 'Secure payment link', autoConfirm: getFlowCopy('en', 'ordering.auto_confirm'),
    })));
    expect(phone('1. They order')).not.toContain('OrderConfirmed');
  });

  it('shows the after-payment message, not the one sent before payment', async () => {
    const { container } = render(await DettyPage());
    const confirmation = phone('4. They get confirmation');
    // Pinned to the message send-confirmation.ts builds once payment succeeds.
    const source = readFileSync('lib/payments/send-confirmation.ts', 'utf8');
    // Since 2026-12-14 (Owner decision C) its wording comes from the phrase book; English is unchanged.
    for (const line of ["confirmationTitleKey = 'confirm.order_confirmed'", 'copy(confirmationTitleKey)', '🏢 ${businessName}', '📋 ${serviceName}', "💰 ${copy('confirm.lbl_amount')} ${formatCurrency(payment.amount, countryCode)}", "🔑 ${copy('confirm.lbl_ref')} *${referenceCode}*", "copy('confirm.thank_payment')"]) {
      expect(source).toContain(line);
    }
    expect(getFlowCopy('en', 'confirm.order_confirmed')).toBe('✅ *Order Confirmed!*');
    expect(getFlowCopy('en', 'confirm.lbl_amount')).toBe('Amount:');
    expect(getFlowCopy('en', 'confirm.lbl_ref')).toBe('Ref:');
    expect(getFlowCopy('en', 'confirm.thank_payment')).toBe('Thank you for your payment! 🙏');
    expect(confirmation).toContain(flat('✅ Order Confirmed! 🏢 Example Kitchen 📋 Order WA-OR-0000 💰 Amount: ₦5,000 🔑 Ref: WA-OR-0000 Thank you for your payment! 🙏'));
    expect(confirmation).not.toMatch(/Thankyouforyourorder|Items:|PoweredbyWaaiio/);
    expect(container.textContent!.match(/Order Confirmed!/g)).toHaveLength(1);
  });

  it('heads Waaiio chats with the shared number, not the merchant name', async () => {
    render(await DettyPage());
    for (const label of ['1. They order', '4. They get confirmation']) {
      expect(phone(label)).toContain(`${flat(label)}WWaaiioBusinessaccount`);
    }
  });

  it('offers only the shared number and marks own numbers as coming soon', async () => {
    const { container } = render(await DettyPage());
    const card = (title: string) => screen.getByRole('heading', { level: 3, name: title }).closest('.overflow-hidden')!;
    const shared = card('Waaiio’s shared number').textContent!;
    const own = card('Your own number').textContent!;
    expect(shared).toContain('Works today');
    expect(flat(shared)).toContain('WWaaiioBusinessaccount');
    expect(shared).toContain('Your shop link or shop code opens your shop.');
    expect(shared).not.toContain('Example Kitchen');
    expect(flat(own)).toBe(flat(`Your own number Coming soon Top of the chat, when it’s ready: EK Example Kitchen Business account
      Customers will message your shop’s own number. You can’t connect one yet, so there’s no need to buy a new SIM.`));
    // Nothing anywhere else offers, dates or prices an own number.
    const rest = (container.textContent || '').replace(own, '');
    expect(rest).not.toMatch(/own number|own, or both|using both|dedicated|new SIM|brand-new|any plan|Example Kitchen\s*Business account/i);
    expect(container.textContent!.match(/coming soon/gi)).toHaveLength(1);
    expect(container.textContent).not.toMatch(/\b(next|this|by|in) (week|month|january|february)\b|mid-?december|late december|2027/i);
    expect(screen.getByText('No. Your shop uses Waaiio’s shared number, so your own WhatsApp stays as it is.')).toBeTruthy();
  });

  it('covers shops, services, restaurants and clubs, and names what needs a paid plan', async () => {
    render(await DettyPage());
    const card = (title: string) => screen.getByRole('heading', { level: 3, name: title }).parentElement!.textContent || '';
    expect(card('Food and drinks')).toContain('Your menu');
    expect(card('Shops')).toContain('sizes and colours');
    expect(card('Services')).toContain('a deposit');
    for (const word of ['Tables', 'booths', 'private rooms', 'sections']) expect(card('Restaurants and lounges')).toContain(word);
    for (const word of ['VIP', 'minimum spend', 'bottle packages']) expect(card('Clubs')).toContain(word);
    expect(screen.getByText('Classes, session packages and stays need a paid plan.')).toBeTruthy();
    // Fails if a plan rule changes, so the line above is corrected with it.
    const paid = (['ordering', 'appointment', 'table_reservation', 'estimates', 'class_booking', 'packages', 'reservation'] as const)
      .filter((id) => CAPABILITY_TIER_REQUIREMENTS[id] !== 'free');
    expect(paid).toEqual(['class_booking', 'packages', 'reservation']);
  });

  it('has a share image and its own canonical address', () => {
    expect(metadata.openGraph?.images).toEqual([expect.objectContaining({ url: WORDMARK_PATH })]);
    expect(metadata.twitter?.images).toEqual([WORDMARK_PATH]);
    expect(metadata.alternates?.canonical).toBe('/detty');
  });

  it('runs no ad tracking', async () => {
    const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response());
    const image = vi.spyOn(window, 'Image');
    const created = vi.spyOn(document, 'createElement');
    const beacon = vi.fn();
    Object.defineProperty(navigator, 'sendBeacon', { value: beacon, configurable: true });
    const { container } = render(await DettyPage());
    expect(request).not.toHaveBeenCalled();
    expect(image).not.toHaveBeenCalled();
    expect(beacon).not.toHaveBeenCalled();
    // Only the receipt logo is created; no script and no hidden image.
    expect(created.mock.calls.map(([tag]) => tag).filter((tag) => /^(script|img|iframe)$/i.test(tag))).toEqual(['img']);
    [request, image, created].forEach((spy) => spy.mockRestore());
    Reflect.deleteProperty(navigator, 'sendBeacon');
    // Built per request since S4 (it says whether own numbers are open), but with nothing about the visitor:
    // the page takes no request, cookie, header or search input.
    expect(Object.keys(page).sort()).toEqual(['default', 'dynamic', 'metadata']);
    expect(DettyPage).toHaveLength(0);
    expect(container.querySelectorAll('script, iframe, object, embed')).toHaveLength(0);
    // Nothing points outside Waaiio: no preconnect, background pixel or outside address.
    expect(document.documentElement.outerHTML).not.toMatch(/https?:|url\(|(?:src|href)="\/\//i);
    // The only image is the Waaiio logo on the receipt.
    expect([...container.querySelectorAll('img')].map((i) => i.getAttribute('alt'))).toEqual([WORDMARK_ALT]);
  });

  it('stays out of search results and the sitemap', async () => {
    expect(metadata.robots).toEqual({ index: false, follow: true });
    const urls = (await sitemap()).map((entry) => entry.url);
    expect(urls.length).toBeGreaterThan(10);
    expect(urls.some((url) => url.includes('/detty'))).toBe(false);
  });
});
