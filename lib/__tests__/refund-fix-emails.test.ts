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
  mails: [] as { to: string; subject: string; html: string }[],
  rpc: [] as [string, Record<string, unknown>][],
  answers: {} as Record<string, unknown>,
  rows: {} as Record<string, Record<string, unknown>>,
  shops: [] as Record<string, unknown>[],
  runMark: [] as { claimed_at: string }[],
}));
vi.mock('@/lib/email/client', () => ({ sendEmail: async (x: { to: string; subject: string; html: string }) => { m.mails.push(x); return { success: true }; } }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn() }));
vi.mock('@/lib/payouts/shop-figures', () => ({ shopFigures: async () => m.shops }));

import { sendRefundDebtEmail, sendPayoutChangedEmails, sendSwitchOnEmails, w10Email } from '@/lib/payouts/refund-emails';
import { payoutRejectedEmail, payoutTransferFailureEmail } from '@/lib/email/templates';

/** A stand-in service client: rpc answers by name; single-row reads by "table:id". */
function service() {
  return {
    rpc: async (name: string, args: Record<string, unknown>) => {
      m.rpc.push([name, args]);
      if (name === 'svc_claim_email_mark') return { data: { status: 'claimed', mark_id: 'mark-1' }, error: null };
      if (name === 'svc_stamp_email_mark') return { data: true, error: null };
      return { data: m.answers[name] ?? null, error: null };
    },
    from: (table: string) => {
      let id = '';
      const q: Record<string, unknown> = {};
      q.select = () => q;
      q.eq = (col: string, v: string) => { if (col === 'id') id = v; return q; };
      q.single = async () => ({ data: m.rows[`${table}:${id}`] ?? null, error: m.rows[`${table}:${id}`] ? null : { message: 'not found' } });
      // The switch-on run mark (payout_email_marks, kind switch_on_run).
      q.limit = async () => ({ data: table === 'payout_email_marks' ? m.runMark : [], error: null });
      return q;
    },
  } as never;
}
const plain = (t: string) => t.replace(/[  ]/g, ' ');
const claims = () => m.rpc.filter(([n]) => n === 'svc_claim_email_mark').map(([, a]) => a);

beforeEach(() => {
  process.env.ENABLE_PAYOUTS = 'true';
  m.mails.length = 0; m.rpc.length = 0; m.answers = {}; m.shops = [];
  m.runMark = [{ claimed_at: '2026-11-01T00:00:00Z' }]; // payouts switched on before these refunds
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
    m.runMark = [];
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
    m.answers.svc_switch_on_email = { kind: 'N36', count: 3, total_fee: 4800, debt: 4800 };
    expect(await sendSwitchOnEmails(service())).toEqual({ ran: true, sent: 1, skipped: 0, failed: 0 });
    expect(plain(m.mails[0].subject)).toBe('3 refunds were made before we paid you for those sales. Your payment provider keeps its fees of NGN 4,800 in total, which will come out of your next payouts.');
    expect(m.rpc.filter(([n]) => n === 'svc_switch_on_email').map(([, a]) => a)).toEqual([{ p_business_id: 'shop-1', p_currency: 'NGN' }]);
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
    expect(await sendSwitchOnEmails(service())).toEqual({ ran: false, sent: 0, skipped: 0, failed: 0 });
    expect(m.rpc).toEqual([]);
  });

  it('once ever: when the run mark is already taken, nothing else is read or sent', async () => {
    m.shops = [{ business_id: 'shop-1', name: 'Mama Put', payout_mode: 'platform_managed', currency: 'NGN', owed_now: -1600, debt: 1600 }];
    m.answers.svc_switch_on_email = { kind: 'N32', refund_amount: 100000, fee: 1600, debt: 1600 };
    const svc = service() as unknown as { rpc: (n: string, a: Record<string, unknown>) => Promise<unknown> };
    const inner = svc.rpc;
    svc.rpc = async (n, a) => n === 'svc_claim_email_mark' && a.p_kind === 'switch_on_run'
      ? (m.rpc.push([n, a]), { data: { status: 'already_sent', mark_id: 'run-1' }, error: null }) : inner(n, a);
    expect(await sendSwitchOnEmails(svc as never)).toEqual({ ran: false, sent: 0, skipped: 0, failed: 0 });
    expect(m.rpc.map(([n]) => n)).toEqual(['svc_claim_email_mark']);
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
