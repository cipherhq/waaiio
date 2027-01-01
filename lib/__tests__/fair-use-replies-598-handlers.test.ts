/**
 * M598 fair-use limit on replies — the TypeScript side (requirements r4.2 §11.2).
 *
 * - T-H13: the webhook turn reads the session once per shop per inbound message and sets
 *   `paying` and `flowActive`; a failed read gives false/false.
 * - T-H2 / T-H10: the sender stamps the purpose at insert (call-site purpose wins; a paying
 *   customer's reply is `payment_step`), and only allowlisted call sites pass an exempt purpose.
 * - T-H3: a `reply_limit_no_credit` refusal sends no crash reply; the customer gets one free
 *   notice, claimed in the database (once a day per shop).
 * - T-H1: the status webhook stores Meta's pricing after settlement, through the svc_ RPC only.
 * The SQL side is proven in fair-use-replies-598-db.test.ts (real PostgreSQL).
 */
import { readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ createAttempt: vi.fn(), authorize: vi.fn() }));

vi.mock('@/lib/logger', () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/circuit-breaker', () => ({
  isCircuitOpen: () => false, recordSuccess: vi.fn(), recordFailure: vi.fn(),
  CircuitBreakerOpenError: class extends Error {},
}));
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({ rpc: (...a: unknown[]) => h.authorize(...a) }),
}));
vi.mock('@/lib/channels/send-guard', () => ({
  assertMessagingAllowed: vi.fn().mockResolvedValue(undefined),
  MessagingSuspendedError: class extends Error {},
}));
vi.mock('@/lib/channels/phone-country', () => ({ resolveRecipientCountry: () => 'NG' }));
vi.mock('@/lib/channels/attempt-recording', () => ({
  createAttempt: (...a: unknown[]) => h.createAttempt(...a),
  updateAttemptContext: vi.fn().mockResolvedValue(undefined),
  markSending: vi.fn().mockResolvedValue(undefined),
  markAccepted: vi.fn().mockResolvedValue(undefined),
  markFailed: vi.fn().mockResolvedValue(undefined),
  markAmbiguous: vi.fn().mockResolvedValue(undefined),
  isAmbiguousTransportError: () => false,
  GateBlockError: class extends Error {},
  AmbiguousSendError: class extends Error {},
  WamidPersistenceError: class extends Error {},
}));

import { MetaCloudSender } from '@/lib/channels/message-sender';
import { BILLING_PURPOSES, EXEMPT_PURPOSES, isReplyLimitRefusal, REPLY_LIMIT_NO_CREDIT } from '@/lib/messaging/reply-fair-use';
import { assertMessagingAllowed, MessagingSuspendedError } from '@/lib/channels/send-guard';
import {
  createReplyTurn, installReplyTurn, replyLimitNotice, replyTurnFactsFor, transactionStepIds,
} from '@/lib/messaging/reply-turn';
import { replyRateCanonical, replyTopupCanonical, replyRateRemoveCanonical, replyRateTimestamp } from '@/lib/messaging/reply-fair-use-step-up';
import { isFinancialDenial, RefusedSendError } from '@/lib/bot/financial-denial';
import { PAYMENT_STEP_IDS } from '@/lib/messaging/customer-message-guard';

const BIZ = 'b0000000-0000-4000-a000-000000000598';
const CUSTOMER = '2348031234598';

type Session = { current_step: string | null; session_data: Record<string, unknown> } | null;

/** The bot_sessions read and the two RPCs the turn makes. */
function fakeDb(opts: { session?: Session; readError?: boolean; claim?: boolean; claimError?: boolean; name?: string } = {}) {
  const reads: Array<Record<string, unknown>> = [];
  const rpcs: Array<[string, unknown]> = [];
  const db = {
    from(table: string) {
      const filters: Record<string, unknown> = { table };
      const chain = {
        select: () => chain,
        eq: (k: string, v: unknown) => { filters[k] = v; return chain; },
        limit: () => chain,
        maybeSingle: async () => {
          reads.push(filters);
          if (table === 'businesses') return { data: { name: opts.name ?? 'Mama Put' }, error: null };
          if (opts.readError) return { data: null, error: { message: 'down' } };
          return { data: opts.session ?? null, error: null };
        },
      };
      return chain;
    },
    rpc: async (name: string, args: unknown) => {
      rpcs.push([name, args]);
      if (opts.claimError) return { data: null, error: { message: 'down' } };
      return { data: opts.claim ?? true, error: null };
    },
  };
  return { db: db as never, reads, rpcs };
}

beforeEach(() => {
  h.createAttempt.mockReset().mockResolvedValue('attempt-1');
  h.authorize.mockReset().mockResolvedValue({ data: { authorized: true }, error: null });
});

describe('T-H13 per-turn facts', () => {
  it('a transaction step is flowActive; menu browsing is not; a payment step is paying and flowActive', () => {
    expect(replyTurnFactsFor('select_ticket_type', {}, true)).toEqual({ paying: false, flowActive: true });
    expect(replyTurnFactsFor('select_capability', {}, true)).toEqual({ paying: false, flowActive: false });
    expect(replyTurnFactsFor('await_payment', {}, true)).toEqual({ paying: true, flowActive: true });
    expect(replyTurnFactsFor('select_capability', { payment_reference: 'r1' }, true)).toEqual({ paying: true, flowActive: true });
    expect(replyTurnFactsFor('select_ticket_type', {}, false)).toEqual({ paying: false, flowActive: false });
  });

  it('the step list: transaction flows only, never a step shared with a non-transaction flow, always the payment steps', () => {
    const ids = transactionStepIds();
    for (const id of ['select_ticket_type', 'add_to_cart', 'select_apartment', 'select_checkin']) expect(ids.has(id), id).toBe(true);
    for (const id of ['select_capability', 'queue_start', 'queue_collect_name']) expect(ids.has(id), id).toBe(false);
    for (const id of PAYMENT_STEP_IDS) expect(ids.has(id), id).toBe(true);
  });

  it('one session read per shop per inbound message, only for this customer; a failed read gives false/false', async () => {
    const { db, reads } = fakeDb({ session: { current_step: 'select_ticket_type', session_data: {} } });
    const turn = createReplyTurn(db, CUSTOMER);
    expect(await turn.hooks.facts(BIZ, `+${CUSTOMER}`)).toEqual({ paying: false, flowActive: true });
    expect(await turn.hooks.facts(BIZ, CUSTOMER)).toEqual({ paying: false, flowActive: true });
    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatchObject({ table: 'bot_sessions', whatsapp_number: CUSTOMER, business_id: BIZ, is_active: true });
    expect(await turn.hooks.facts(BIZ, '2348000000000')).toBeNull(); // the owner or staff: no facts
    const failed = createReplyTurn(fakeDb({ readError: true }).db, CUSTOMER);
    expect(await failed.hooks.facts(BIZ, CUSTOMER)).toEqual({ paying: false, flowActive: false });
  });
});

describe('T-H2 the sender stamps the purpose and flowActive at insert', () => {
  function sender(session: Session = null) {
    const cloud = { sendText: vi.fn().mockResolvedValue({ messageId: 'wamid.1' }), sendDocument: vi.fn().mockResolvedValue({ messageId: 'wamid.2' }) };
    const s = new MetaCloudSender(cloud as never, {} as never);
    s.bindBusiness(BIZ);
    const { db } = fakeDb({ session });
    s.replyTurn = createReplyTurn(db, CUSTOMER).hooks;
    return { s, cloud };
  }
  const inserted = () => h.createAttempt.mock.calls.at(-1)![1] as Record<string, unknown>;

  it('an ordinary reply in a transaction: no purpose, flowActive true', async () => {
    const { s } = sender({ current_step: 'select_ticket_type', session_data: {} });
    await s.sendText({ to: CUSTOMER, text: 'hi', messageCategory: 'service' });
    expect(inserted()).toMatchObject({ billingPurpose: undefined, flowActive: true });
  });

  it('a paying customer: payment_step; a call-site purpose wins', async () => {
    const { s } = sender({ current_step: 'await_payment', session_data: {} });
    await s.sendText({ to: CUSTOMER, text: 'pay here', messageCategory: 'service' });
    expect(inserted()).toMatchObject({ billingPurpose: 'payment_step', flowActive: true });
    await s.sendDocument({ to: CUSTOMER, documentUrl: 'https://x/r.pdf', filename: 'r.pdf', messageCategory: 'service', billingPurpose: 'payment_receipt' });
    expect(inserted()).toMatchObject({ billingPurpose: 'payment_receipt' });
  });

  it('payingCustomer (the quote payment link) is a payment-step reply; no turn means flowActive false', async () => {
    const cloud = { sendText: vi.fn().mockResolvedValue({ messageId: 'wamid.3' }) };
    const s = new MetaCloudSender(cloud as never, {} as never);
    s.bindBusiness(BIZ);
    await s.sendText({ to: CUSTOMER, text: 'link', messageCategory: 'service', payingCustomer: true });
    expect(inserted()).toMatchObject({ billingPurpose: 'payment_step', flowActive: false });
    await s.sendText({ to: CUSTOMER, text: 'cron', messageCategory: 'service' });
    expect(inserted()).toMatchObject({ billingPurpose: undefined, flowActive: false });
  });

  it('platform sends carry no purpose and no facts', async () => {
    const cloud = { sendText: vi.fn().mockResolvedValue({ messageId: 'wamid.4' }) };
    const s = new MetaCloudSender(cloud as never, {} as never);
    await s.sendPlatformText!({ to: CUSTOMER, text: 'notice' });
    expect(inserted()).toMatchObject({ attemptScope: 'platform', billingPurpose: undefined, flowActive: undefined });
  });
});

describe('T-H11 a suspended shop is not counted', () => {
  it('the suspension check refuses before authorization: no check_or_authorize_send, nothing sent, no notice', async () => {
    vi.mocked(assertMessagingAllowed).mockRejectedValueOnce(new MessagingSuspendedError(`Messaging suspended for business ${BIZ}`, 'suspended'));
    const cloud = { sendText: vi.fn().mockResolvedValue({ messageId: 'wamid.s' }) };
    const s = new MetaCloudSender(cloud as never, {} as never);
    s.bindBusiness(BIZ);
    const { db, rpcs } = fakeDb({ session: { current_step: 'select_ticket_type', session_data: {} } });
    const turn = installReplyTurn(s, db, CUSTOMER);
    const err = await s.sendText({ to: CUSTOMER, text: 'menu', messageCategory: 'service' }).catch(e => e);
    expect(err).toBeInstanceOf(MessagingSuspendedError);
    expect(isReplyLimitRefusal(err)).toBe(false);
    expect(h.authorize).not.toHaveBeenCalled(); // the only place a reply is counted
    expect(cloud.sendText).not.toHaveBeenCalled();
    await turn.finish(BIZ);
    expect(rpcs).toEqual([]); // no reply-limit notice is claimed for a suspended shop
  });
});

describe('the exempt list matches the current migration', () => {
  it('EXEMPT_PURPOSES (used by the over-limit test model) equals the SQL IN-list', () => {
    const sql = readFileSync(join(process.cwd(), 'supabase/migrations/653_genuine_check_billing_purpose.sql'), 'utf8');
    const m = /a\.billing_purpose IN \(([^)]*)\) THEN/.exec(sql);
    expect(m, 'exempt IN-list in M653').not.toBeNull();
    const fromSql = [...m![1].matchAll(/'([a-z_]+)'/g)].map(x => x[1]).sort();
    expect(fromSql).toEqual([...EXEMPT_PURPOSES].sort());
  });
});

describe('T-H3 refusal and the customer notice', () => {
  it('a reply_limit_no_credit refusal: nothing sent, a financial denial the bot treats quietly, and one claimed notice', async () => {
    h.authorize.mockResolvedValue({ data: { authorized: false, reason: REPLY_LIMIT_NO_CREDIT, cause: 'insufficient_allowance_balance' }, error: null });
    const cloud = { sendText: vi.fn().mockResolvedValue({ messageId: 'wamid.n' }) };
    const s = new MetaCloudSender(cloud as never, {} as never);
    s.bindBusiness(BIZ);
    const { db, rpcs } = fakeDb({ claim: true, name: 'Mama Put' });
    const turn = installReplyTurn(s, db, CUSTOMER);
    const err = await s.sendText({ to: CUSTOMER, text: 'menu', messageCategory: 'service' }).catch(e => e);
    expect(err.message).toBe('Financial authorization denied: reply_limit_no_credit');
    expect(isReplyLimitRefusal(err)).toBe(true);
    expect(isReplyLimitRefusal(new RefusedSendError(err, 'menu'))).toBe(true);
    expect(isFinancialDenial(err)).toBe(true);
    expect(cloud.sendText).not.toHaveBeenCalled();

    const platform = vi.spyOn(s, 'sendPlatformText').mockResolvedValue({ success: true, messageId: 'wamid.notice' });
    await turn.finish(BIZ);
    expect(rpcs).toEqual([['svc_claim_reply_limit_notice', { p_business_id: BIZ, p_phone: CUSTOMER }]]);
    expect(platform).toHaveBeenCalledWith({ to: CUSTOMER, text: "Mama Put can't reply on WhatsApp right now. Please try again later or contact them directly." });
    expect(s.replyTurn).toBeUndefined();
    expect(s.boundBusinessId).toBe(BIZ);
  });

  it('already told today (claim false) or the claim fails: no notice; no refusal: no claim at all', async () => {
    for (const opts of [{ claim: false }, { claimError: true }]) {
      const s = new MetaCloudSender({ sendText: vi.fn() } as never, {} as never);
      s.bindBusiness(BIZ);
      const { db } = fakeDb(opts);
      const turn = installReplyTurn(s, db, CUSTOMER);
      s.replyTurn!.refused(BIZ, CUSTOMER);
      const platform = vi.spyOn(s, 'sendPlatformText').mockResolvedValue({ success: true, messageId: 'wamid.notice' });
      await turn.finish(BIZ);
      expect(platform).not.toHaveBeenCalled();
    }
    const s = new MetaCloudSender({ sendText: vi.fn() } as never, {} as never);
    const { db, rpcs } = fakeDb();
    await installReplyTurn(s, db, CUSTOMER).finish(BIZ);
    expect(rpcs).toEqual([]);
  });

  it('a refusal for someone other than this customer (owner, staff) owes no notice', async () => {
    const { db, rpcs } = fakeDb();
    const s = new MetaCloudSender({ sendText: vi.fn() } as never, {} as never);
    const turn = installReplyTurn(s, db, CUSTOMER);
    s.replyTurn!.refused(BIZ, '2348000000000');
    await turn.finish(BIZ);
    expect(rpcs).toEqual([]);
  });

  it('the notice wording (R-D4, Q6 draft accepted)', () => {
    expect(replyLimitNotice('  Ada Shop ')).toBe("Ada Shop can't reply on WhatsApp right now. Please try again later or contact them directly.");
    expect(replyLimitNotice('')).toBe("This business can't reply on WhatsApp right now. Please try again later or contact them directly.");
  });

  it('the bot returns quietly on this refusal instead of its own notice (source)', () => {
    const src = readFileSync('lib/bot/bot.service.ts', 'utf8');
    const quiet = src.indexOf('if (isReplyLimitRefusal(err))');
    expect(quiet).toBeGreaterThan(0);
    expect(quiet).toBeLessThan(src.indexOf('if (isFinancialDenial(err))', quiet));
  });
});

describe('step-up text matches the database', () => {
  it('sorted keys, trimmed reason, whole-second UTC times', () => {
    expect(replyTopupCanonical({ replies: 600, reason: ' Pilot shop ' })).toBe('{"reason":"Pilot shop","replies":600}');
    expect(replyRateRemoveCanonical({ reason: 'Ended early' })).toBe('{"reason":"Ended early"}');
    expect(replyRateTimestamp('2026-12-08T10:11:12.987Z')).toBe('2026-12-08T10:11:12Z');
    expect(replyRateCanonical({ currency: 'NGN', rateMinor: 7, reason: 'r', startsAt: '2026-12-08T10:00:00.5Z', endsAt: '2026-12-31T00:00:00Z' }))
      .toBe('{"currency":"NGN","ends_at":"2026-12-31T00:00:00Z","rate_minor":7,"reason":"r","starts_at":"2026-12-08T10:00:00Z"}');
  });
});

describe('T-H2 / T-H10 source allowlist of purposes', () => {
  /** Every file that sets a purpose. A new one fails here until it is reviewed. */
  const ALLOWED: Record<string, string[]> = {
    bill_sent: [
      'app/api/bookings/request-balance/route.ts',
      'app/api/contracts/bulk-send/route.ts', // #1710 PR A: contract signature request text, as contracts/send
      'app/api/contracts/resend/route.ts', // #1710 PR A: contract signature request text, as contracts/send
      'app/api/contracts/send/route.ts',
      'app/api/cron/balance-reminder/route.ts', // #1710 PR A: balance-due reminder, as bookings/request-balance
      'app/api/cron/expire-transfers/route.ts',
      'app/api/dashboard/pending-transfers/[id]/route.ts', // #1710: transfer-rejected notices, as expire-transfers
      'app/api/invoices/send/route.ts',
      'app/api/orders/request-balance/route.ts', // #1710 PR A: order balance request, as bookings/request-balance
      'app/api/payment-request/send/route.ts', 'app/api/waivers/sign/route.ts',
      'lib/channels/invoice-template.ts', // exact invoice-only template and service reply payloads
    ],
    delivery_update: ['lib/rider-dispatch/customer-updates.ts', // rider dispatch slice C: customer delivery updates (X5)
      'lib/waaiio-delivery/jobs/inbound.ts', // M688 PR-5b: customer "Report a problem" reply + thanks (W-D31)
      'lib/waaiio-delivery/jobs/sender.ts'], // M617: Waaiio Delivery customer updates W-D11, W-D20–W-D22 (WD-S13)
    genuine_check: [
      'lib/bot/bot.service.ts', // Verify result and service reply dispatch
      'lib/bot/flows/executor.ts', // F15b fixed ask-code prompt
      'lib/channels/message-sender.ts', // M653 dedicated admission
      'lib/genuine/bot-menu.ts', // Read-only purpose/rollout readiness; does not dispatch
    ],
    paid_check: ['lib/bot/bot.service.ts'],
    payment_receipt: [
      'app/api/dashboard/pending-transfers/[id]/approve/route.ts',
      'app/api/dashboard/pending-transfers/[id]/route.ts', // #1710: non-order transfer confirmed notice
      'lib/bot/flows/shared/post-completion.ts',
      'lib/bot/flows/shared/send-tickets.ts', 'lib/bot/transaction-followups.ts',
      'lib/payments/late-payment-customer-notice.ts', // L4 F16: notice about the customer's own late payment
      'lib/payments/send-confirmation.ts',
    ],
    payment_step: ['lib/channels/message-sender.ts'],
    refund: [
      'app/api/dashboard/pending-transfers/[id]/approve/route.ts', 'lib/bot/handlers/refund-request.ts',
      'lib/events/event-cancellation-notifications.ts', 'lib/refund-requests/reject-customer-notice.ts',
      'lib/waaiio-delivery/refunds.ts', // M609: W-D30 Waaiio Delivery refund notice to the customer
    ],
    security: ['app/api/contracts/otp/send/route.ts'],
    // Feedback page reply (M621): a merchant-typed reply to a customer, counted like the Chat inbox.
    staff_chat: ['app/api/chat/send/route.ts', 'lib/feedback/send-reply.ts'],
  };

  function files(dir: string, out: string[] = []): string[] {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name === '__tests__' || name.startsWith('.')) continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) files(p, out);
      else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(p);
    }
    return out;
  }

  it('each purpose appears only in its allowlisted files (literal, ternary, constant or wrapper)', () => {
    const found: Record<string, Set<string>> = {};
    const literal = new RegExp(`'(${BILLING_PURPOSES.join('|')})'`, 'g');
    for (const f of [...files('app'), ...files('lib'), ...files('components'), ...files('supabase/functions')]) {
      if (f === join('lib', 'messaging', 'reply-fair-use.ts')) continue; // the list itself
      for (const line of readFileSync(f, 'utf8').split('\n')) {
        if (!/billing_?[pP]urpose|BillingPurpose/.test(line)) continue;
        for (const m of line.matchAll(literal)) (found[m[1]] ??= new Set()).add(f);
      }
    }
    expect(Object.fromEntries(Object.entries(found).sort().map(([k, v]) => [k, [...v].sort()]))).toEqual(ALLOWED);
  });

  /** Every send call in a file: the call text, from the method name to its closing parenthesis. */
  function sendCalls(src: string): string[] {
    const calls: string[] = [];
    const re = /(\.send(Text|Document|Buttons|List|Image|Audio|Template)\s*\(|\bsendOrEmail\s*\(|\bsendBotText\s*\(|\bsendSessionLocalizedText\s*\()/g;
    for (const m of src.matchAll(re)) {
      let i = m.index! + m[0].length, depth = 1;
      while (i < src.length && depth) { const c = src[i++]; if (c === '(') depth++; else if (c === ')') depth--; }
      calls.push(src.slice(m.index, i).replace(/\s+/g, ' '));
    }
    return calls;
  }

  /**
   * Payment, receipt, refund and bill files. Every send in them must carry a purpose, except the ones named
   * here with the reason they are ordinary counted messages. A new untagged send fails this test.
   */
  const MONEY_FILES: Record<string, Array<[string, string]>> = {
    'lib/payments/send-confirmation.ts': [],
    'lib/bot/flows/shared/send-tickets.ts': [],
    'lib/bot/flows/shared/post-completion.ts': [
      ['text: translatedLoyalty ?? await t(loyaltyMsg)', 'loyalty points earned: not a receipt'],
      ['text: await t(loyaltyMsg)', 'loyalty points earned (second path): not a receipt'],
      ['.sendText({ to, text })', 'merchant-authored automation rule text, deliberately no category'],
    ],
    'app/api/bookings/request-balance/route.ts': [],
    'app/api/dashboard/pending-transfers/[id]/approve/route.ts': [],
    'app/api/dashboard/pending-transfers/[id]/route.ts': [],
    'app/api/invoices/send/route.ts': [],
    'lib/channels/invoice-template.ts': [],
    'app/api/payment-request/send/route.ts': [],
    'app/api/contracts/send/route.ts': [],
    'app/api/contracts/otp/send/route.ts': [],
    'app/api/waivers/sign/route.ts': [['text: ownerMsg', 'copy to the shop owner, not the customer']],
    'app/api/cron/expire-transfers/route.ts': [],
    'lib/refund-requests/reject-customer-notice.ts': [],
    'lib/events/event-cancellation-notifications.ts': [],
    'lib/bot/transaction-followups.ts': [['updates.confirm', 'opt-in question for updates, not part of the receipt']],
  };

  it('no untagged send in the payment, receipt, refund and bill files', () => {
    for (const [file, allowed] of Object.entries(MONEY_FILES)) {
      const untagged = sendCalls(readFileSync(file, 'utf8')).filter(c => !/billingPurpose/.test(c));
      const left = [...untagged];
      for (const [needle, reason] of allowed) {
        const i = left.findIndex(c => c.includes(needle));
        expect(i, `${file}: expected the untagged send "${needle}" (${reason})`).toBeGreaterThanOrEqual(0);
        left.splice(i, 1);
      }
      expect(left, `${file}: untagged sends`).toEqual([]);
    }
  });

  it('the stale "I\'ve Paid" recovery: every reply is paid_check', () => {
    const src = readFileSync('lib/bot/bot.service.ts', 'utf8');
    const start = src.indexOf("// ── #197: Stale \"I've Paid\" button recovery ──");
    const end = src.indexOf("logger.error('[BOT] Stale payment recovery error (non-fatal):'", start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const calls = sendCalls(src.slice(start, end));
    expect(calls.length).toBe(10);
    for (const c of calls) expect(c, c).toMatch(/PAID_CHECK/);
    expect(src.slice(start, end)).toContain("const PAID_CHECK: BillingPurpose = 'paid_check';");
  });

  it('the bot refund request: every reply goes through the refund-tagged sender', () => {
    const src = readFileSync('lib/bot/handlers/refund-request.ts', 'utf8');
    expect(src).toContain("const refundSender = withBillingPurpose(messageSender, 'refund');");
    expect(src).toContain("const refundText = (to: string, text: string) => sendText(to, text, { billingPurpose: 'refund' });");
    expect(src).toContain('await handleRefundSelect(supabase, refundSender, refundText, session, from, input, lang);');
    expect(src).toContain('await handleRefundReason(supabase, refundSender, refundText, session, from, input, lang);');
    // In the entry function the caller's sender and text function are used only to build the tagged ones.
    const start = src.indexOf('export async function handleRefundRequest(');
    const body = src.slice(src.indexOf(': Promise<void> {', start), src.indexOf('\n}\n', start));
    expect(body.match(/\bmessageSender\b/g)).toHaveLength(1);
    expect(body.match(/\bsendText\(/g)).toHaveLength(1);
  });

  it('payment_step is set by the sender only, from the turn facts or payingCustomer', () => {
    const src = readFileSync('lib/channels/message-sender.ts', 'utf8');
    expect(src).toContain("params.billingPurpose ?? (turnFacts?.paying || options?.payingCustomer ? 'payment_step' : undefined)");
  });

  it('T-H10 the edge-function and SMS attempt creators pass no purpose', () => {
    for (const f of ['supabase/functions/_shared/attempt-recording.ts', 'lib/sms/send.ts']) {
      expect(readFileSync(f, 'utf8'), f).not.toMatch(/billing_purpose|billingPurpose|flow_active/);
    }
  });
});

describe('T-H1 status webhook stores Meta pricing', () => {
  const src = readFileSync('app/api/webhook/meta-cloud/route.ts', 'utf8');
  it('after settlement, through the svc_ RPC only, never touching settlement', () => {
    const settle = src.indexOf("supabase.rpc('settle_message_cost', { p_attempt_id: attempt.id, p_outcome: 'released' })");
    const record = src.indexOf("supabase.rpc('svc_record_message_pricing'");
    expect(settle).toBeGreaterThan(0);
    expect(record).toBeGreaterThan(settle);
    expect(src).toContain('p_attempt_id: attempt.id, p_phone_number_id: phoneNumberId, p_pricing: status.pricing');
    expect(src).not.toMatch(/\.from\('message_send_attempts'\)\s*\.update\(\{\s*meta_/);
  });
});
