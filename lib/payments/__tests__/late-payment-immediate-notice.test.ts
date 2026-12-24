/**
 * Late payment part 3 (L3), S11 (Owner 2026-12-14): the immediate notice send.
 *
 * After a late record commits, `sendLatePaymentNoticesNow` sends the shop and admin
 * notices straight away, off the payment hot path, and the reconciliation cron stays
 * the retry. The same M616 claim/stamp gates both, so the immediate pass and the cron
 * can never both send. Proves: the immediate send happens (deferred, not on the hot
 * path); a cron run right after sends nothing; a failed immediate send is retried by a
 * later cron run; and the payment path is never blocked or thrown into when sending
 * throws or rejects.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const emails: Array<{ to: string; subject: string; idempotencyKey?: string }> = [];
const alerts: Array<Record<string, unknown>> = [];
let sendOk = true;

vi.mock('@/lib/email/client', () => ({
  sendEmail: vi.fn(async (o: { to: string; subject: string; idempotencyKey?: string }) => {
    emails.push(o);
    return sendOk ? { success: true } : { success: false, error: 'boom' };
  }),
}));
vi.mock('@/lib/alerts/create-alert', () => ({
  createAlert: vi.fn(async (_s: unknown, a: Record<string, unknown>) => { alerts.push(a); return { error: null }; }),
}));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn() }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));

import { sendLatePaymentNotices, sendLatePaymentNoticesNow } from '@/lib/payments/late-payment-notices';

type SvcArg = Parameters<typeof sendLatePaymentNotices>[0];

const baseRec = {
  id: 'lp-1', business_id: 'biz-1', order_id: 'ord-1',
  kind: 'late', reason: 'order_closed', custody: 'merchant_own', amount: 10000, currency: 'NGN',
};

/**
 * A service whose claim/stamp RPCs carry the real M616 semantics against an in-memory
 * mark: claim once; reclaim only after an hour; already_sent after a stamp; the stamp is
 * first-wins. `clock.now` (ms) is advanced by a test to model time passing between runs.
 */
function statefulService(clock: { now: number }): SvcArg {
  const marks: Record<string, { claimed: number | null; sent: number | null }> = {
    shop: { claimed: null, sent: null }, admin: { claimed: null, sent: null },
  };
  const rows: Record<string, unknown> = {
    late_payments: baseRec,
    businesses: { name: 'Jollof Palace', owner_id: 'owner-1' },
    orders: { reference_code: 'ORD-77' },
    profiles: { email: 'owner@shop.test' },
  };
  const builder = (table: string) => {
    const b: Record<string, unknown> = {};
    for (const m of ['select', 'in', 'order', 'limit', 'eq', 'contains']) b[m] = () => b;
    const single = async () => ({ data: rows[table] ?? null, error: null });
    b.maybeSingle = single; b.single = single;
    b.then = (resolve: (v: unknown) => void) => resolve({ data: table === 'alerts' ? [] : (rows[table] ?? null), error: null });
    return b;
  };
  const service = {
    from: (t: string) => builder(t),
    rpc: async (fn: string, args: { p_which: string }) => {
      const m = marks[args.p_which];
      if (fn === 'svc_late_payment_claim_notice') {
        if (m.sent != null) return { data: { status: 'already_sent', which: args.p_which }, error: null };
        if (m.claimed == null) { m.claimed = clock.now; return { data: { status: 'claimed', which: args.p_which, retry: false }, error: null }; }
        if (m.claimed < clock.now - 3_600_000) { m.claimed = clock.now; return { data: { status: 'claimed', which: args.p_which, retry: true }, error: null }; }
        return { data: { status: 'in_progress', which: args.p_which }, error: null };
      }
      if (fn === 'svc_late_payment_stamp_notice') {
        if (m.sent == null) { m.sent = clock.now; return { data: true, error: null }; }
        return { data: false, error: null };
      }
      return { data: null, error: null };
    },
  };
  return service as unknown as SvcArg;
}

const shopMails = () => emails.filter((e) => e.to === 'owner@shop.test');
const adminMails = () => emails.filter((e) => e.to === 'hello@waaiio.com');

beforeEach(() => { emails.length = 0; alerts.length = 0; sendOk = true; });

describe('sendLatePaymentNoticesNow — dispatch (off the hot path, never throws)', () => {
  it('defers the send to a microtask and fires it once for a late case', async () => {
    const svc = {} as SvcArg;
    const send = vi.fn(async () => ({ shop: 'sent' as const, admin: 'sent' as const, customer: 'sent' as const }));
    sendLatePaymentNoticesNow(svc, { kind: 'late', recordId: 'lp-9' }, send);
    expect(send).not.toHaveBeenCalled(); // deferred — not run synchronously on the payment path
    await Promise.resolve(); await Promise.resolve();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(svc, 'lp-9');
  });

  it('fires for payment_review but never for internal_review (admin-list-only, r6.1 §4)', async () => {
    const send = vi.fn(async (_svc: SvcArg, _id: string) => ({ shop: 'n/a' as const, admin: 'n/a' as const, customer: 'n/a' as const }));
    sendLatePaymentNoticesNow({} as SvcArg, { kind: 'payment_review', recordId: 'r1' }, send);
    sendLatePaymentNoticesNow({} as SvcArg, { kind: 'internal_review', recordId: 'r2' }, send);
    await Promise.resolve(); await Promise.resolve();
    const ids = send.mock.calls.map((c) => c[1]);
    expect(ids).toContain('r1');
    expect(ids).not.toContain('r2');
  });

  it('the payment path is unaffected: returns void and never throws when the send throws or rejects', async () => {
    const throwing = vi.fn(() => { throw new Error('sync boom'); });
    const rejecting = vi.fn(async () => { throw new Error('async boom'); });
    expect(sendLatePaymentNoticesNow({} as SvcArg, { kind: 'late', recordId: 'lp-1' }, throwing as never)).toBeUndefined();
    expect(sendLatePaymentNoticesNow({} as SvcArg, { kind: 'late', recordId: 'lp-1' }, rejecting as never)).toBeUndefined();
    await new Promise((r) => setTimeout(r, 0)); // let the swallowing .catch run — no unhandled rejection
    expect(throwing).toHaveBeenCalledTimes(1);
    expect(rejecting).toHaveBeenCalledTimes(1);
  });
});

describe('immediate send + reconciliation cron share the M616 claim/stamp (no double-send)', () => {
  it('the immediate send delivers, then a cron run right after sends nothing', async () => {
    const clock = { now: 1_000_000 };
    const svc = statefulService(clock);
    const immediate = await sendLatePaymentNotices(svc, 'lp-1'); // the straight-away send after commit
    expect(immediate).toEqual({ shop: 'sent', admin: 'sent', customer: 'n/a' });
    const cron = await sendLatePaymentNotices(svc, 'lp-1');       // the sweep moments later
    expect(cron).toEqual({ shop: 'skipped', admin: 'skipped', customer: 'n/a' });  // already_sent on both marks; customer held (CUSTOMER_NOTICE_APPROVED = false)
    expect(shopMails()).toHaveLength(1);  // exactly one shop email overall
    expect(adminMails()).toHaveLength(1); // exactly one admin email overall
  });

  it('a failed immediate send is left unstamped and resent by a later cron run', async () => {
    const clock = { now: 1_000_000 };
    const svc = statefulService(clock);
    sendOk = false;
    const immediate = await sendLatePaymentNotices(svc, 'lp-1'); // claims, email fails, nothing stamped
    expect(immediate).toEqual({ shop: 'failed', admin: 'failed', customer: 'n/a' });
    sendOk = true;
    const tooSoon = await sendLatePaymentNotices(svc, 'lp-1');   // within the hour: in_progress, no resend
    expect(tooSoon).toEqual({ shop: 'skipped', admin: 'skipped', customer: 'n/a' });
    clock.now += 3_600_001;                                       // an hour later, the cron reclaims
    const retried = await sendLatePaymentNotices(svc, 'lp-1');
    expect(retried).toEqual({ shop: 'sent', admin: 'sent', customer: 'n/a' });
    expect(shopMails().length).toBeGreaterThanOrEqual(1);
    expect(adminMails().length).toBeGreaterThanOrEqual(1);
  });
});
