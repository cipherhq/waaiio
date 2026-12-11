/**
 * E2 (Owner-approved design, 2026-12-10): security, money-settings and WhatsApp-number emails move
 * onto the shared layout. Owner-approved words stay exactly as they are; the "Didn't do this?" box
 * uses the mock-up's approved wording; the payout emails gain a "Review payout settings" button.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';

const r = vi.hoisted(() => ({ sent: [] as Array<Record<string, unknown>> }));
vi.mock('@/lib/email/client', () => ({
  sendEmail: vi.fn(async (mail: Record<string, unknown>) => { r.sent.push(mail); return { success: true, id: 'e1' }; }),
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => ({}) }));

import {
  DIDNT_DO_THIS_TEXT, EMAIL_LOGO_URL, REVIEW_PAYOUT_SETTINGS, SECURE_MY_ACCOUNT, SECURE_MY_ACCOUNT_URL,
  WHY_YOU_GOT_THIS, didntDoThis, payoutAccountNoticeEmail, wrap,
} from '@/lib/email/templates';
import { noticeEmailAccepted } from '@/lib/channels/own-number-notice';

beforeEach(() => { r.sent.length = 0; });

describe('"Didn\'t do this?" box', () => {
  it('uses the approved mock-up words and links to password reset', () => {
    const box = didntDoThis();
    expect(DIDNT_DO_THIS_TEXT).toBe("Change your password now, or reply to this email and we'll help.");
    expect(SECURE_MY_ACCOUNT).toBe('Secure my account');
    expect(box).toContain("Didn't do this?");
    expect(box).toContain('Change your password now, or reply to this email and we&#39;ll help.');
    expect(box).toContain(`href="${SECURE_MY_ACCOUNT_URL}"`);
    expect(SECURE_MY_ACCOUNT_URL).toMatch(/\/forgot-password$/);
  });
});

describe('payout account emails', () => {
  it.each([
    ['updated', 'Payout account updated — Mama Put', 'The payout account for <strong>Mama Put</strong> has been updated.'],
    ['disconnected', 'Payout account disconnected — Mama Put', 'Payments will be held until a new account is connected.'],
    ['stripe_connected', 'Stripe payout account connected — Mama Put', 'A Stripe payout account has been connected to <strong>Mama Put</strong>.'],
    ['square_connected', 'Square payout account connected — Mama Put', 'A Square payout account has been connected to <strong>Mama Put</strong>.'],
  ] as const)('%s: same subject and sentence, layout, button and box', (kind, subject, sentence) => {
    const mail = payoutAccountNoticeEmail(kind, 'Mama Put');
    expect(mail.subject).toBe(subject);
    expect(mail.html).toContain(sentence);
    expect(mail.html).toContain(EMAIL_LOGO_URL);
    expect(mail.html).toContain(`>${REVIEW_PAYOUT_SETTINGS}</a>`);
    expect(mail.html).toContain('/dashboard/payouts"');
    expect(mail.html).toContain(SECURE_MY_ACCOUNT);
    expect(mail.html).not.toContain('contact support immediately');
  });
  it('a shop name is escaped in the body', () => {
    expect(payoutAccountNoticeEmail('updated', '<b>x</b> & co').html).toContain('&lt;b&gt;x&lt;/b&gt; &amp; co');
  });
});

describe('own-number notice emails', () => {
  it('every notice gets the shared layout once, with its words unchanged', async () => {
    const words = '<p>Your own WhatsApp number was connected.</p>';
    expect(await noticeEmailAccepted('o@example.com', 'S', words)).toBe(true);
    const html = r.sent[0].html as string;
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(html).toContain(words);
    expect(html).toContain(EMAIL_LOGO_URL);
    const already = wrap('<p>x</p>');
    await noticeEmailAccepted('o@example.com', 'S', already);
    expect(r.sent[1].html).toBe(already);
  });
});

describe('payout routes use the shared payout email', () => {
  it.each([
    ['app/api/payouts/setup/route.ts', "payoutAccountNoticeEmail('updated'"],
    ['app/api/payouts/disconnect/route.ts', "payoutAccountNoticeEmail('disconnected'"],
    ['app/api/payouts/stripe-callback/route.ts', "payoutAccountNoticeEmail('stripe_connected'"],
    ['app/api/payouts/square-callback/route.ts', "payoutAccountNoticeEmail('square_connected'"],
  ])('%s', (file, call) => {
    const src = readFileSync(file, 'utf-8');
    expect(src).toContain(call);
    expect(src).not.toContain('contact support immediately');
  });
});

describe('layout and emailed codes', () => {
  it('the layout has no six-digit number, so a code in a wrapped email is the only one', () => {
    expect(wrap('<p>x</p>').match(/\b\d{6}\b/g)).toBeNull();
  });
});

describe('"why you got this" line (Owner-approved 2026-12-10)', () => {
  const line = 'You get this email because you have a Waaiio account. Security emails can&#39;t be turned off.';
  it('the platform layout has it', () => {
    expect(WHY_YOU_GOT_THIS).toBe("You get this email because you have a Waaiio account. Security emails can't be turned off.");
    expect(wrap('<p>x</p>')).toContain(line);
  });
  it('shop-branded, white-label and nameless shop emails do not', () => {
    expect(wrap('<p>x</p>', { businessName: 'Mama Put' })).not.toContain(line);
    expect(wrap('<p>x</p>', { businessName: 'Mama Put', whitelabel: true })).not.toContain(line);
    expect(wrap('<p>x</p>', { shopEmail: true })).not.toContain(line);
  });
});
