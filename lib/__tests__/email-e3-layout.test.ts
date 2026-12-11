/**
 * E3 (Owner decision 2026-12-11, "Separate line"): the second "why you got this" line for platform
 * emails to people who may have no account, Waaiio's own inbox with no line, shop emails with no
 * Waaiio look even when the shop name is empty, the shop logo limited to https, and the remaining
 * customer- and shop-typed values escaped. Same words everywhere; only the layout changes.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const r = vi.hoisted(() => ({ sent: [] as Array<Record<string, unknown>> }));
vi.mock('@/lib/email/client', () => ({
  sendEmail: vi.fn(async (mail: Record<string, unknown>) => { r.sent.push(mail); return { success: true, id: 'e1' }; }),
}));
vi.mock('@/lib/rate-limit', () => ({
  rateLimitResponseAsync: vi.fn(async () => null),
  getRateLimitKey: vi.fn(() => 'k'),
}));
vi.mock('@/lib/brute-force', () => ({
  checkBruteForce: vi.fn(async () => ({ blocked: false })),
  recordFailure: vi.fn(), clearFailures: vi.fn(),
}));
vi.mock('@/lib/otp-challenge', () => ({
  generateOtpChallenge: vi.fn(async () => ({ code: '123456', challengeId: 'c1' })),
  verifyOtpChallenge: vi.fn(),
}));
vi.mock('@/lib/customer-block', () => ({
  webCheckoutBlocked: vi.fn(async () => false),
  customerBlockedResponse: vi.fn(),
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => ({}) }));
vi.mock('@/lib/merchant-notifications/alerts', () => ({ queueMerchantAlert: vi.fn(async () => undefined) }));
vi.mock('@/lib/merchant-notifications/alert-notices', () => ({ raiseMerchantAlertNotice: vi.fn(async () => undefined) }));
vi.mock('@/lib/merchant-notifications/compatibility', () => ({ hasMerchantNotificationIntent: vi.fn(() => false) }));
vi.mock('@/lib/merchant-notifications/types', () => ({ isMerchantNotificationsEnabled: () => false }));

import {
  EMAIL_LOGO_URL, SUPPORT_EMAIL, WHY_YOU_GOT_THIS, WHY_YOU_GOT_THIS_INVITED, wrap,
} from '@/lib/email/layout';
import { PLATFORM_EMAIL_MARKER } from '@/lib/email/sender-marker';
import {
  bookingConfirmationEmail, businessNotificationEmail, donationReceiptEmail, invoiceEmail, ticketConfirmationEmail,
} from '@/lib/email/templates';
import { notifyOwnerNewQuoteRequest } from '@/lib/bot/flows/shared/notify-owner';
import { POST as contactPOST } from '@/app/api/contact/route';
import { POST as emailOtpPOST } from '@/app/api/auth/email-otp/route';

const escaped = (s: string) => s.replace(/'/g, '&#39;');

beforeEach(() => { r.sent.length = 0; delete process.env.TURNSTILE_SECRET_KEY; });

function expectShopLook(html: string) {
  expect(html).not.toContain(PLATFORM_EMAIL_MARKER);
  expect(html).not.toContain(escaped(WHY_YOU_GOT_THIS));
  expect(html).not.toContain(WHY_YOU_GOT_THIS_INVITED);
  expect(html).not.toContain(SUPPORT_EMAIL);
  expect(html).not.toContain(EMAIL_LOGO_URL);
}

describe('why you got this: two lines', () => {
  it('uses the Owner-approved words', () => {
    expect(WHY_YOU_GOT_THIS).toBe("You get this email because you have a Waaiio account. Security emails can't be turned off.");
    expect(WHY_YOU_GOT_THIS_INVITED).toBe('You get this email because you asked us to contact you or were invited to Waaiio.');
  });
  it('account holders keep the account line by default', () => {
    const html = wrap('<p>x</p>');
    expect(html).toContain(escaped(WHY_YOU_GOT_THIS));
    expect(html).not.toContain(WHY_YOU_GOT_THIS_INVITED);
    expect(html).toContain(PLATFORM_EMAIL_MARKER);
    expect(html).toContain(SUPPORT_EMAIL);
  });
  it('people who may have no account get the invited line instead', () => {
    const html = wrap('<p>x</p>', { whyLine: 'invited' });
    expect(html).toContain(WHY_YOU_GOT_THIS_INVITED);
    expect(html).not.toContain(escaped(WHY_YOU_GOT_THIS));
    expect(html).toContain(PLATFORM_EMAIL_MARKER);
    expect(html).toContain(SUPPORT_EMAIL);
  });
  it("Waaiio's own inbox gets the platform layout with no reason line", () => {
    const html = wrap('<p>x</p>', { whyLine: 'none' });
    expect(html).toContain(PLATFORM_EMAIL_MARKER);
    expect(html).not.toContain(escaped(WHY_YOU_GOT_THIS));
    expect(html).not.toContain(WHY_YOU_GOT_THIS_INVITED);
    expect(html).toContain(SUPPORT_EMAIL);
  });
  it('a shop email never carries either line, whatever whyLine says', () => {
    expectShopLook(wrap('<p>x</p>', { businessName: 'Mama Put', whyLine: 'invited' }));
    expectShopLook(wrap('<p>x</p>', { shopEmail: true }));
  });
});

describe('white-label shops', () => {
  it('a white-label shop email shows no Waaiio branding at all', () => {
    const html = wrap('<p>Your reminder</p>', { businessName: 'Mama Put', whitelabel: true, shopEmail: true });
    expectShopLook(html);
    expect(html).not.toMatch(/waaiio/i);
  });
});

describe('shop logo', () => {
  it('only an https logo is shown, and it is escaped', () => {
    const ok = wrap('<p>x</p>', { businessName: 'S', logoUrl: 'https://cdn.example.com/a.png?x="y"' });
    expect(ok).toContain('src="https://cdn.example.com/a.png?x=&quot;y&quot;"');
    for (const bad of ['javascript:alert(1)', 'http://cdn.example.com/a.png', 'data:image/png;base64,AA']) {
      expect(wrap('<p>x</p>', { businessName: 'S', logoUrl: bad })).not.toContain(bad);
    }
  });
});

describe('shop to customer templates keep the shop look with an empty shop name', () => {
  it('booking confirmation', () => {
    expectShopLook(bookingConfirmationEmail({
      firstName: 'Ada', businessName: '', date: 'd', time: 't', quantity: 1, referenceCode: 'R',
      amount: 0, quantityLabel: 'guest', confirmationEmoji: '',
    }).html);
  });
  it('invoice, ticket, donation and business notification', () => {
    expectShopLook(invoiceEmail({
      businessName: '', referenceCode: 'I1', totalAmount: '1', dueDate: 'd', customerName: 'Ada',
      items: [], invoiceUrl: 'https://www.waaiio.com/i/1', currency: 'NGN',
    }).html);
    expectShopLook(ticketConfirmationEmail({
      firstName: 'Ada', businessName: '', eventName: 'E', eventDate: 'd', venue: 'v', quantity: 1,
      referenceCode: 'R', formattedAmount: '1', ticketCodes: ['T1'],
    }).html);
    expectShopLook(donationReceiptEmail({
      donorName: 'Ada', businessName: '', campaignTitle: 'C', formattedAmount: '1', referenceCode: 'R',
    }).html);
    expectShopLook(businessNotificationEmail({ businessName: '', title: 'T', message: 'M' }).html);
  });
});

describe('customer checkout code email', () => {
  it('has the shop look and the same words', async () => {
    const res = await emailOtpPOST(new NextRequest('http://localhost/api/auth/email-otp', {
      method: 'POST', body: JSON.stringify({ email: 'ada@example.com' }),
    }));
    expect(res.status).toBe(200);
    const html = r.sent[0].html as string;
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
    expectShopLook(html);
    expect(html).toContain('Enter this code to continue your purchase:');
    expect(html).toContain('123456');
  });
});

describe('typed values are escaped', () => {
  it('contact form escapes every visitor value, not only "<"', async () => {
    const res = await contactPOST(new NextRequest('http://localhost/api/contact', {
      method: 'POST',
      body: JSON.stringify({ name: 'A"&B', email: 'a@example.com', subject: 'x" onmouseover="y', message: 'hi & <b>bye</b>\nok' }),
    }));
    expect(res.status).toBe(200);
    const html = r.sent[0].html as string;
    expect(html).toContain('A&quot;&amp;B');
    expect(html).toContain('x&quot; onmouseover=&quot;y');
    expect(html).toContain('hi &amp; &lt;b&gt;bye&lt;/b&gt;<br />ok');
    expect(html).not.toContain(escaped(WHY_YOU_GOT_THIS));
  });

  it('owner quote email escapes customer values and drops a non-https photo link', async () => {
    const tables: Record<string, unknown> = {
      businesses: { phone: null, owner_id: 'o', wa_method: 'shared', whatsapp_channel_id: null, metadata: null, profiles: { email: 'o@example.com' } },
      whatsapp_config: null,
    };
    const supabase = {
      from(table: string) {
        const q = {
          select: () => q, eq: () => q,
          single: async () => ({ data: tables[table], error: null }),
          maybeSingle: async () => ({ data: tables[table], error: null }),
        };
        return q;
      },
    };
    await notifyOwnerNewQuoteRequest({
      supabase, businessId: 'b', businessName: 'S', countryCode: 'NG', customerName: '<img src=x>',
      items: [{ name: '<i>Jollof</i>', quantity: 1 }], addons: [], estimatedSubtotal: 100, deliveryZoneName: 'Zone & 1',
      customOrderData: { style_photo_url: 'javascript:alert(1)', measurements: { '<w>': '<1>' }, design_notes: '"x"', deadline: '<d>' },
    } as unknown as Parameters<typeof notifyOwnerNewQuoteRequest>[0]);
    await vi.waitFor(() => expect(r.sent).toHaveLength(1));
    const html = r.sent[0].html as string;
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(html).toContain('&lt;img src=x&gt;');
    expect(html).toContain('&lt;i&gt;Jollof&lt;/i&gt; x1');
    expect(html).toContain('Zone &amp; 1');
    expect(html).toContain('&lt;w&gt;: &lt;1&gt;');
    expect(html).toContain('&quot;x&quot;');
    expect(html).toContain('&lt;d&gt;');
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('<img src=x>');
  });
});
