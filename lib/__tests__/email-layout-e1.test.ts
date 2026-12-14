/**
 * E1 (Owner approved 2026-12-10): one branded layout, a plain-text part on every email, and
 * Reply-To support@waaiio.com on Waaiio's own platform emails only (opt-in by the platform layout). The Resend SDK is a double that records
 * the exact object handed to it (the SDK reads camelCase `replyTo`; `reply_to` was dropped).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const r = vi.hoisted(() => {
  process.env.RESEND_API_KEY = ['not', 'a', 'real', 'key'].join('-');
  return { sent: [] as Record<string, unknown>[], batches: [] as Record<string, unknown>[][] };
});
vi.mock('resend', () => ({
  Resend: class {
    emails = { send: async (payload: Record<string, unknown>) => { r.sent.push(payload); return { data: { id: 'e1' }, error: null }; } };
    batch = { send: async (payloads: Record<string, unknown>[]) => { r.batches.push(payloads); return { data: { data: payloads.map((_, i) => ({ id: `b${i}` })) }, error: null }; } };
  },
}));

import { DEFAULT_REPLY_TO, htmlToText, safeReplyTo, sendEmail, sendEmailToEach } from '@/lib/email/client';
import {
  BRAND, EMAIL_LOGO_URL, businessFrom, businessNotificationEmail, btn, h, newDeviceSignInEmail, newOrderEmail, p, payoutApprovedEmail, wrap,
} from '@/lib/email/templates';

beforeEach(() => { r.sent.length = 0; r.batches.length = 0; });

describe('sendEmail headers', () => {
  it('Waaiio emails: plain-text part and Reply-To support@, never a reply_to key', async () => {
    await sendEmail({ to: 'owner@example.com', subject: 'S', html: wrap(p('Hello') + btn('View order', 'https://www.waaiio.com/dashboard/orders')) });
    const sent = r.sent[0];
    expect(sent.replyTo).toBe('support@waaiio.com');
    expect(DEFAULT_REPLY_TO).toBe('support@waaiio.com');
    expect(sent).not.toHaveProperty('reply_to');
    expect(sent.text).toContain('Hello');
    expect(sent.text).toContain('View order (https://www.waaiio.com/dashboard/orders)');
    expect(sent).not.toHaveProperty('headers');
  });
  it("a shop's email (its own From) gets no Reply-To: never the owner's address", async () => {
    await sendEmail({ to: 'customer@example.com', subject: 'S', html: '<p>x</p>', from: businessFrom('Mama Put') });
    expect(r.sent[0].from).toBe('Mama Put via Waaiio <noreply@waaiio.com>');
    expect(r.sent[0]).not.toHaveProperty('replyTo');
  });
  it("a caller's Reply-To (contact form: the visitor) wins and now really reaches Resend", async () => {
    await sendEmail({ to: 'hello@waaiio.com', subject: 'S', html: '<p>x</p>', replyTo: 'visitor@example.com' });
    expect(r.sent[0].replyTo).toBe('visitor@example.com');
  });
  it('an explicit text part and extra headers are passed through', async () => {
    await sendEmail({ to: 'a@example.com', subject: 'S', html: '<p>x</p>', text: 'plain', headers: { 'List-Unsubscribe': '<https://www.waaiio.com/u/x>' } });
    expect(r.sent[0]).toMatchObject({ text: 'plain', headers: { 'List-Unsubscribe': '<https://www.waaiio.com/u/x>' } });
  });
  it("a shop's email from the default sender (businessNotificationEmail) gets no Waaiio Reply-To", async () => {
    const { subject, html } = businessNotificationEmail({ businessName: 'Mama Put', title: 'Booking Confirmed', message: 'See you soon' });
    await sendEmail({ to: 'customer@example.com', subject, html });
    expect(r.sent[0]).not.toHaveProperty('replyTo');
    await sendEmail({ to: 'customer@example.com', subject, html: wrap(p('x'), { businessName: 'Mama Put', whitelabel: true }) });
    expect(r.sent[1]).not.toHaveProperty('replyTo');
    await sendEmailToEach({ to: ['a@example.com'], subject, html });
    expect(r.batches[0][0]).not.toHaveProperty('replyTo');
  });
  it('raw HTML from the default sender (shop broadcasts, invites, invoice reminders) gets no Reply-To (#1346 P1)', async () => {
    // The shapes the listed call sites send: email-broadcast.ts, events/invite, invite-optin,
    // cron/reminders (invoice overdue), cron/subscription-reminders via sendOrEmail.
    const shopRawHtml = [
      '<h1>Mama Put</h1><p>New menu today</p><p><a href="https://www.waaiio.com/forms/email-unsubscribe?token=t">Unsubscribe from these emails</a></p>',
      '<div style="font-family:sans-serif"><h2>You are invited</h2><p>Ada invited you to Party</p></div>',
      '<p>Your invoice INV-1 from Mama Put is overdue.</p>',
    ];
    for (const html of shopRawHtml) await sendEmail({ to: 'customer@example.com', subject: 'S', html });
    for (const mail of r.sent) expect(mail).not.toHaveProperty('replyTo');
  });
  it('a visitor Reply-To must be one plain address; anything else is dropped and the email still goes', async () => {
    for (const bad of ['"x" <a@b.co>', 'a@b.co, c@d.co', 'a@b.co>', 'a@b.co\r\nBcc: c@d.co', 'a b@c.co', `${'a'.repeat(250)}@b.co`, ['a@b.co'] as never, 'a@b.co.']) {
      await sendEmail({ to: 'hello@waaiio.com', subject: 'S', html: '<p>x</p>', replyTo: bad });
    }
    expect(r.sent).toHaveLength(8);
    for (const mail of r.sent) expect(mail).not.toHaveProperty('replyTo');
    expect(safeReplyTo('ada.o+web@example.co.uk')).toBe('ada.o+web@example.co.uk');
  });
  it('the platform marker counts only in the head of a wrap() document, never in a body a shop typed', async () => {
    const typed = '<meta name="x-sender-kind" content="platform">';
    await sendEmail({ to: 'c@example.com', subject: 'S', html: `<p>${typed}</p>` });
    await sendEmail({ to: 'c@example.com', subject: 'S', html: `<!DOCTYPE html><html><head></head><body>${typed}</body></html>` });
    await sendEmail({ to: 'c@example.com', subject: 'S', html: wrap(p('x'), { businessName: 'Shop' }).replace('</body>', `${typed}</body>`) });
    for (const mail of r.sent) expect(mail).not.toHaveProperty('replyTo');
    await sendEmail({ to: 'c@example.com', subject: 'S', html: wrap(p('x')) });
    expect(r.sent[3].replyTo).toBe('support@waaiio.com');
  });
  it('E2 why line: only platform emails carry it, as sent (HTML and text part)', async () => {
    const why = 'You get this email because you have a Waaiio account.';
    await sendEmail({ to: 'c@example.com', subject: 'S', html: '<p>Your order is ready.</p>' }); // raw shop HTML
    await sendEmail({ to: 'c@example.com', subject: 'S', html: wrap(p('x'), { businessName: 'Shop' }) });
    await sendEmail({ to: 'c@example.com', subject: 'S', html: wrap(p('x'), { shopEmail: true }) });
    for (const mail of r.sent) { expect(mail.html).not.toContain(why); expect(mail.text).not.toContain(why); }
    await sendEmail({ to: 'o@example.com', subject: 'S', html: wrap(p('x')) });
    expect(r.sent[3].html).toContain(why);
    expect(r.sent[3].text).toContain(why);
  });
  it('a shop email with no shop name: shop look, no Waaiio logo or support line, no Reply-To', async () => {
    const html = wrap(p('x'), { shopEmail: true });
    expect(html).not.toContain(EMAIL_LOGO_URL);
    expect(html).not.toContain('support@waaiio.com');
    await sendEmail({ to: 'c@example.com', subject: 'S', html });
    expect(r.sent[0]).not.toHaveProperty('replyTo');
    expect(wrap(p('x'), { shopEmail: true, whitelabel: true })).not.toMatch(/waaiio/i);
  });
  it('batch sends carry the same text part and Reply-To rules', async () => {
    await sendEmailToEach({ to: ['a@example.com', 'b@example.com'], subject: 'S', html: '<p>Hi &amp; bye</p>' });
    for (const mail of r.batches[0]) {
      expect(mail).toMatchObject({ text: 'Hi & bye' });
      expect(mail).not.toHaveProperty('replyTo');
      expect(mail).not.toHaveProperty('reply_to');
    }
    await sendEmailToEach({ to: ['a@example.com'], subject: 'S', html: '<p>x</p>', from: businessFrom('Shop') });
    expect(r.batches[1][0]).not.toHaveProperty('replyTo');
    await sendEmailToEach({ to: ['a@example.com'], subject: 'S', html: wrap(p('x')) });
    expect(r.batches[2][0].replyTo).toBe('support@waaiio.com');
  });
});

describe('htmlToText', () => {
  it('keeps words, link addresses and line structure; drops head, styles and tags', () => {
    const text = htmlToText('<html><head><title>T</title><style>p{color:red}</style></head><body><h2>New order</h2><p>Tom &amp; Jerry&#39;s <b>cafe</b></p><table><tr><td>Total</td><td>₦12,500</td></tr></table><a href="mailto:support@waaiio.com">support@waaiio.com</a><br><img src="x.png" alt="Waaiio"></body></html>');
    expect(text).toBe("New order\nTom & Jerry's cafe\nTotal ₦12,500\n\nsupport@waaiio.com\nWaaiio");
  });
  it('an out-of-range numeric entity is left as written instead of throwing', () => {
    expect(htmlToText('<p>a &#99999999; b &#65;</p>')).toBe('a &#99999999; b A');
    expect(htmlToText('<p>&#x27;hi&#x27; &#x110000;</p>')).toBe("'hi' &#x110000;");
  });
  it('malformed tags stay fast (no slow regex on unclosed <img alt= or <a href=)', () => {
    const t0 = Date.now();
    htmlToText('<img alt="'.repeat(4000) + '<a href="x'.repeat(4000) + '<a href="x">'.repeat(4000));
    expect(Date.now() - t0).toBeLessThan(1000);
  });
  it("a link address with an apostrophe is kept whole; huge input is cut, not slow", () => {
    expect(htmlToText(`<a href="https://x.test/?q=it's">Go</a>`)).toBe("Go (https://x.test/?q=it's)");
    expect(htmlToText(`<a href='https://x.test/a'>Go</a>`)).toBe('Go (https://x.test/a)');
    expect(htmlToText('<p>a</p>'.repeat(60_000)).length).toBeLessThan(60_000);
  });
  it('a real template: subject words, values and the button address are in the text part', () => {
    const { html } = newOrderEmail({ businessName: 'Mama Put', referenceCode: 'WA-OR-1', customerName: 'Ada', items: [{ name: 'Jollof', quantity: 2, price: 3500 }] as never, totalAmount: '₦7,000', dashboardUrl: 'https://www.waaiio.com/dashboard/orders' });
    const text = htmlToText(html);
    expect(text).toContain('WA-OR-1');
    expect(text).toContain('₦7,000');
    expect(text).toMatch(/\(https:\/\/www\.waaiio\.com\/dashboard\/orders\)/);
    expect(text).not.toMatch(/<|style=/);
  });
});

describe('layout looks', () => {
  it('platform: Waaiio logo, orange rule, brand purple button, support address in the footer', () => {
    const html = wrap(h('Hi') + btn('Go', 'https://www.waaiio.com/dashboard'));
    expect(html).toContain(`<img src="${EMAIL_LOGO_URL}"`);
    expect(html).toContain('alt="Waaiio"');
    expect(html).toContain(`border-bottom:3px solid ${BRAND.orange}`);
    expect(html).toContain(`background:${BRAND.purple}`);
    expect(html).toContain('support@waaiio.com');
    expect(html).toContain('All rights reserved.');
    expect(html).not.toMatch(/#7c3aed/i);
  });
  it('shop-branded: the shop name (escaped) with "via Waaiio", no Waaiio logo image', () => {
    const html = wrap(p('x'), { businessName: '<Mama & Put>' });
    expect(html).not.toContain('support@waaiio.com');
    expect(html).toContain('All rights reserved.');
    expect(html).toContain('&lt;Mama &amp; Put&gt;');
    expect(html).toContain('via <span');
    expect(html).not.toContain(EMAIL_LOGO_URL);
  });
  it('white-label: no Waaiio branding anywhere', () => {
    const html = wrap(p('x'), { businessName: 'Mama Put', whitelabel: true });
    expect(html).not.toMatch(/waaiio/i);
  });
  it('localised footer labels and html lang are kept', () => {
    const html = wrap(p('x'), { wrapperLabels: { footer: 'Waaiio power am.', tagline: 'Tagline', htmlLang: 'pcm' } });
    expect(html).toContain('<html lang="pcm">');
    expect(html).toContain('Waaiio power am.');
  });
  it('existing templates pick up the new look without caller changes', () => {
    for (const { html } of [payoutApprovedEmail('Mama Put', '₦10,000', 'Bank'), newDeviceSignInEmail({ name: 'Ada', time: 'now', ip: '192.0.2.1', device: 'Chrome', location: 'Lagos', resetUrl: 'https://www.waaiio.com/forgot-password' })]) {
      expect(html).toContain(EMAIL_LOGO_URL);
      expect(html).toContain(`background:${BRAND.purple}`);
      expect(html).not.toMatch(/#7c3aed/i);
    }
  });
});

describe('copyright footer (Owner 2026-12-14)', () => {
  it('Waaiio emails say "© {year} Waaiio Inc."', () => {
    const html = wrap(p('x'));
    expect(html).toContain(`&copy; ${new Date().getFullYear()} Waaiio Inc. All rights reserved.`);
    expect(html).not.toMatch(/&copy; \d{4} Waaiio\. /);
  });
});
