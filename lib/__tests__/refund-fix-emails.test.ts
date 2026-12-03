/**
 * Refund fix PR 6a (AT-24), handler level: the senders' own rules around the
 * database answers (the answers themselves are proven on real PostgreSQL in
 * refund-fix-emails.pg.test.ts).
 *
 * - Nothing is sent or claimed while ENABLE_PAYOUTS is not 'true' (B20).
 * - No W10, W13 or N32 to a shop on split payments (F66).
 * - W10 only when the refund went through (not declined or failed) or the
 *   outside refund was recorded; "week already has a payout" sends nothing;
 *   without a new payout the second sentence is the "later payout" one.
 * - Switch-on: W13, N32 or N36 by the database's answer; refused, even or
 *   split shops get nothing.
 * - The rejection email carries W11, or N16 when withheld; the transfer
 *   failure email carries W12; the older "retried in the next cycle" email is
 *   gone.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';

const m = vi.hoisted(() => ({
  mails: [] as { to: string; subject: string; html: string; idempotencyKey?: string }[],
  rpc: [] as [string, Record<string, unknown>][],
  answers: {} as Record<string, unknown>,
  rows: {} as Record<string, Record<string, unknown>>,
  shops: [] as Record<string, unknown>[],
  /** The platform payouts_on mark: its claimed_at is the switch-on time. */
  switchedOnAt: '' as string,
  payoutsOnStatus: 'already_sent' as string,
  /** List reads by table (filters are not applied by the stand-in). */
  lists: {} as Record<string, Record<string, unknown>[]>,
  claimAnswer: null as null | ((a: Record<string, unknown>) => Record<string, unknown> | null),
  sendOk: true,
  /** Counts for head:true reads, by table. */
  counts: {} as Record<string, number>,
  /** The in/or filters each read used, as "table.method(args)". */
  filters: [] as string[],
}));
vi.mock('@/lib/email/client', () => ({ sendEmail: async (x: { to: string; subject: string; html: string; idempotencyKey?: string }) => { m.mails.push(x); return { success: m.sendOk }; } }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn() }));
vi.mock('@/lib/payouts/shop-figures', () => ({ shopFigures: async () => m.shops }));

import {
  sendRefundDebtEmail, sendPayoutChangedEmails, sendSwitchOnEmails, w10Email, sendApprovedRefundEmail,
  sendHeldBackDebtEmails, retryUnsentMarks, recheckUncheckedRefunds,
} from '@/lib/payouts/refund-emails';
import { payoutRejectedEmail, payoutTransferFailureEmail } from '@/lib/email/templates';

/** A stand-in service client: rpc answers by name; single-row reads by "table:id"; list reads from m.lists. */
function service() {
  return {
    rpc: async (name: string, args: Record<string, unknown>) => {
      m.rpc.push([name, args]);
      if (name === 'svc_claim_email_mark') {
        if (args.p_kind === 'payouts_on') return { data: { status: m.payoutsOnStatus, mark_id: 'po-1', claimed_at: m.switchedOnAt }, error: null };
        return { data: m.claimAnswer?.(args) ?? { status: 'claimed', mark_id: 'mark-1' }, error: null };
      }
      if (name === 'svc_stamp_email_mark' || name === 'svc_set_email_mark_payload') return { data: true, error: null };
      // As the SQL: split shops and shops with no currency are never candidates; here the test
      // shops that still owe or are refused stand for "has refunds the email could be about".
      if (name === 'svc_switch_on_candidates') {
        return { data: m.shops.filter((x) => x.payout_mode !== 'direct_split' && x.currency && ('refused' in x || Number(x.debt) > 0))
          .map((x) => ({ business_id: x.business_id, currency: x.currency })), error: null };
      }
      const answer = m.answers[name];
      return { data: (typeof answer === 'function' ? (answer as (a: Record<string, unknown>) => unknown)(args) : answer) ?? null, error: null };
    },
    from: (table: string) => {
      let id = '';
      const list = async () => ({ data: m.lists[table] ?? [], error: null, count: m.counts[table] ?? null });
      const q: Record<string, unknown> = {};
      for (const f of ['select', 'neq', 'is', 'lt', 'gte', 'not', 'order']) q[f] = () => q;
      for (const f of ['in', 'or']) q[f] = (...a: unknown[]) => { m.filters.push(`${table}.${f}(${JSON.stringify(a)})`); return q; };
      q.eq = (col: string, v: string) => { if (col === 'id') id = v; return q; };
      q.single = async () => ({ data: m.rows[`${table}:${id}`] ?? null, error: m.rows[`${table}:${id}`] ? null : { message: 'not found' } });
      q.limit = list;
      q.range = list;
      q.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => list().then(res, rej);
      return q;
    },
  } as never;
}
const plain = (t: string) => t.replace(/[  ]/g, ' ');
/** Claimed marks, without the platform payouts_on mark (every sender reads the switch-on time first). */
const claims = () => m.rpc.filter(([n, a]) => n === 'svc_claim_email_mark' && a.p_kind !== 'payouts_on').map(([, a]) => a);
const payloads = () => m.rpc.filter(([n]) => n === 'svc_set_email_mark_payload').map(([, a]) => a);

beforeEach(() => {
  process.env.ENABLE_PAYOUTS = 'true';
  m.mails.length = 0; m.rpc.length = 0; m.answers = {}; m.shops = []; m.lists = {}; m.claimAnswer = null; m.sendOk = true; m.counts = {}; m.filters = [];
  m.switchedOnAt = '2026-11-01T00:00:00Z'; m.payoutsOnStatus = 'already_sent'; // payouts switched on before these refunds
  m.rows = {
    'businesses:shop-1': { name: 'Mama Put', owner_id: 'owner-1', payout_mode: 'platform_managed' },
    'businesses:split-1': { name: 'Split Shop', owner_id: 'owner-2', payout_mode: 'direct_split' },
    'profiles:owner-1': { email: 'owner@shop.test' },
    'profiles:owner-2': { email: 'split@shop.test' },
  };
});

describe('W13 / N32 at the time of the refund', () => {
  it('payouts off: no database call, nothing claimed or sent', async () => {
    process.env.ENABLE_PAYOUTS = 'false';
    expect(await sendRefundDebtEmail(service(), 'r1')).toBe('off');
    expect(m.rpc).toEqual([]);
    expect(m.mails).toEqual([]);
  });

  it('N32 and W13 texts from the database answer; the mark is per refund', async () => {
    m.answers.svc_refund_debt_email = { kind: 'N32', business_id: 'shop-1', currency: 'NGN', refund_amount: 100000, debt: 1600, fee: 1600 };
    expect(await sendRefundDebtEmail(service(), 'r1')).toBe('sent');
    expect(plain(m.mails[0].subject)).toBe('A refund of NGN 100,000 was made before we paid you for that sale. Your payment provider keeps its fee of NGN 1,600, which will come out of your next payouts.');
    expect(claims()).toEqual([{ p_kind: 'N32', p_refund_id: 'r1', p_business_id: 'shop-1', p_currency: 'NGN', p_payout_id: null }]);
    m.answers.svc_refund_debt_email = { kind: 'W13', business_id: 'shop-1', currency: 'NGN', refund_amount: 100000, debt: 97000, fee: 1600 };
    await sendRefundDebtEmail(service(), 'r2');
    expect(plain(m.mails[1].subject)).toBe('A refund of NGN 100,000 was made after we paid you for that sale. NGN 97,000 will come out of your next payouts.');
  });

  it('no held sale: nothing; no email for this refund, or a shop on split payments: recorded as checked (never emailed later), nothing sent', async () => {
    m.answers.svc_refund_debt_email = { kind: null };
    expect(await sendRefundDebtEmail(service(), 'r1')).toBe('skipped');
    expect(claims()).toEqual([]);
    m.answers.svc_refund_debt_email = { kind: null, business_id: 'shop-1', currency: 'NGN' };
    expect(await sendRefundDebtEmail(service(), 'r2')).toBe('skipped');
    m.answers.svc_refund_debt_email = { kind: 'W13', business_id: 'split-1', currency: 'NGN', refund_amount: 1, debt: 1, fee: 0 };
    expect(await sendRefundDebtEmail(service(), 'r3')).toBe('skipped');
    expect(claims()).toEqual([
      { p_kind: 'debt_checked', p_refund_id: 'r2', p_business_id: 'shop-1', p_currency: 'NGN', p_payout_id: null },
      { p_kind: 'debt_checked', p_refund_id: 'r3', p_business_id: 'split-1', p_currency: 'NGN', p_payout_id: null },
    ]);
    expect(m.mails).toEqual([]);
  });
});

describe('W10 after a rebuild', () => {
  beforeEach(() => {
    m.rows['business_payouts:stopped-1'] = { id: 'stopped-1', business_id: 'shop-1', currency: 'NGN', net_amount: 95400 };
    m.rows['business_payouts:new-1'] = { net_amount: 56600 };
  });

  it('the refund went through: subject and text with the new amount; the mark is per stopped payout', async () => {
    m.rows['refunds:r1'] = { status: 'success', created_at: '2026-11-10T00:00:00Z' };
    expect(await sendPayoutChangedEmails(service(), { refundId: 'r1' }, [{ stopped_payout_id: 'stopped-1', result: 'rebuilt', payout_id: 'new-1' }])).toEqual(['sent']);
    expect(m.mails[0].subject).toBe('Your payout changed: Mama Put');
    expect(plain(m.mails[0].html)).toContain('A refund was made while your payout of NGN 95,400 was waiting. The new amount is NGN 56,600. There is nothing to do.');
    expect(claims()).toEqual([{ p_kind: 'W10', p_refund_id: null, p_business_id: 'shop-1', p_currency: 'NGN', p_payout_id: 'stopped-1' }]);
  });

  it('no new payout yet: the "later payout" sentence; "this week already has a payout": nothing', async () => {
    m.rows['refunds:r1'] = { status: 'success', created_at: '2026-11-10T00:00:00Z' };
    await sendPayoutChangedEmails(service(), { refundId: 'r1' }, [
      { stopped_payout_id: 'stopped-1', result: 'waiting', reason: 'below_minimum' },
      { stopped_payout_id: 'stopped-1', result: 'waiting', reason: 'week_exists' },
    ]);
    expect(m.mails).toHaveLength(1);
    expect(plain(m.mails[0].html)).toContain('A refund was made while your payout of NGN 95,400 was waiting. The remaining amount will be in a later payout. There is nothing to do.');
    expect(w10Email('X', 'NGN 1', null).text).toBe('A refund was made while your payout of NGN 1 was waiting. The remaining amount will be in a later payout. There is nothing to do.');
  });

  it('declined or failed refund: no W10; an outside refund only once recorded', async () => {
    for (const status of ['declined', 'failed']) {
      m.rows['refunds:r1'] = { status, created_at: '2026-11-10T00:00:00Z' };
      expect(await sendPayoutChangedEmails(service(), { refundId: 'r1' }, [{ stopped_payout_id: 'stopped-1', result: 'rebuilt', payout_id: 'new-1' }])).toEqual(['skipped']);
    }
    m.rows['outside_refund_events:e1'] = { state: 'closed', created_at: '2026-11-10T00:00:00Z' };
    expect(await sendPayoutChangedEmails(service(), { eventId: 'e1' }, [{ stopped_payout_id: 'stopped-1', result: 'rebuilt', payout_id: 'new-1' }])).toEqual(['skipped']);
    m.rows['outside_refund_events:e1'] = { state: 'recorded', created_at: '2026-11-10T00:00:00Z' };
    expect(await sendPayoutChangedEmails(service(), { eventId: 'e1' }, [{ stopped_payout_id: 'stopped-1', result: 'rebuilt', payout_id: 'new-1' }])).toEqual(['sent']);
    expect(m.mails).toHaveLength(1);
  });

  it('B20: a payout stopped before payouts were switched on (or before the switch-on run) never gets a W10 later', async () => {
    m.rows['refunds:r1'] = { status: 'success', created_at: '2026-10-20T00:00:00Z' };
    expect(await sendPayoutChangedEmails(service(), { refundId: 'r1' }, [{ stopped_payout_id: 'stopped-1', result: 'rebuilt', payout_id: 'new-1' }])).toEqual(['skipped']);
    // Not switched on before: the first sender claims the switch-on time now, so an older refund still gets none.
    m.switchedOnAt = new Date().toISOString(); m.payoutsOnStatus = 'claimed';
    m.rows['refunds:r1'] = { status: 'success', created_at: '2026-11-10T00:00:00Z' };
    expect(await sendPayoutChangedEmails(service(), { refundId: 'r1' }, [{ stopped_payout_id: 'stopped-1', result: 'rebuilt', payout_id: 'new-1' }])).toEqual(['skipped']);
    expect(m.mails).toEqual([]);
  });

  it('payouts off or a split shop: nothing', async () => {
    m.rows['refunds:r1'] = { status: 'success', created_at: '2026-11-10T00:00:00Z' };
    process.env.ENABLE_PAYOUTS = 'false';
    expect(await sendPayoutChangedEmails(service(), { refundId: 'r1' }, [{ stopped_payout_id: 'stopped-1', result: 'rebuilt', payout_id: 'new-1' }])).toEqual([]);
    process.env.ENABLE_PAYOUTS = 'true';
    m.rows['business_payouts:stopped-1'] = { id: 'stopped-1', business_id: 'split-1', currency: 'NGN', net_amount: 95400 };
    expect(await sendPayoutChangedEmails(service(), { refundId: 'r1' }, [{ stopped_payout_id: 'stopped-1', result: 'rebuilt', payout_id: 'new-1' }])).toEqual(['skipped']);
    expect(m.mails).toEqual([]);
  });
});

describe('switch-on', () => {
  it('W13, N32 and N36 by the database answer; refused, even and split shops get nothing; payouts off does nothing', async () => {
    m.shops = [
      { business_id: 'shop-1', name: 'Mama Put', payout_mode: 'platform_managed', currency: 'NGN', owed_now: -4800, debt: 4800 },
      { business_id: 'shop-2', name: 'Even', payout_mode: 'platform_managed', currency: 'NGN', owed_now: 0, debt: 0 },
      { business_id: 'shop-3', name: 'Refused', payout_mode: 'platform_managed', currency: 'NGN', refused: 'old_records' },
      { business_id: 'split-1', name: 'Split Shop', payout_mode: 'direct_split', currency: 'NGN', owed_now: -100, debt: 100 },
    ];
    m.answers.svc_switch_on_email = (a: Record<string, unknown>) => (a.p_business_id === 'shop-3'
      ? { kind: null, refused: 'old_records', pending_refunds: 1 } : { kind: 'N36', count: 3, total_fee: 4800, debt: 4800 });
    // The refused shop has a refund the email could still be about: the run stays open (not stamped).
    expect(await sendSwitchOnEmails(service())).toEqual({ ran: true, sent: 1, skipped: 0, failed: 0, open: 1 });
    expect(plain(m.mails[0].subject)).toBe('3 refunds were made before we paid you for those sales. Your payment provider keeps its fees of NGN 4,800 in total, which will come out of your next payouts.');
    expect(m.rpc.filter(([n]) => n === 'svc_switch_on_email').map(([, a]) => a)).toEqual([
      { p_business_id: 'shop-1', p_currency: 'NGN' }, { p_business_id: 'shop-3', p_currency: 'NGN' }]);
    expect(claims()).toEqual([
      { p_kind: 'switch_on_run', p_refund_id: null, p_business_id: null, p_currency: null, p_payout_id: null },
      { p_kind: 'switch_on', p_refund_id: null, p_business_id: 'shop-1', p_currency: 'NGN', p_payout_id: null },
    ]);

    m.mails.length = 0;
    m.answers.svc_switch_on_email = { kind: 'W13', refund_amount: 100000, debt: 97000 };
    await sendSwitchOnEmails(service());
    expect(plain(m.mails[0].subject)).toBe('A refund of NGN 100,000 was made after we paid you for that sale. NGN 97,000 will come out of your next payouts.');

    m.mails.length = 0; m.rpc.length = 0;
    process.env.ENABLE_PAYOUTS = 'false';
    expect(await sendSwitchOnEmails(service())).toEqual({ ran: false, sent: 0, skipped: 0, failed: 0, open: 0 });
    expect(m.rpc).toEqual([]);
  });

  it('once ever: when the run mark is already taken, nothing else is read or sent', async () => {
    m.shops = [{ business_id: 'shop-1', name: 'Mama Put', payout_mode: 'platform_managed', currency: 'NGN', owed_now: -1600, debt: 1600 }];
    m.answers.svc_switch_on_email = { kind: 'N32', refund_amount: 100000, fee: 1600, debt: 1600 };
    const svc = service() as unknown as { rpc: (n: string, a: Record<string, unknown>) => Promise<unknown> };
    const inner = svc.rpc;
    svc.rpc = async (n, a) => n === 'svc_claim_email_mark' && a.p_kind === 'switch_on_run'
      ? (m.rpc.push([n, a]), { data: { status: 'already_sent', mark_id: 'run-1' }, error: null }) : inner(n, a);
    expect(await sendSwitchOnEmails(svc as never)).toEqual({ ran: false, sent: 0, skipped: 0, failed: 0, open: 0 });
    expect(m.rpc.map(([n, a]) => `${n}:${a.p_kind}`)).toEqual(['svc_claim_email_mark:payouts_on', 'svc_claim_email_mark:switch_on_run']);
    expect(m.mails).toEqual([]);
  });
});

describe('rejection and transfer emails', () => {
  it('rejected: W11; withheld: N16 instead', () => {
    expect(payoutRejectedEmail('Mama Put', 'NGN 95,400', 'Bank details wrong').html).toContain('The money goes into your next payout once the problem is fixed.');
    const withheld = payoutRejectedEmail('Mama Put', 'NGN 95,400', 'Checking', true).html;
    expect(withheld).toContain('Not paid. Waaiio is reviewing this payout and will contact you.');
    expect(withheld).not.toContain('The money goes into your next payout once the problem is fixed.');
  });

  it('transfer failed or sent back: W12; the older "retried in the next cycle" email is gone', () => {
    expect(payoutTransferFailureEmail('Mama Put', 'TRF_1', 'failed').html).toContain('Please check your bank details. The money goes into your next payout once this is fixed.');
    const templates = readFileSync('lib/email/templates.ts', 'utf8');
    expect(templates).not.toContain('payoutFailedEmail');
    expect(templates).not.toContain('retried in the next cycle');
    expect(readFileSync('app/api/cron/auto-payout/route.ts', 'utf8')).not.toContain('notifyPayoutFailure');
  });
});

describe('refund fix PR 7a: switch-on time, saved emails, retries and rechecks', () => {
  it('each email saves its subject and text on its mark before it is sent, never the address (R6)', async () => {
    m.answers.svc_refund_debt_email = { kind: 'N32', business_id: 'shop-1', currency: 'NGN', refund_amount: 100000, debt: 1600, fee: 1600 };
    await sendRefundDebtEmail(service(), 'r1');
    const order = m.rpc.map(([n]) => n).filter((n) => n !== 'svc_refund_debt_email');
    expect(order.slice(-3)).toEqual(['svc_claim_email_mark', 'svc_set_email_mark_payload', 'svc_stamp_email_mark']);
    const [saved] = payloads();
    expect(m.mails[0].idempotencyKey).toBe('payout-email-mark/mark-1/1'); // first send: attempt 1
    expect(Object.keys(saved).sort()).toEqual(['p_mark_id', 'p_subject', 'p_text']);
    expect(plain(String(saved.p_text))).toBe(plain(m.mails[0].subject));
    expect(JSON.stringify(saved)).not.toContain('owner@shop.test');
  });

  it('made before the switch-on time: nothing; refused figures: nothing recorded (the hourly job checks again)', async () => {
    m.answers.svc_refund_debt_email = { kind: null, reason: 'before_payouts_on', business_id: 'shop-1', currency: 'NGN' };
    expect(await sendRefundDebtEmail(service(), 'r1')).toBe('skipped');
    m.answers.svc_refund_debt_email = { kind: null, refused: 'old_records', business_id: 'shop-1', currency: 'NGN' };
    expect(await sendRefundDebtEmail(service(), 'r2')).toBe('skipped');
    expect(claims()).toEqual([]);
    expect(m.mails).toEqual([]);
  });

  it('held back by approved bank payouts waiting for their answer: one debt_held mark per payout, no email', async () => {
    m.answers.svc_refund_debt_email = { kind: null, reason: 'bank_payout_unanswered', held_by: ['p1', 'p2'], business_id: 'shop-1', currency: 'NGN' };
    expect(await sendRefundDebtEmail(service(), 'r1')).toBe('skipped');
    expect(claims()).toEqual([
      { p_kind: 'debt_held', p_refund_id: 'r1', p_business_id: 'shop-1', p_currency: 'NGN', p_payout_id: 'p1' },
      { p_kind: 'debt_held', p_refund_id: 'r1', p_business_id: 'shop-1', p_currency: 'NGN', p_payout_id: 'p2' },
    ]);
    expect(m.mails).toEqual([]);
  });

  it('W16 answer: "sent" checks each held refund again; "not sent" records it checked unless another approved bank payout still holds it', async () => {
    m.lists.payout_email_marks = [{ refund_id: 'r1', business_id: 'shop-1', currency: 'NGN', payout_id: 'p2' }];
    m.answers.svc_refund_debt_email = { kind: 'W13', business_id: 'shop-1', currency: 'NGN', refund_amount: 100000, debt: 97000 };
    await sendHeldBackDebtEmails(service(), 'p1', 'sent');
    expect(claims().map((c) => c.p_kind)).toEqual(['W13']);
    m.rpc.length = 0; m.mails.length = 0;
    m.lists.business_payouts = [{ id: 'p2' }]; // p2 still approved and unanswered
    await sendHeldBackDebtEmails(service(), 'p1', 'not_sent');
    expect(claims()).toEqual([]);
    m.lists.business_payouts = [];
    await sendHeldBackDebtEmails(service(), 'p1', 'not_sent');
    expect(claims()).toEqual([{ p_kind: 'debt_checked', p_refund_id: 'r1', p_business_id: 'shop-1', p_currency: 'NGN', p_payout_id: null }]);
    expect(m.mails).toEqual([]);
  });

  it('switch-on: the refunds an email names get their W13 or N32 mark; an unfinished run carries on; refused shops wait', async () => {
    m.shops = [{ business_id: 'shop-1', name: 'Mama Put', payout_mode: 'platform_managed', currency: 'NGN', owed_now: -4800, debt: 4800 }];
    m.answers.svc_switch_on_email = { kind: 'N36', count: 2, total_fee: 3200, debt: 3200, refund_ids: ['r1', 'r2'] };
    // A run claimed earlier and not stamped is carried on (in_progress), not skipped.
    m.claimAnswer = (a) => (a.p_kind === 'switch_on_run' ? { status: 'in_progress', mark_id: 'run-1' } : null);
    expect(await sendSwitchOnEmails(service())).toEqual({ ran: true, sent: 1, skipped: 0, failed: 0, open: 0 });
    expect(claims().map((c) => `${c.p_kind}:${c.p_refund_id ?? ''}`)).toEqual(['switch_on_run:', 'switch_on:', 'N32:r1', 'N32:r2']);
    expect(m.rpc.filter(([n]) => n === 'svc_stamp_email_mark').map(([, a]) => a.p_mark_id)).toContain('run-1');
  });

  it('switch-on: a shop refused or waiting for a bank payout answer keeps the run open only with refunds the email could still be about; an error keeps it open; every shop decided closes it', async () => {
    m.claimAnswer = (a) => (a.p_kind === 'switch_on_run' ? { status: 'in_progress', mark_id: 'run-1' } : null);
    const runStamped = () => m.rpc.some(([n, a]) => n === 'svc_stamp_email_mark' && a.p_mark_id === 'run-1');
    const owing = { business_id: 'shop-1', name: 'Mama Put', payout_mode: 'platform_managed', currency: 'NGN', owed_now: -1600, debt: 1600 };
    const refused = { business_id: 'shop-3', name: 'Refused', payout_mode: 'platform_managed', currency: 'NGN', refused: 'old_records' };
    for (const [shop, answer] of [[owing, { kind: null, refused: 'accounting_hold', pending_refunds: 2 }], [owing, { kind: null, reason: 'bank_payout_unanswered', pending_refunds: 1 }],
      [refused, { kind: null, refused: 'old_records', pending_refunds: 1 }]] as [Record<string, unknown>, Record<string, unknown>][]) {
      m.rpc.length = 0; m.shops = [shop]; m.answers.svc_switch_on_email = answer;
      expect(await sendSwitchOnEmails(service())).toMatchObject({ ran: true, open: 1 });
      expect(runStamped()).toBe(false);
    }
    // Nothing the email could still be about (none accepted before switch-on, or all already emailed or checked): done.
    for (const [shop, answer] of [[refused, { kind: null, refused: 'old_records', pending_refunds: 0 }], [owing, { kind: null, reason: 'bank_payout_unanswered', pending_refunds: 0 }]] as [Record<string, unknown>, Record<string, unknown>][]) {
      m.rpc.length = 0; m.shops = [shop]; m.answers.svc_switch_on_email = answer;
      expect(await sendSwitchOnEmails(service())).toMatchObject({ ran: true, open: 0 });
      expect(runStamped()).toBe(true);
    }
    // A refused shop with no currency on record can never be emailed: not read, never holds the run.
    m.rpc.length = 0; m.shops = [{ ...refused, currency: null }];
    expect(await sendSwitchOnEmails(service())).toMatchObject({ open: 0 });
    expect(m.rpc.filter(([n]) => n === 'svc_switch_on_email')).toEqual([]);
    // Past its deadline: no shop is read, the run stays open for the next run.
    m.rpc.length = 0; m.shops = [owing]; m.answers.svc_switch_on_email = { kind: null };
    expect(await sendSwitchOnEmails(service(), { deadline: Date.now() - 1 })).toMatchObject({ ran: true, open: 1 });
    expect(m.rpc.filter(([n]) => n === 'svc_switch_on_email')).toEqual([]);
    expect(runStamped()).toBe(false);
    m.rpc.length = 0; m.shops = [owing]; m.answers.svc_switch_on_email = { kind: null };
    expect(await sendSwitchOnEmails(service())).toMatchObject({ ran: true, open: 0 });
    expect(runStamped()).toBe(true);
  });

  it('switch-on: its email claimed but not sent keeps the run open while the mark\'s one retry is to come; once used up the run closes (the shop is listed in 7b)', async () => {
    const runStamped = () => m.rpc.some(([n, a]) => n === 'svc_stamp_email_mark' && a.p_mark_id === 'run-1');
    m.shops = [{ business_id: 'shop-1', name: 'Mama Put', payout_mode: 'platform_managed', currency: 'NGN', owed_now: -1600, debt: 1600 }];
    m.answers.svc_switch_on_email = { kind: 'N32', refund_amount: 100000, fee: 1600, debt: 1600, refund_ids: ['r1'] };
    // The send fails: the mark stays claimed (attempt 1): open.
    m.claimAnswer = (a) => (a.p_kind === 'switch_on_run' ? { status: 'in_progress', mark_id: 'run-1' } : null);
    m.sendOk = false;
    expect(await sendSwitchOnEmails(service())).toMatchObject({ ran: true, failed: 1, open: 1 });
    expect(runStamped()).toBe(false);
    // Next run: still unsent, its retry to come (attempts 1): open, nothing sent.
    m.rpc.length = 0; m.mails.length = 0; m.sendOk = true;
    m.claimAnswer = (a) => (a.p_kind === 'switch_on_run' ? { status: 'in_progress', mark_id: 'run-1' } : { status: 'in_progress', mark_id: 'so-1', attempts: 1 });
    expect(await sendSwitchOnEmails(service())).toMatchObject({ open: 1 });
    expect(m.mails).toEqual([]);
    expect(runStamped()).toBe(false);
    // Its one retry used and still unsent (attempts 2): done here, the run closes.
    m.rpc.length = 0;
    m.claimAnswer = (a) => (a.p_kind === 'switch_on_run' ? { status: 'in_progress', mark_id: 'run-1' } : { status: 'in_progress', mark_id: 'so-1', attempts: 2 });
    expect(await sendSwitchOnEmails(service())).toMatchObject({ open: 0, skipped: 1 });
    expect(runStamped()).toBe(true);
    // Only the candidates are read, never every shop.
    expect(m.rpc.filter(([n]) => n === 'svc_switch_on_candidates')).toHaveLength(1);
  });

  it('N14 "approved" once, through its mark, only for an approved refund the provider accepted; not tied to payouts', async () => {
    process.env.ENABLE_PAYOUTS = 'false';
    m.rows['refunds:r1'] = { id: 'r1', amount: 100000, business_id: 'shop-1', payment_id: 'pay-1', status: 'provider_pending', approved_at: '2026-12-01T00:00:00Z' };
    m.rows['payments:pay-1'] = { currency: 'NGN' };
    expect(await sendApprovedRefundEmail(service(), 'r1')).toBe('sent');
    expect(plain(m.mails[0].subject)).toBe('Your refund of NGN 100,000 was approved and sent to your customer.');
    expect(m.mails[0].to).toBe('owner@shop.test');
    expect(claims()).toEqual([{ p_kind: 'N14', p_refund_id: 'r1', p_business_id: 'shop-1', p_currency: 'NGN', p_payout_id: null }]);
    m.claimAnswer = () => ({ status: 'already_sent' });
    expect(await sendApprovedRefundEmail(service(), 'r1')).toBe('skipped');
    m.claimAnswer = null;
    m.rows['refunds:r2'] = { ...m.rows['refunds:r1'], id: 'r2', approved_at: null, status: 'success' };
    m.rows['refunds:r3'] = { ...m.rows['refunds:r1'], id: 'r3', status: 'failed' };
    expect(await sendApprovedRefundEmail(service(), 'r2')).toBe('skipped');
    expect(await sendApprovedRefundEmail(service(), 'r3')).toBe('skipped');
    expect(m.mails).toHaveLength(1);
  });

  it('retries: only sendable marks are read; the saved email goes once to the recipient looked up now, with the mark as idempotency key; emails no longer true are retired', async () => {
    m.rows['businesses:split-1'] = { name: 'Split Shop', owner_id: 'owner-2', payout_mode: 'direct_split' };
    m.rows['refunds:r1'] = { id: 'r1', status: 'success' };
    m.rows['refunds:r2'] = { id: 'r2', status: 'awaiting_approval', amount: 100000, business_id: 'shop-1', payment_id: 'pay-2' };
    m.rows['refunds:r4'] = { id: 'r4', status: 'success' };
    m.rows['refunds:r5'] = { id: 'r5', status: 'failed' };
    m.rows['refunds:r6'] = { id: 'r6', status: 'awaiting_approval', amount: 100000, business_id: 'shop-1', payment_id: 'pay-2' };
    m.rows['payments:pay-2'] = { currency: 'NGN' };
    m.answers.svc_payout_figures = { refused: 'old_records' };
    m.lists.payout_email_marks = [
      { id: 'a', kind: 'W13', refund_id: 'r1', business_id: 'shop-1', currency: 'NGN', payout_id: null, payload: { subject: 'S1', text: 'T1' } },
      { id: 'b', kind: 'N24', refund_id: 'r2', business_id: 'shop-1', currency: 'NGN', payout_id: null, payload: { subject: 'S2', text: 'T2' } },
      { id: 'd', kind: 'W13', refund_id: 'r4', business_id: 'split-1', currency: 'NGN', payout_id: null, payload: { subject: 'S4', text: 'T4' } },
      { id: 'e', kind: 'N14', refund_id: 'r5', business_id: 'shop-1', currency: 'NGN', payout_id: null, payload: { subject: 'S5', text: 'T5' } },
      { id: 'f', kind: 'N24', refund_id: 'r6', business_id: 'shop-1', currency: 'NGN', payout_id: null, payload: null },
    ];
    m.counts.payout_email_marks = 3; // marks claimed before 7a, nothing saved
    m.claimAnswer = () => ({ status: 'claimed', mark_id: 'mark-r', retry: true });
    // Sent: a (owner) and b (admin). Retired: d (split shop), e (refund failed), f (N24 figures still refused).
    expect(await retryUnsentMarks(service())).toEqual({ sent: 2, failed: 0, retired: 3, no_payload: 3 });
    expect(m.mails.map((x) => [x.to, x.subject, x.idempotencyKey])).toEqual([
      // The retry is attempt 2: a key of its own, so it is a new request (it may go to a new address).
      ['owner@shop.test', 'S1', 'payout-email-mark/mark-r/2'], ['hello@waaiio.com', 'S2', 'payout-email-mark/mark-r/2']]);
    expect(m.mails[0].html).toContain('T1');
    // Only marks with a saved email (or N24, built again) are read.
    expect(m.filters).toContain('payout_email_marks.or(["payload.not.is.null,kind.eq.N24"])');

    m.mails.length = 0;
    m.claimAnswer = () => ({ status: 'already_sent' }); // another worker sent it, or the retry was used
    expect(await retryUnsentMarks(service())).toMatchObject({ sent: 0, retired: 0 });
    expect(m.mails).toEqual([]);

    // Payouts off: only N24 and N14 are read.
    process.env.ENABLE_PAYOUTS = 'false'; m.filters = [];
    await retryUnsentMarks(service());
    expect(m.filters).toContain('payout_email_marks.in(["kind",["N24","N14"]])');
  });

  it('N24 with nothing saved is built again from the figures when they are back', async () => {
    m.rows['refunds:r6'] = { id: 'r6', status: 'awaiting_approval', amount: 100000, business_id: 'shop-1', payment_id: 'pay-2' };
    m.rows['payments:pay-2'] = { currency: 'NGN' };
    m.answers.svc_payout_figures = { owed_now: -97000, debt_view: -97000 };
    m.lists.payout_email_marks = [{ id: 'f', kind: 'N24', refund_id: 'r6', business_id: 'shop-1', currency: 'NGN', payout_id: null, payload: null }];
    m.claimAnswer = () => ({ status: 'claimed', mark_id: 'mark-f', retry: true });
    expect(await retryUnsentMarks(service())).toMatchObject({ sent: 1, retired: 0 });
    expect(plain(m.mails[0].subject)).toBe('Refund waiting for approval: Mama Put');
    expect(plain(m.mails[0].html)).toContain('Mama Put asked to refund NGN 100,000. It would leave the shop owing NGN 97,000.');
  });

  it('recheck: accepted refunds without a debt mark are checked again; one held back by a bank payout waits only while that payout is unanswered; payouts off checks nothing', async () => {
    m.lists.refunds = [{ id: 'r1' }, { id: 'r2' }, { id: 'r3' }, { id: 'r4' }];
    m.lists.payout_email_marks = [
      { refund_id: 'r1', kind: 'W13', payout_id: null },
      { refund_id: 'r3', kind: 'debt_held', payout_id: 'p9' }, // p9 still approved and unanswered
      { refund_id: 'r4', kind: 'debt_held', payout_id: 'p8' }, // p8 answered: r4 is checked again
    ];
    m.lists.business_payouts = [{ id: 'p9' }];
    m.answers.svc_refund_debt_email = { kind: null, business_id: 'shop-1', currency: 'NGN' };
    expect(await recheckUncheckedRefunds(service())).toBe(2);
    expect(m.rpc.filter(([n]) => n === 'svc_refund_debt_email').map(([, a]) => a.p_refund_id)).toEqual(['r2', 'r4']);
    // Rotated: least recently checked first, skipping those checked in the last ~50 minutes; each one checked is stamped.
    expect(m.filters.some((f) => f.startsWith('refunds.or(') && f.includes('debt_rechecked_at.is.null,debt_rechecked_at.lt.'))).toBe(true);
    expect(m.rpc.filter(([n]) => n === 'svc_mark_debt_rechecked').map(([, a]) => a.p_refund_ids)).toEqual([['r2'], ['r4']]);
    process.env.ENABLE_PAYOUTS = 'false';
    m.rpc.length = 0;
    expect(await recheckUncheckedRefunds(service())).toBe(0);
    expect(m.rpc).toEqual([]);
  });

  it('not a Waaiio-held sale: recorded as checked so the recheck never spends its limit on it', async () => {
    m.answers.svc_refund_debt_email = { kind: null, reason: 'not_held', refund_id: 'r9', business_id: 'shop-1', currency: 'NGN' };
    expect(await sendRefundDebtEmail(service(), 'r9')).toBe('skipped');
    expect(claims()).toEqual([{ p_kind: 'debt_checked', p_refund_id: 'r9', p_business_id: 'shop-1', p_currency: 'NGN', p_payout_id: null }]);
    expect(m.mails).toEqual([]);
  });

  it('N14: the mark is claimed and the email saved before the owner is looked up, so a failed lookup is retried', async () => {
    m.rows['refunds:r1'] = { id: 'r1', amount: 100000, business_id: 'shop-x', payment_id: 'pay-1', status: 'success', approved_at: '2026-12-01T00:00:00Z' };
    m.rows['payments:pay-1'] = { currency: 'NGN' };
    expect(await sendApprovedRefundEmail(service(), 'r1')).toBe('failed'); // shop-x has no row: the lookup throws
    expect(claims()).toEqual([{ p_kind: 'N14', p_refund_id: 'r1', p_business_id: 'shop-x', p_currency: 'NGN', p_payout_id: null }]);
    expect(payloads()).toHaveLength(1);
    expect(m.mails).toEqual([]);
  });
});
