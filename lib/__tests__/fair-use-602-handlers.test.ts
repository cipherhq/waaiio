/**
 * M602 fair-use replies PR-B — the TypeScript side (requirements r4.2; Owner-approved words R-D3 and O3).
 *
 * - T-H4 / T-H12: the 80%, 100% and credit-empty emails: approved words (and the soft-month words), sent once per
 *   claim, given back when the email fails, nothing without a claim.
 * - O3: the price-change email words, set/remove check at once, the daily job, give-back on failure.
 * - R-D1: the owner status route (ownership checked; hidden when inactive).
 * - Admin routes (Q10, §18): admin only, step-up required, admin id and session from the token,
 *   refusals in plain words.
 * - The sender queues a warning only when the billing check says one may be due, and never waits for it.
 * The SQL side is proven in fair-use-warnings-602-db.test.ts (real PostgreSQL).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const h = vi.hoisted(() => ({
  rpc: vi.fn(),
  owner: { email: 'owner@shop.example' } as { email: string | null } | null,
  ownerReadError: null as { message: string } | null,
  /** Each table read: [table, method, ...args] for every builder call (admin view filters). */
  reads: [] as unknown[][],
  sendEmail: vi.fn(),
  admin: null as null | { userId: string; sessionId?: string; role: string },
  adminRoles: [] as unknown[],
  auth: null as unknown,
  cron: null as unknown,
  after: vi.fn(),
  createAttempt: vi.fn(),
  maybeWarn: vi.fn(),
}));

vi.mock('next/server', async orig => ({ ...(await orig<typeof import('next/server')>()), after: (p: unknown) => h.after(p) }));
vi.mock('@/lib/logger', () => {
  const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() };
  return { logger: { ...log, withContext: () => log } };
});
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    rpc: (...a: unknown[]) => h.rpc(...a),
    from: (table: string) => {
      const log = (m: string) => (...a: unknown[]) => { h.reads.push([table, m, ...a]); return chain; };
      const chain: Record<string, unknown> = {
        select: log('select'), eq: log('eq'), in: log('in'), gte: log('gte'), order: log('order'), limit: log('limit'),
        maybeSingle: async () => (h.ownerReadError ? { data: null, error: h.ownerReadError } : { data: { name: 'Mama Put', profiles: h.owner }, error: null }),
        then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: [], count: table === 'message_send_attempts' ? 2 : null, error: null }).then(ok),
      };
      return chain;
    },
  }),
}));
vi.mock('@/lib/email/client', () => ({ sendEmail: (...a: unknown[]) => h.sendEmail(...a) }));
vi.mock('@/lib/admin-auth', () => ({
  requirePlatformAdmin: async (_req: unknown, opts: { requiredRole?: unknown }) => {
    h.adminRoles.push(opts?.requiredRole);
    return h.admin;
  },
}));
vi.mock('@/lib/api-auth', () => ({ authenticateRequest: async () => h.auth }));
vi.mock('@/lib/cron-auth', () => ({ verifyCronAuth: () => h.cron }));
// Sender dependencies (as in the M598 handler tests).
vi.mock('@/lib/circuit-breaker', () => ({
  isCircuitOpen: () => false, recordSuccess: vi.fn(), recordFailure: vi.fn(), CircuitBreakerOpenError: class extends Error {},
}));
vi.mock('@/lib/channels/send-guard', () => ({
  assertMessagingAllowed: vi.fn().mockResolvedValue(undefined), MessagingSuspendedError: class extends Error {},
}));
vi.mock('@/lib/channels/phone-country', () => ({ resolveRecipientCountry: () => 'NG' }));
vi.mock('@/lib/channels/attempt-recording', () => ({
  createAttempt: (...a: unknown[]) => h.createAttempt(...a),
  updateAttemptContext: vi.fn().mockResolvedValue(undefined),
  markSending: vi.fn().mockResolvedValue(undefined), markAccepted: vi.fn().mockResolvedValue(undefined),
  markFailed: vi.fn().mockResolvedValue(undefined), markAmbiguous: vi.fn().mockResolvedValue(undefined),
  isAmbiguousTransportError: () => false,
  GateBlockError: class extends Error {}, AmbiguousSendError: class extends Error {}, WamidPersistenceError: class extends Error {},
}));
vi.mock('@/lib/messaging/reply-warnings', async orig => ({
  ...(await orig<typeof import('@/lib/messaging/reply-warnings')>()),
  maybeSendReplyWarning: (...a: unknown[]) => h.maybeWarn(...a),
}));

import { MetaCloudSender } from '@/lib/channels/message-sender';
import {
  replyBanner, replyCardLine, replyCardRows, replyCardTitle, replyWarningEmailHtml, replyWarningText, type ReplyStatus,
} from '@/lib/messaging/reply-warnings';
import { notifyReplyPriceChange, replyPriceLines, REPLY_PRICE_SUBJECT } from '@/lib/messaging/reply-price-notice';
import { GET as ownerStatus } from '@/app/api/messaging/reply-usage/route';
import { GET as adminView } from '@/app/api/admin/businesses/[id]/replies/route';
import { POST as topup } from '@/app/api/admin/businesses/[id]/replies/topup/route';
import { POST as setPrice } from '@/app/api/admin/businesses/[id]/replies/price/route';
import { POST as removePrice } from '@/app/api/admin/reply-prices/[id]/remove/route';
import { GET as priceCron } from '@/app/api/cron/reply-price-notices/route';
import { sendFailureText, REPLY_LIMIT_TOP_UP } from '@/lib/own-number-words';

const { maybeSendReplyWarning } = await vi.importActual<typeof import('@/lib/messaging/reply-warnings')>('@/lib/messaging/reply-warnings');

const BIZ = 'b0000000-0000-4000-a000-000000000602';
const CHANGE = '2027-01-05T09:00:00.123456+00:00';
const STEP = 'c0000000-0000-4000-a000-000000000602';
const OVERRIDE = 'd0000000-0000-4000-a000-000000000602';

const base: ReplyStatus = {
  active: true, pays_meta_itself: false, period_start: '2027-01-01T00:00:00+00:00', resets_at: '2027-02-01T00:00:00+00:00',
  plan: 'free', trial: false, used: 80, included: 100, topup: 0, grace_left: 100, currency: 'NGN', price_minor: 1300,
  credit_minor: 50000, soft: false, soft_until: null, level: '80',
};

beforeEach(() => {
  h.rpc.mockReset();
  h.sendEmail.mockReset().mockResolvedValue({ success: true, id: 'em_1' });
  h.owner = { email: 'owner@shop.example' };
  h.ownerReadError = null;
  h.reads = [];
  h.admin = { userId: 'admin-1', sessionId: 'sess-1', role: 'admin' };
  h.adminRoles = [];
  h.auth = { user: { id: 'u1' }, businessId: BIZ, service: { rpc: (...a: unknown[]) => h.rpc(...a) } };
  h.cron = null;
  h.after.mockReset();
  h.createAttempt.mockReset().mockResolvedValue('attempt-1');
  h.maybeWarn.mockReset().mockResolvedValue('sent');
});

describe('R-D3 approved words', () => {
  it('the card line and the 80% / 100% / credit-empty words, with the plan, price, date and grace', () => {
    expect(replyCardLine(base)).toBe('80 of 100 free replies used on your Free plan. Resets on 1 February 2027.');
    expect(replyCardLine({ ...base, plan: 'growth', used: 1000, included: 1000 })).toBe('1,000 of 1,000 free replies used on your Pro plan. Resets on 1 February 2027.');
    // The card rows (R-D1, R-P7): price (never the source), credit and never counted.
    expect(replyCardRows({ ...base, exempt_count: 1234, credit_minor: 245000, price_source: 'override' })).toEqual([
      'Each extra reply: ₦13.00 from your messaging credit.', 'Messaging credit: ₦2,450.00', 'Never counted this month: 1,234 replies']);
    expect(replyCardRows({ ...base, soft: true, soft_until: '2027-02-01T00:00:00Z', exempt_count: 0, credit_minor: 0 })[0])
      .toBe('Each extra reply: free this month, then ₦13.00 from 1 February 2027.');
    expect(replyCardRows({ ...base, price_minor: 0, exempt_count: 2, credit_minor: 0 })).toEqual(['Messaging credit: ₦0.00', 'Never counted this month: 2 replies']);
    expect(replyCardRows({ ...base, active: false })).toEqual([]);
    // A trial (Owner 2026-12-08): "during your trial", no monthly reset; grace stays per month; soft month unchanged.
    const trial = { ...base, trial: true, used: 240, included: 300, exempt_count: 5 };
    expect(replyCardTitle(trial)).toBe('WhatsApp replies during your trial');
    expect(replyCardTitle(base)).toBe('WhatsApp replies this month');
    expect(replyCardLine(trial)).toBe('240 of 300 free replies used during your trial.');
    expect(replyCardRows(trial)[2]).toBe('Never counted during your trial: 5 replies');
    expect(replyWarningText('80', trial)).toBe(
      "You've used 80% of your free WhatsApp replies during your trial. After 300, each extra reply costs ₦13.00 from your messaging credit.");
    expect(replyWarningText('100', trial)).toBe(
      "You've used all 300 free WhatsApp replies during your trial. Extra replies now cost ₦13.00 each from your messaging credit. Top up so your bot keeps replying, or upgrade your plan for more free replies.");
    expect(replyWarningText('no_credit', { ...trial, grace_left: 4 })).toContain('(up to 4 more replies this month)');
    expect(replyWarningText('80', { ...trial, soft: true, soft_until: '2027-02-01T00:00:00Z' })).toBe(
      "You've used 80% of your free WhatsApp replies during your trial. From 1 February 2027, extra replies will cost ₦13.00 each. This month they're free.");
    expect(replyWarningText('80', base)).toBe(
      "You've used 80% of your free WhatsApp replies this month. After 100, each extra reply costs ₦13.00 from your messaging credit.");
    expect(replyWarningText('100', base)).toBe(
      "You've used all 100 free WhatsApp replies this month. Extra replies now cost ₦13.00 each from your messaging credit. Top up so your bot keeps replying, or upgrade your plan for more free replies.");
    expect(replyWarningText('no_credit', { ...base, grace_left: 37 })).toBe(
      "Your messaging credit has run out. Your bot will still send receipts and help customers who are paying. It will finish orders already in progress for a short while (up to 37 more replies this month), but can't start new conversations until you top up.");
  });

  it('singular for 1, plural for 2 (Owner 2026-12-09): never counted, grace left, and the card line', () => {
    const trial = { ...base, trial: true, used: 1, included: 1 };
    expect(replyCardRows({ ...base, exempt_count: 1 })[2]).toBe('Never counted this month: 1 reply');
    expect(replyCardRows({ ...base, exempt_count: 2 })[2]).toBe('Never counted this month: 2 replies');
    expect(replyCardRows({ ...trial, exempt_count: 1 })[2]).toBe('Never counted during your trial: 1 reply');
    expect(replyCardRows({ ...trial, exempt_count: 2 })[2]).toBe('Never counted during your trial: 2 replies');
    expect(replyWarningText('no_credit', { ...base, grace_left: 1 })).toContain('(up to 1 more reply this month)');
    expect(replyWarningText('no_credit', { ...base, grace_left: 2 })).toContain('(up to 2 more replies this month)');
    expect(replyCardLine(trial)).toBe('1 of 1 free reply used during your trial.');
    expect(replyCardLine({ ...base, used: 1, included: 1 })).toBe('1 of 1 free reply used on your Free plan. Resets on 1 February 2027.');
    expect(replyCardLine({ ...trial, used: 1, included: 2 })).toBe('1 of 2 free replies used during your trial.');
    expect(replyCardLine({ ...base, used: 2, included: 2 })).toBe('2 of 2 free replies used on your Free plan. Resets on 1 February 2027.');
  });

  it('T-H12 the soft-month words; no credit-empty words in the soft month', () => {
    const soft = { ...base, soft: true, soft_until: '2027-02-01T00:00:00+00:00' };
    expect(replyWarningText('80', soft)).toBe(
      "You've used 80% of your free WhatsApp replies this month. From 1 February 2027, extra replies will cost ₦13.00 each. This month they're free.");
    expect(replyWarningText('100', soft)).toBe(
      "You've used all 100 free WhatsApp replies. This month extra replies are still free. From 1 February 2027 they will cost ₦13.00 each from your messaging credit.");
    expect(replyWarningText('no_credit', soft)).toBeNull();
  });

  it('no warning words with no price to quote, inactive, or at level ok', () => {
    expect(replyWarningText('80', { ...base, price_minor: 0 })).toBeNull();
    expect(replyWarningText('100', { ...base, currency: null })).toBeNull();
    expect(replyBanner({ ...base, level: 'ok' })).toBeNull();
    expect(replyBanner({ active: false, pays_meta_itself: true })).toBeNull();
    expect(replyCardLine({ active: false, pays_meta_itself: false })).toBeNull();
    expect(replyBanner({ ...base, level: '100' })).toMatchObject({ level: '100' });
  });

  it('the email: card title, the words escaped, Top up and Upgrade buttons', () => {
    const html = replyWarningEmailHtml("You've <b>");
    expect(html).toContain('WhatsApp replies this month');
    expect(html).toContain('You&#39;ve &lt;b&gt;');
    expect(html).toMatch(/href="[^"]*\/dashboard\/billing"[^>]*>Top up</);
    expect(html).toMatch(/href="[^"]*\/dashboard\/settings\?tab=account"[^>]*>Upgrade</);
  });
});

describe('T-H4 one warning email per claim', () => {
  const claimed = (level: string, status: ReplyStatus = base) => ({
    data: { claimed: true, level, claimed_at: '2027-01-20T10:00:00.123456+00:00', period_start: base.period_start, status }, error: null,
  });

  it('a claim sends one email with the approved words and a stable idempotency key', async () => {
    h.rpc.mockResolvedValueOnce(claimed('100', { ...base, level: '100' }));
    expect(await maybeSendReplyWarning(BIZ)).toBe('sent');
    expect(h.rpc).toHaveBeenCalledWith('svc_claim_reply_usage_warning', { p_business_id: BIZ });
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
    const mail = h.sendEmail.mock.calls[0][0];
    expect(mail).toMatchObject({ to: 'owner@shop.example', subject: 'WhatsApp replies this month',
      idempotencyKey: `reply-warning:${BIZ}:${base.period_start}:100` });
    expect(mail.html).toContain('Extra replies now cost ₦13.00 each');
  });

  it('a trial shop\'s email: the trial title as subject and heading, and the trial words', async () => {
    h.rpc.mockResolvedValueOnce(claimed('80', { ...base, trial: true, level: '80', used: 240, included: 300 }));
    expect(await maybeSendReplyWarning(BIZ)).toBe('sent');
    const mail = h.sendEmail.mock.calls[0][0];
    expect(mail.subject).toBe('WhatsApp replies during your trial');
    expect(mail.html).toContain('WhatsApp replies during your trial');
    expect(mail.html).toContain('free WhatsApp replies during your trial.');
  });

  it('no claim (already warned, or not due): no email', async () => {
    h.rpc.mockResolvedValueOnce({ data: { claimed: false }, error: null });
    expect(await maybeSendReplyWarning(BIZ)).toBe('not_due');
    h.rpc.mockResolvedValueOnce({ data: null, error: { message: 'down' } });
    expect(await maybeSendReplyWarning(BIZ)).toBe('not_due');
    expect(h.sendEmail).not.toHaveBeenCalled();
  });

  it('a failed or unconfirmed email gives the claim back exactly', async () => {
    for (const result of [{ success: false }, { success: true, dev: true }]) {
      h.rpc.mockReset().mockResolvedValueOnce(claimed('80')).mockResolvedValueOnce({ data: true, error: null });
      h.sendEmail.mockResolvedValueOnce(result);
      expect(await maybeSendReplyWarning(BIZ)).toBe('released');
      expect(h.rpc).toHaveBeenLastCalledWith('svc_release_reply_usage_warning', {
        p_business_id: BIZ, p_period_start: base.period_start, p_claimed_at: '2027-01-20T10:00:00.123456+00:00' });
    }
    h.rpc.mockReset().mockResolvedValueOnce(claimed('80'));
    h.sendEmail.mockRejectedValueOnce(new Error('network'));
    h.rpc.mockResolvedValueOnce({ data: null, error: { message: 'down' } });
    expect(await maybeSendReplyWarning(BIZ)).toBe('release_failed');
  });

  it('no owner email: nothing sent and the stamp kept (the banner still shows)', async () => {
    h.owner = null;
    h.rpc.mockResolvedValueOnce(claimed('80'));
    expect(await maybeSendReplyWarning(BIZ)).toBe('no_owner_email');
    expect(h.sendEmail).not.toHaveBeenCalled();
    expect(h.rpc).toHaveBeenCalledTimes(1);
  });

  it('a failed owner-email read is not "no address": nothing sent and the stamp given back', async () => {
    h.ownerReadError = { message: 'timeout' };
    h.rpc.mockResolvedValueOnce(claimed('80')).mockResolvedValueOnce({ data: true, error: null });
    expect(await maybeSendReplyWarning(BIZ)).toBe('released');
    expect(h.sendEmail).not.toHaveBeenCalled();
    expect(h.rpc).toHaveBeenLastCalledWith('svc_release_reply_usage_warning', expect.objectContaining({ p_business_id: BIZ }));
  });
});

describe('O3 price-change email (Owner-approved 2026-12-08)', () => {
  it('the approved words, with and without an end date; never a reason', () => {
    expect(replyPriceLines({ due: true, currency: 'NGN', price_minor: 700, starts_at: '2027-01-05T09:00:00Z' })).toEqual([
      "From 5 January 2027, each extra WhatsApp reply over your plan's free replies costs ₦7.00 from your messaging credit.",
    ]);
    expect(replyPriceLines({ due: true, currency: 'NGN', price_minor: 700, starts_at: '2027-01-05T09:00:00Z', ends_at: '2027-01-31T00:00:00Z', next_price_minor: 1300 })).toEqual([
      "From 5 January 2027, each extra WhatsApp reply over your plan's free replies costs ₦7.00 from your messaging credit.",
      'This price lasts until 31 January 2027. After that, each extra reply costs ₦13.00.',
    ]);
  });

  it('a due change is emailed with the subject and View billing button; the reason never reaches the email', async () => {
    h.rpc.mockResolvedValueOnce({ data: { due: true, currency: 'NGN', change_id: CHANGE, price_minor: 700, starts_at: '2027-01-05T09:00:00Z',
      ends_at: '2027-01-31T00:00:00Z', next_price_minor: 1300, previous_minor: 1300 }, error: null });
    expect(await notifyReplyPriceChange(BIZ)).toBe('sent');
    expect(h.rpc).toHaveBeenCalledWith('svc_claim_reply_price_change', { p_business_id: BIZ, p_seed_missing: false });
    const mail = h.sendEmail.mock.calls[0][0];
    expect(mail.subject).toBe(REPLY_PRICE_SUBJECT);
    expect(REPLY_PRICE_SUBJECT).toBe('Your extra WhatsApp reply price is changing');
    expect(mail.html).toContain('This price lasts until 31 January 2027. After that, each extra reply costs ₦13.00.');
    expect(mail.html).toMatch(/href="[^"]*\/dashboard\/billing"[^>]*>View billing</);
    expect(mail.idempotencyKey).toBe(`reply-price:${BIZ}:NGN:${CHANGE}`);
    // The same change retried after a late answer (the database keeps its id), checked at a later time: the key
    // is the same, the provider says already sent, and that counts as sent.
    h.rpc.mockResolvedValueOnce({ data: { due: true, currency: 'NGN', change_id: CHANGE, price_minor: 700, starts_at: new Date().toISOString(),
      ends_at: '2027-01-31T00:00:00Z', next_price_minor: 1300, previous_minor: 1300 }, error: null });
    h.sendEmail.mockResolvedValueOnce({ success: true, alreadySent: true });
    expect(await notifyReplyPriceChange(BIZ, true)).toBe('sent');
    expect(h.sendEmail.mock.calls[1][0].idempotencyKey).toBe(mail.idempotencyKey);
  });

  it('not due or seeded: no email; a failed email puts the previous price back', async () => {
    h.rpc.mockResolvedValueOnce({ data: { due: false }, error: null });
    expect(await notifyReplyPriceChange(BIZ)).toBe('not_due');
    h.rpc.mockResolvedValueOnce({ data: { due: false, seeded: true }, error: null });
    expect(await notifyReplyPriceChange(BIZ, true)).toBe('seeded');
    expect(h.sendEmail).not.toHaveBeenCalled();

    h.rpc.mockResolvedValueOnce({ data: { due: true, currency: 'NGN', change_id: CHANGE, price_minor: 1300, starts_at: '2027-01-05T09:00:00Z', ends_at: null, previous_minor: 700 }, error: null })
      .mockResolvedValueOnce({ data: true, error: null });
    h.sendEmail.mockResolvedValueOnce({ success: false });
    expect(await notifyReplyPriceChange(BIZ)).toBe('released');
    expect(h.rpc).toHaveBeenLastCalledWith('svc_release_reply_price_change',
      { p_business_id: BIZ, p_currency: 'NGN', p_price_minor: 1300, p_previous_minor: 700 });
  });

  it('a failed owner-email read gives the claim back, so the daily job retries', async () => {
    h.ownerReadError = { message: 'timeout' };
    h.rpc.mockResolvedValueOnce({ data: { due: true, currency: 'NGN', change_id: CHANGE, price_minor: 1300, starts_at: '2027-01-05T09:00:00Z', ends_at: null, previous_minor: 700 }, error: null })
      .mockResolvedValueOnce({ data: true, error: null });
    expect(await notifyReplyPriceChange(BIZ)).toBe('released');
    expect(h.sendEmail).not.toHaveBeenCalled();
    expect(h.rpc).toHaveBeenLastCalledWith('svc_release_reply_price_change',
      { p_business_id: BIZ, p_currency: 'NGN', p_price_minor: 1300, p_previous_minor: 700 });
  });

  it('the daily job: cron auth first, then each listed shop in seed mode', async () => {
    h.cron = NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    expect((await priceCron(new NextRequest('https://x.test/api/cron/reply-price-notices'))).status).toBe(401);
    expect(h.rpc).not.toHaveBeenCalled();
    h.cron = null;
    h.rpc.mockResolvedValueOnce({ data: [BIZ], error: null }).mockResolvedValueOnce({ data: { due: false, seeded: true }, error: null });
    const res = await priceCron(new NextRequest('https://x.test/api/cron/reply-price-notices'));
    expect(await res.json()).toEqual({ checked: 1, left: 0, seeded: 1 });
    expect(h.rpc).toHaveBeenNthCalledWith(1, 'svc_reply_price_notices_due', { p_limit: 200 });
    expect(h.rpc).toHaveBeenNthCalledWith(2, 'svc_claim_reply_price_change', { p_business_id: BIZ, p_seed_missing: true });
  });

  it('the daily job stops starting shops after its time budget; the rest wait for the next run', async () => {
    const ids = ['a', 'b', 'c', 'd'].map(c => `00000000-0000-4000-8000-00000000000${c}`);
    let clock = 0;
    const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    try {
      h.rpc.mockImplementation(async (fn: string) => {
        if (fn === 'svc_reply_price_notices_due') return { data: ids, error: null };
        clock += 25_000; // each shop takes 25 s (slow email)
        return { data: { due: false }, error: null };
      });
      const res = await priceCron(new NextRequest('https://x.test/api/cron/reply-price-notices'));
      expect(await res.json()).toEqual({ checked: 2, left: 2, not_due: 2 });
    } finally {
      now.mockRestore();
    }
  });
});

describe('R-D1 owner status route', () => {
  const req = () => new NextRequest(`https://x.test/api/messaging/reply-usage?businessId=${BIZ}`);

  it('a refused ownership check is returned as it is; no status read', async () => {
    h.auth = NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    expect((await ownerStatus(req())).status).toBe(403);
    expect(h.rpc).not.toHaveBeenCalled();
  });

  it('inactive shops (own number, counting off) get active:false only', async () => {
    h.rpc.mockResolvedValueOnce({ data: { active: false, pays_meta_itself: true }, error: null });
    expect(await (await ownerStatus(req())).json()).toEqual({ active: false });
  });

  it('active: the card words and the banner for the level now', async () => {
    h.rpc.mockResolvedValueOnce({ data: { ...base, level: '100', exempt_count: 37, credit_minor: 245000, price_source: 'override' }, error: null });
    const body = await (await ownerStatus(req())).json();
    expect(h.rpc).toHaveBeenCalledWith('svc_business_reply_status', { p_business_id: BIZ });
    expect(body).toMatchObject({
      active: true, title: 'WhatsApp replies this month',
      line: '80 of 100 free replies used on your Free plan. Resets on 1 February 2027.',
      info: 'Receipts, bills, refunds, delivery updates and security codes are never counted. Messages while a customer is paying are free, up to 30 a day per customer.',
      banner: { level: '100' },
      rows: ['Each extra reply: ₦13.00 from your messaging credit.', 'Messaging credit: ₦2,450.00', 'Never counted this month: 37 replies'],
    });
    expect(JSON.stringify(body)).not.toMatch(/override|price_source/);
    expect(body.banner.text).toContain("You've used all 100 free WhatsApp replies this month.");
  });

  it('a read error is a 500 with no numbers', async () => {
    h.rpc.mockResolvedValueOnce({ data: null, error: { message: 'down' } });
    expect((await ownerStatus(req())).status).toBe(500);
  });
});

describe('admin routes: role checked here, step-up in the database', () => {
  const params = (id: string) => ({ params: Promise.resolve({ id }) });
  const post = (body: unknown) => new NextRequest('https://x.test/api/admin/x', { method: 'POST', body: JSON.stringify(body) });

  it('every route asks for admin only; no admin is 403 with no database call', async () => {
    h.admin = null;
    expect((await adminView(new NextRequest('https://x.test/a'), params(BIZ))).status).toBe(403);
    expect((await topup(post({ replies: 5, reason: 'Pilot shop agreed', stepUpId: STEP }), params(BIZ))).status).toBe(403);
    expect((await setPrice(post({}), params(BIZ))).status).toBe(403);
    expect((await removePrice(post({}), params(OVERRIDE))).status).toBe(403);
    expect(h.adminRoles).toEqual(Array(4).fill(['admin']));
    expect(h.rpc).not.toHaveBeenCalled();
  });

  it('a top-up without a step-up is refused before the database', async () => {
    const res = await topup(post({ replies: 5, reason: 'Pilot shop agreed' }), params(BIZ));
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('step_up_required');
    expect(h.rpc).not.toHaveBeenCalled();
  });

  it('a top-up uses the admin id and session from the token, never the body', async () => {
    h.rpc.mockResolvedValueOnce({ data: { replies: 50, topup_total: 50, month: '2027-01-01T00:00:00Z' }, error: null });
    const res = await topup(post({ replies: 50, reason: 'Pilot shop agreed', stepUpId: STEP, adminId: 'evil', sessionId: 'evil' }), params(BIZ));
    expect(res.status).toBe(200);
    expect(h.rpc).toHaveBeenCalledWith('svc_add_business_reply_topup', {
      p_admin_id: 'admin-1', p_session_id: 'sess-1', p_business_id: BIZ, p_replies: 50, p_reason: 'Pilot shop agreed', p_step_up_id: STEP });
  });

  it('database refusals and step-up refusals in plain words', async () => {
    h.rpc.mockResolvedValueOnce({ data: null, error: { message: 'reply_topup_refused: replies_1_to_600' } });
    let res = await topup(post({ replies: 601, reason: 'Pilot shop agreed', stepUpId: STEP }), params(BIZ));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Enter between 1 and 600 free replies.', code: 'reply_topup_replies_1_to_600' });
    h.rpc.mockResolvedValueOnce({ data: null, error: { message: 'step_up_stale' } });
    res = await topup(post({ replies: 5, reason: 'Pilot shop agreed', stepUpId: STEP }), params(BIZ));
    expect((await res.json()).code).toBe('step_up_stale');
    h.rpc.mockResolvedValueOnce({ data: null, error: { message: 'reply_rate_refused: above_country_price' } });
    res = await setPrice(post({ currency: 'NGN', rateMinor: 2000, reason: 'Pilot discount agreed', endsAt: '2027-01-31T00:00:00Z', stepUpId: STEP }), params(BIZ));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("A shop price can't be higher than the country price.");
    h.rpc.mockResolvedValueOnce({ data: null, error: { message: 'something else' } });
    res = await removePrice(post({ reason: 'Pilot ended early', stepUpId: STEP }), params(OVERRIDE));
    expect(res.status).toBe(500);
  });

  it('a price set or removal queues the O3 check for that shop; a refused one does not', async () => {
    h.rpc.mockResolvedValueOnce({ data: { override_id: OVERRIDE, currency: 'NGN', rate_minor: 700 }, error: null });
    const res = await setPrice(post({ currency: 'NGN', rateMinor: 700, reason: 'Pilot discount agreed',
      startsAt: '2027-01-05T09:00:00Z', endsAt: '2027-01-31T00:00:00Z', stepUpId: STEP }), params(BIZ));
    expect(res.status).toBe(200);
    expect(h.rpc).toHaveBeenCalledWith('svc_set_business_reply_rate', {
      p_admin_id: 'admin-1', p_session_id: 'sess-1', p_business_id: BIZ, p_currency: 'NGN', p_rate_minor: 700,
      p_reason: 'Pilot discount agreed', p_starts_at: '2027-01-05T09:00:00Z', p_ends_at: '2027-01-31T00:00:00Z', p_step_up_id: STEP });
    expect(h.after).toHaveBeenCalledTimes(1);

    h.rpc.mockResolvedValueOnce({ data: { override_id: OVERRIDE, business_id: BIZ }, error: null })
      .mockResolvedValue({ data: { due: false }, error: null });
    expect((await removePrice(post({ reason: 'Pilot ended early', stepUpId: STEP }), params(OVERRIDE))).status).toBe(200);
    expect(h.after).toHaveBeenCalledTimes(2);
    await h.after.mock.calls[1][0];
    expect(h.rpc).toHaveBeenLastCalledWith('svc_claim_reply_price_change', { p_business_id: BIZ, p_seed_missing: false });

    h.rpc.mockReset().mockResolvedValueOnce({ data: null, error: { message: 'reply_rate_refused: already_removed' } });
    expect((await removePrice(post({ reason: 'Pilot ended early', stepUpId: STEP }), params(OVERRIDE))).status).toBe(409);
    expect(h.after).toHaveBeenCalledTimes(2);
  });

  it('the admin view counts never-counted replies by purpose, leaving out released (given back) replies', async () => {
    h.rpc.mockResolvedValueOnce({ data: { ...base }, error: null });
    const res = await adminView(new NextRequest('https://x.test/a'), params(BIZ));
    expect(res.status).toBe(200);
    const attempts = h.reads.filter(r => r[0] === 'message_send_attempts');
    expect(attempts.some(r => r[1] === 'eq' && r[2] === 'reply_allowance' && r[3] === 'exempt')).toBe(true);
    const disp = attempts.filter(r => r[1] === 'in' && r[2] === 'financial_disposition');
    expect(disp.length).toBeGreaterThan(0);
    for (const r of disp) expect(r[3]).toEqual(['reserved', 'charged']);
    expect((await res.json()).exemptByPurpose.payment_receipt).toBe(2);
  });

  it('a bad id is 404 before the database', async () => {
    expect((await topup(post({ replies: 5, reason: 'Pilot shop agreed', stepUpId: STEP }), params('not-a-uuid'))).status).toBe(404);
    expect((await adminView(new NextRequest('https://x.test/a'), params('x'))).status).toBe(404);
    expect(h.rpc).not.toHaveBeenCalled();
  });
});

describe('the sender queues a warning only when one may be due', () => {
  function sender() {
    const cloud = { sendText: vi.fn().mockResolvedValue({ messageId: 'wamid.1' }) };
    const s = new MetaCloudSender(cloud as never, {} as never);
    s.bindBusiness(BIZ);
    return { s, cloud };
  }

  it('authorized with warn_due: sent, then the warning is queued after the reply', async () => {
    h.rpc.mockResolvedValue({ data: { authorized: true, warn_due: true }, error: null });
    const { s, cloud } = sender();
    await s.sendText({ to: '2348031234602', text: 'hi', messageCategory: 'service' });
    expect(cloud.sendText).toHaveBeenCalled();
    await vi.waitFor(() => expect(h.after).toHaveBeenCalledTimes(1));
    await h.after.mock.calls[0][0];
    expect(h.maybeWarn).toHaveBeenCalledWith(BIZ);
  });

  it('authorized with warn_due but Meta refuses the reply: no warning (the reply is given back, so is the count)', async () => {
    h.rpc.mockResolvedValue({ data: { authorized: true, warn_due: true }, error: null });
    const { s, cloud } = sender();
    cloud.sendText.mockRejectedValueOnce(new Error('Cloud API error: 400 (invalid recipient)'));
    await expect(s.sendText({ to: '2348031234602', text: 'hi', messageCategory: 'service' })).rejects.toThrow('400');
    await new Promise(r => setTimeout(r, 50));
    expect(h.after).not.toHaveBeenCalled();
    expect(h.maybeWarn).not.toHaveBeenCalled();
  });

  it('no warn_due: nothing queued; a refused no-credit reply with warn_due queues the credit-empty email', async () => {
    h.rpc.mockResolvedValue({ data: { authorized: true, warn_due: false }, error: null });
    await sender().s.sendText({ to: '2348031234602', text: 'hi', messageCategory: 'service' });
    await new Promise(r => setTimeout(r, 50));
    expect(h.after).not.toHaveBeenCalled();
    expect(h.maybeWarn).not.toHaveBeenCalled();

    h.rpc.mockResolvedValue({ data: { authorized: false, reason: 'reply_limit_no_credit', warn_due: true }, error: null });
    const { s, cloud } = sender();
    await expect(s.sendText({ to: '2348031234602', text: 'hi', messageCategory: 'service' })).rejects.toThrow('reply_limit_no_credit');
    expect(cloud.sendText).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(h.after).toHaveBeenCalledTimes(1));
    await h.after.mock.calls[0][0];
    expect(h.maybeWarn).toHaveBeenCalledWith(BIZ);
  });

  it('a config fault is not a no-credit refusal: no warning, no customer notice code', async () => {
    h.rpc.mockResolvedValue({ data: { authorized: false, reason: 'reply_config_fault', cause: 'pricing_mismatch', warn_due: true }, error: null });
    const { s } = sender();
    const err = await s.sendText({ to: '2348031234602', text: 'hi', messageCategory: 'service' }).catch(e => e);
    expect(err.message).toBe('Financial authorization denied: reply_config_fault');
    await new Promise(r => setTimeout(r, 50));
    expect(h.after).not.toHaveBeenCalled();
    expect(h.maybeWarn).not.toHaveBeenCalled();
  });

  it('a warning that fails never reaches the send', async () => {
    h.maybeWarn.mockRejectedValue(new Error('boom'));
    h.rpc.mockResolvedValue({ data: { authorized: true, warn_due: true }, error: null });
    const { s, cloud } = sender();
    await s.sendText({ to: '2348031234602', text: 'hi', messageCategory: 'service' });
    await vi.waitFor(() => expect(h.after).toHaveBeenCalledTimes(1));
    await expect(h.after.mock.calls[0][0]).resolves.toBeUndefined();
    expect(cloud.sendText).toHaveBeenCalled();
  });
});

describe('T-H9 staff see "Top up to keep replying"', () => {
  it('the chat send refusal maps to the approved words', () => {
    expect(sendFailureText({ code: 'reply_limit_no_credit' })).toBe(REPLY_LIMIT_TOP_UP);
    expect(REPLY_LIMIT_TOP_UP).toBe('Top up to keep replying');
  });
});
