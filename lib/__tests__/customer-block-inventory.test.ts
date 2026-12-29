/**
 * #1166 r7 S7/S9/S12 inventory guards (guards only, not acceptance on their own;
 * the behaviour is proved in customer-email-block-sends, -invites and the
 * route tests).
 *
 * 1. Every file that sends email (sendEmail / sendOrEmail / sendBookingEmail)
 *    is classified as "skip if blocked" (S9 skip rows: must check the block),
 *    "always send" (money and transactional, F17: must not check it) or "not to
 *    customers" (merchant, staff, admin, account; F18). A new email send that is
 *    not classified fails here, so it cannot ship without a decision.
 * 2. No browser code imports the server-only block modules (SEC-001).
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const SEND = /\bsendEmail(ToEach)?\(|\bsendOrEmail\(|\bsendBookingEmail\(/;
// `emailBlock:` or the shorthand `emailBlock,` / `emailBlock }` in a call.
const CHECKS = /customerEmailSendBlocked|\bemailBlock\s*[:,}]/;

/** S9 "skip": reminders, marketing, invites and follow-ups. */
const SKIP = [
  'app/api/cron/reminders/route.ts',
  'app/api/cron/balance-reminder/route.ts',
  'app/api/cron/subscription-reminders/route.ts',
  'app/api/broadcasts/send/route.ts',
  'app/api/events/invite/route.ts',
  'app/api/waitlist/notify/route.ts',
  'lib/intake/send.ts',
  'lib/whatsapp-forms/email-broadcast.ts',
  // Named exception S11 (refund-request rejection notice, Owner Q7 = C, 2026-12-08): a
  // transactional email that honours the blocks because the Owner's chosen option said so.
  'lib/refund-requests/reject-customer-notice.ts',
];
/** Skip rows whose block check runs elsewhere, before this file sends. */
const SKIP_CHECKED_ELSEWHERE: Record<string, { file: string; marker: RegExp }> = {
  // The party follow-up email variant is withheld in the preview the delivery sends from.
  'lib/parties/reminder-delivery.ts': { file: 'lib/parties/reminder-preview.ts', marker: /customerEmailSendBlocked/ },
  // A blocked guest's invite request is refused before anything is sent (slice 3, Q7 C).
  'app/api/invite-optin/route.ts': { file: 'app/api/invite-optin/route.ts', marker: /webCheckoutBlocked/ },
  // Web shop checkout code (#1201 step 2): a blocked customer gets no code, by WhatsApp or email.
  'app/api/web-shop/verify/send/route.ts': { file: 'app/api/web-shop/verify/send/route.ts', marker: /webCheckoutBlocked/ },
};
/** S9 "always send": money, receipts, codes and replies to what the customer did (F17, Q4 A, Q5 B). */
const ALWAYS = [
  'lib/payments/send-confirmation.ts',
  'lib/bot/flows/shared/send-tickets.ts',
  'lib/bot/flows/shared/notifications.ts',
  'lib/customer-links.ts',
  'lib/payments/notify-charge-failed.ts',
  'app/api/invoices/send/route.ts',
  'app/api/payment-request/send/route.ts',
  'app/api/dashboard/pending-transfers/[id]/route.ts',
  'app/api/dashboard/pending-transfers/[id]/approve/route.ts',
  'app/api/cron/expire-transfers/route.ts',
  'app/api/orders/update-status/route.ts',
  'app/api/bookings/confirm/route.ts',
  'app/api/bookings/create-manual/route.ts',
  'app/api/bookings/[id]/reschedule/route.ts',
  'app/api/contracts/send/route.ts',
  'app/api/contracts/submit/route.ts',
  'app/api/waivers/sign/route.ts',
  'app/api/auth/email-otp/route.ts',
  'lib/security/session-bind.ts', // new-device sign-in notice to the account holder (moved from the session-bind route)
  'app/api/account/route.ts',
  'app/api/email/send/route.ts',
  'lib/payments/late-payment-customer-notice.ts', // L4 F16: money notice about the customer's own late payment (held until the Owner approves the words)
  'lib/shop/web-order-receipt-email.ts', // #1201 step 2: emailed receipt of a paid web order (Owner Q9, words 2026-12-17)
];
/** Not customer email: merchants, staff, admins, resellers, Waaiio's own contact forms (F18). */
const NOT_CUSTOMERS = [
  'lib/bot/flows/shared/notify-owner.ts',
  'lib/bot/handlers/chat-handoff.ts',
  'lib/merchant-notifications/delivery.ts',
  'lib/merchant-notifications/enrollment.ts',
  'lib/merchant-notifications/alert-notices.ts',
  'lib/genuine/dashboard-jobs.ts', // Verify hourly alerts and daily digest go to the current owner or Waaiio admin inbox.
  'lib/messaging/low-balance-alerts.ts',
  'lib/messaging/spend-cap-alerts.ts',
  'app/api/admin/onboarding/[id]/route.ts',
  'app/api/admin/onboarding/route.ts',
  'app/api/admin/payouts/[id]/approve/route.ts',
  'app/api/admin/payouts/[id]/confirm-settlement/route.ts',
  'app/api/admin/payouts/[id]/reject/route.ts',
  'app/api/contact/route.ts',
  'app/api/demo-request/route.ts',
  'app/api/cron/low-stock-alerts/route.ts',
  'app/api/cron/payout-nudge/route.ts',
  'app/api/cron/platform-fee-invoices/route.ts',
  'app/api/cron/subscription-expiry/route.ts',
  'app/api/cron/trial-check/route.ts',
  'app/api/onboarding/register/route.ts',
  'app/api/payments/stripe-webhook/route.ts',
  'app/api/payouts/disconnect/route.ts',
  'app/api/payouts/setup/route.ts',
  'app/api/payouts/square-callback/route.ts',
  'app/api/payouts/stripe-callback/route.ts',
  'app/api/reseller/invite/route.ts',
  'app/api/team/route.ts',
  'app/api/verification/request/route.ts',
  'app/api/verification/review/route.ts',
  'app/api/webhooks/paystack-transfer/route.ts',
  'app/api/webhooks/stripe-transfer/route.ts',
  'app/api/whatsapp/flow-callback/onboarding.ts',
  'lib/auth/signin-pause-notice.ts', // #1175 W5: merchant and admin sign-in pause notice
  'app/api/auth/two-step-recovery/route.ts', // #1175 W16: merchant lost-authenticator confirmation link
  'lib/channels/own-number-notice.ts', // own number S2a: shop owner's code, and the notice to their old address
  'app/api/admin/signin-recovery/route.ts', // #1175 W13, W14: merchant/admin sign-in recovery notices
  'lib/auth/two-step-rollout.ts', // #1175 W12: two-step rollout notice to merchants
  'app/api/dashboard/bank-account/route.ts', // bank-transfer account changed notice to the business owner
  'lib/trial-credit/phone-added-notice.ts', // phone number added to the owner's login (credit claim)
  'lib/payments/refund-approval-notify.ts', // refund fix PR 5: N24 to admins (hello@) and N14 to the shop owner
  'lib/payments/outside-refund-pickup.ts', // chargeback pickup B5: staff alert to dispute@waaiio.com only
  'lib/payments/late-payment-notices.ts', // L3 (#1362): LW10 to the shop owner and LU1 to admins (hello@) — never a customer (R9/R10)
  'lib/payments/closed-link-notice.ts', // payment on a closed link: to admins (hello@) only; the shop gets a dashboard alert
  'lib/payouts/refund-emails.ts', // refund fix PR 6a: W10, W13, N32, N36 to the shop owner (the weekly job's switch-on goes through it)
  'lib/messaging/reply-warnings.ts', // M602: fair-use 80% / 100% / credit-empty warnings to the shop owner
  'lib/messaging/reply-price-notice.ts', // M602 O3: extra WhatsApp reply price change, to the shop owner
  'lib/notifications/starter-dormancy-notices.ts', // F16 (M713): Starter quiet-shop 7-day/on-day warnings to the shop owner, never a customer
  'lib/waaiio-delivery/refunds.ts', // M609: copy of each Waaiio Delivery refund to Waaiio's own inbox (hello@), never a customer
  'lib/waaiio-delivery/desk-alerts.ts', // M688 PR-5b: desk alert email backup + daily Owner report, to desk/Owner addresses, never a customer
  'lib/payments/customerFeeNotice.ts', // fee pass-on F57/S31: payment fee notice to each shop owner before a country opens, never a customer
  'lib/payments/paystack-renewal.ts', // Pro/Premium renewal receipt to the shop owner (moved from the Paystack webhook route), never a customer
];
/** The email transport itself and the shared helper that carries the emailBlock option. */
const PLUMBING = ['lib/email/client.ts', 'lib/channels/send-or-email.ts'];

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    if (name === '__tests__' || name === 'node_modules' || name.startsWith('.')) return [];
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return walk(path);
    return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}
const read = (f: string) => readFileSync(f, 'utf8');

describe('#1166 email send inventory', () => {
  const senders = [...walk('app'), ...walk('lib')].filter(f => SEND.test(read(f))).sort();
  const classified = new Set([...SKIP, ...Object.keys(SKIP_CHECKED_ELSEWHERE), ...ALWAYS, ...NOT_CUSTOMERS, ...PLUMBING]);

  it('every file that sends email is classified (a new send needs a skip/always decision)', () => {
    expect(senders.length).toBeGreaterThan(50);
    expect(senders.filter(f => !classified.has(f))).toEqual([]);
  });

  it('every classified file still exists and still sends', () => {
    expect([...classified].filter(f => !senders.includes(f))).toEqual([]);
  });

  it('skip-list sends check the block', () => {
    expect(SKIP.filter(f => !CHECKS.test(read(f)))).toEqual([]);
    for (const [, { file, marker }] of Object.entries(SKIP_CHECKED_ELSEWHERE)) expect(read(file)).toMatch(marker);
  });

  it('money, transactional and non-customer sends never check the email block (F17, F18)', () => {
    expect([...ALWAYS, ...NOT_CUSTOMERS].filter(f => CHECKS.test(read(f)))).toEqual([]);
  });
});

describe('#1166 block modules stay server-only (SEC-001)', () => {
  // Alias or relative imports of the server-only modules.
  const MODULES = /(?:@\/lib\/|\.\.?\/(?:[\w-]+\/)*)(customer-block|customer-email-proof|customer-email-candidates)['"]/;

  it("no 'use client' file and no admin-panel file imports them", () => {
    const client = [...walk('app'), ...walk('components'), ...walk('lib')]
      .filter(f => /^['"]use client['"]/m.test(read(f)) && MODULES.test(read(f)));
    const admin = walk('admin/src').filter(f => /lib\/customer-(block|email-proof|email-candidates)/.test(read(f)));
    expect(client).toEqual([]);
    expect(admin).toEqual([]);
  });
});
