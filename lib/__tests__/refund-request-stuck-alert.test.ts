/**
 * Stuck refund request alert (Owner D3, 2026-12-07; Q1 A, Q2 A, Q3 approved words).
 * A customer's refund request held "Refund in progress" ('processing') for more than
 * 15 minutes gets one email to the admin inbox from the hourly refund job. The real
 * hourly route on real PostgreSQL is in refund-hourly-check.pg.test.ts.
 *
 * Here, with a fake client: the exact read (status, age, order, limit), the approved
 * words, "currency not recorded", the idempotency key, read only (no update, insert,
 * delete or RPC), and that an error is reported and never thrown.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const st = vi.hoisted(() => ({
  requests: [] as Record<string, unknown>[],
  shops: [] as Record<string, unknown>[],
  payments: [] as Record<string, unknown>[],
  calls: [] as string[],
  readError: null as null | { message: string },
  mails: [] as { to: string; subject: string; html: string; noRetry?: boolean; idempotencyKey?: string }[],
  sendResult: { success: true } as { success: boolean },
}));

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('@/lib/email/client', () => ({
  sendEmail: async (m: (typeof st.mails)[number]) => { st.mails.push(m); return st.sendResult; },
}));

import * as Sentry from '@sentry/nextjs';
import { sendStuckRefundRequestAlerts, stuckRequestAlert, STUCK_REQUEST_AFTER_MS, ADMIN_ALERT_ADDRESS } from '@/lib/payments/refund-approval-notify';

/** A fake client that records every call and refuses any write. */
function fakeService() {
  const from = (table: string) => {
    const q: Record<string, unknown> = {};
    for (const f of ['select', 'eq', 'lt', 'in', 'order', 'limit']) {
      q[f] = (...a: unknown[]) => { st.calls.push(`${table}.${f}(${a.map((x) => JSON.stringify(x)).join(',')})`); return q; };
    }
    for (const f of ['update', 'insert', 'upsert', 'delete']) q[f] = () => { throw new Error(`write to ${table}`); };
    q.then = (resolve: (v: unknown) => unknown) => {
      if (table === 'refund_requests') return resolve({ data: st.readError ? null : st.requests, error: st.readError });
      if (table === 'businesses') return resolve({ data: st.shops, error: null });
      if (table === 'payments') return resolve({ data: st.payments, error: null });
      return resolve({ data: null, error: { message: 'unexpected table' } });
    };
    return q;
  };
  return { from, rpc: () => { throw new Error('no RPC expected'); } } as never;
}

const NOW = Date.parse('2026-12-07T12:00:00Z');
const request = (id: string, over: Record<string, unknown> = {}) => ({
  id, business_id: 'shop-1', payment_id: `pay-${id}`, amount: 100000, claim_token: `claim-${id}`,
  reviewed_at: new Date(NOW - 16 * 60_000).toISOString(), ...over,
});

beforeEach(() => {
  st.requests = []; st.shops = [{ id: 'shop-1', name: 'Mama Put' }]; st.payments = [];
  st.calls.length = 0; st.mails.length = 0; st.readError = null; st.sendResult = { success: true };
  vi.mocked(Sentry.captureException).mockClear();
});

describe('approved words (Q3)', () => {
  it('subject and text exactly as approved, with the payment currency', () => {
    expect(stuckRequestAlert('Mama Put', 100000, 'NGN')).toEqual({
      subject: 'Refund stuck in progress: Mama Put',
      text: 'A refund request from Mama Put for NGN 100,000 has shown "Refund in progress" for more than 15 minutes. Check the payment in Admin, Payments and finish it by hand.',
    });
    expect(stuckRequestAlert('Shop', 25, 'usd').text).toContain('for $25 has shown');
    // M597 (item 4): a request with pence or cents is shown to the cent.
    expect(stuckRequestAlert('Shop', 15.5, 'GBP').text).toContain('for £15.50 has shown');
  });

  it('a missing or invalid currency says "currency not recorded", never a guess', () => {
    for (const bad of [null, undefined, '', 'XX', 'N1N', 'UNKNOWN']) {
      expect(stuckRequestAlert('Shop', 100000, bad).text).toContain('for 100,000 (currency not recorded) has shown');
    }
  });
});

describe('sendStuckRefundRequestAlerts', () => {
  it('reads only processing requests claimed more than 15 minutes ago, oldest first, at most 25', async () => {
    await sendStuckRefundRequestAlerts(fakeService(), { now: NOW });
    const before = new Date(NOW - STUCK_REQUEST_AFTER_MS).toISOString();
    expect(st.calls).toEqual([
      'refund_requests.select("id, business_id, payment_id, amount, claim_token, reviewed_at")',
      'refund_requests.eq("status","processing")',
      `refund_requests.lt("reviewed_at","${before}")`,
      'refund_requests.order("reviewed_at",{"ascending":true})',
      'refund_requests.order("id",{"ascending":true})',
      'refund_requests.limit(25)',
    ]);
    expect(STUCK_REQUEST_AFTER_MS).toBe(15 * 60 * 1000);
    expect(st.mails).toEqual([]);
  });

  it('one email per stuck request to the admin inbox, keyed by the request and its claim; read only', async () => {
    st.requests = [request('a'), request('b', { business_id: 'shop-2', amount: 50 })];
    st.shops = [{ id: 'shop-1', name: 'Mama Put' }, { id: 'shop-2', name: 'Corner <Shop>' }];
    st.payments = [{ id: 'pay-a', currency: 'NGN' }, { id: 'pay-b', currency: null }];
    expect(await sendStuckRefundRequestAlerts(fakeService(), { now: NOW })).toEqual({ alerted: 2, failed: 0 });
    expect(st.mails.map((m) => [m.to, m.subject, m.idempotencyKey, m.noRetry])).toEqual([
      [ADMIN_ALERT_ADDRESS, 'Refund stuck in progress: Mama Put', 'refund-request-stuck/a/claim-a', true],
      [ADMIN_ALERT_ADDRESS, 'Refund stuck in progress: Corner <Shop>', 'refund-request-stuck/b/claim-b', true],
    ]);
    expect(ADMIN_ALERT_ADDRESS).toBe('hello@waaiio.com');
    expect(st.mails[1].html).toContain('Corner &lt;Shop&gt; for 50 (currency not recorded)');
    expect(st.mails[1].html).not.toContain('<Shop>');
    expect(st.calls.some((c) => /update|insert|delete|upsert/.test(c))).toBe(false);
  });

  it('a second run sends the same key and the same words (the provider de-duplicates within a day)', async () => {
    st.requests = [request('a')];
    st.payments = [{ id: 'pay-a', currency: 'NGN' }];
    await sendStuckRefundRequestAlerts(fakeService(), { now: NOW });
    await sendStuckRefundRequestAlerts(fakeService(), { now: NOW + 3600_000 });
    expect(st.mails).toHaveLength(2);
    expect(st.mails[1]).toEqual(st.mails[0]);
    // A new approval of the same request (a new claim) is a new alert.
    st.requests = [request('a', { claim_token: 'claim-new' })];
    await sendStuckRefundRequestAlerts(fakeService(), { now: NOW });
    expect(st.mails[2].idempotencyKey).toBe('refund-request-stuck/a/claim-new');
  });

  it('nothing stuck: no shop or payment read and no email', async () => {
    expect(await sendStuckRefundRequestAlerts(fakeService(), { now: NOW })).toEqual({ alerted: 0, failed: 0 });
    expect(st.calls.some((c) => c.startsWith('businesses') || c.startsWith('payments'))).toBe(false);
  });

  it('a failed send or a missing shop is reported and the others still go; never throws', async () => {
    st.requests = [request('a'), request('b', { business_id: 'gone' }), request('c')];
    st.payments = [{ id: 'pay-a', currency: 'NGN' }, { id: 'pay-c', currency: 'NGN' }];
    expect(await sendStuckRefundRequestAlerts(fakeService(), { now: NOW })).toEqual({ alerted: 2, failed: 1 });
    expect(st.mails.map((m) => m.idempotencyKey)).toEqual(['refund-request-stuck/a/claim-a', 'refund-request-stuck/c/claim-c']);
    st.mails.length = 0; st.sendResult = { success: false };
    expect(await sendStuckRefundRequestAlerts(fakeService(), { now: NOW })).toEqual({ alerted: 0, failed: 3 });
    expect(Sentry.captureException).toHaveBeenCalled();
  });

  it('a read error is reported, not thrown', async () => {
    st.readError = { message: 'boom' };
    await expect(sendStuckRefundRequestAlerts(fakeService(), { now: NOW })).resolves.toEqual({ alerted: 0, failed: 1 });
    expect(st.mails).toEqual([]);
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
  });

  it('stops at the deadline', async () => {
    st.requests = [request('a')];
    expect(await sendStuckRefundRequestAlerts(fakeService(), { now: NOW, deadline: Date.now() - 1 })).toEqual({ alerted: 0, failed: 0 });
    expect(st.mails).toEqual([]);
  });
});
