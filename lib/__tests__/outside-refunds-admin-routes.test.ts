/**
 * Chargeback pickup (r8): the admin "Provider refunds & disputes" routes and the
 * F17a approve guard. Real route handlers; the database is a stand-in that
 * records each call. The decision functions themselves (step-up consumption,
 * evidence checks, the hold) are proven on real PostgreSQL in
 * outside-refunds.pg.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

type Row = Record<string, any>;
const st = vi.hoisted(() => ({
  role: 'admin' as string, sessionId: 'sess-1' as string | undefined,
  rpc: [] as [string, Row][], rpcAnswer: {} as Record<string, { data?: unknown; error?: { message: string } | null }>,
  rows: {} as Record<string, unknown>, errors: {} as Record<string, { message: string }>,
  reads: [] as Array<{ table: string; ops: Array<[string, unknown[]]> }>,
}));

vi.mock('@/lib/admin-auth', () => ({
  requirePlatformAdmin: vi.fn(async (_r: unknown, opts?: { requiredRole?: string | string[] }) => {
    const need = opts?.requiredRole ? (Array.isArray(opts.requiredRole) ? opts.requiredRole : [opts.requiredRole]) : null;
    if (need && !need.includes(st.role)) return null;
    return { id: 'admin-1', userId: 'admin-1', role: st.role, aal: 'aal2', sessionId: st.sessionId };
  }),
}));
vi.mock('@/lib/admin-audit', () => ({ logAdminAudit: vi.fn(async () => undefined) }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('@/lib/email/client', () => ({ sendEmail: vi.fn(async () => ({ success: true })) }));
vi.mock('@/lib/payments/refund-handler', () => ({ dispatchApprovedRefund: vi.fn(async (id: string) => ({ success: true, refundId: id, state: 'success' })) }));
vi.mock('@/lib/payouts/rebuild', () => ({ rebuildStoppedPayouts: vi.fn(async () => []) }));

/** rows[table] answers reads (a list for awaited queries, the first row for single); errors[table] fails them. */
function fakeService() {
  const from = (table: string) => {
    const read = { table, ops: [] as Array<[string, unknown[]]> };
    st.reads.push(read);
    const q: Row = {};
    for (const m of ['select', 'eq', 'in', 'is', 'order', 'range', 'not', 'gte', 'lt', 'limit', 'update', 'insert']) {
      q[m] = (...a: unknown[]) => { read.ops.push([m, a]); return q; };
    }
    const err = () => st.errors[table] ?? null;
    const row = () => st.rows[table];
    q.single = async () => ({ data: err() ? null : Array.isArray(row()) ? (row() as unknown[])[0] ?? null : row() ?? null, error: err() });
    q.maybeSingle = q.single;
    q.then = (a: any, b: any) => Promise.resolve({ data: err() ? null : Array.isArray(row()) ? row() : row() ? [row()] : [], error: err() }).then(a, b);
    return q;
  };
  return {
    from,
    rpc: async (name: string, args: Row) => { st.rpc.push([name, args]); return st.rpcAnswer[name] ?? { data: null, error: null }; },
  };
}
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => fakeService() }));

const EVENT = '11111111-1111-4111-8111-111111111111';
const STEP = '33333333-3333-4333-8333-333333333333';
const REFUND = '44444444-4444-4444-8444-444444444444';
const post = (body: unknown) => new NextRequest('http://localhost/x', { method: 'POST', body: JSON.stringify(body) });
const get = (qs = '') => new NextRequest(`http://localhost/api/admin/outside-refunds${qs}`);
const params = (id: string) => ({ params: Promise.resolve({ id }) });

const { GET: list } = await import('@/app/api/admin/outside-refunds/route');
const { POST: record } = await import('@/app/api/admin/outside-refunds/[id]/record/route');
const { POST: close } = await import('@/app/api/admin/outside-refunds/[id]/close/route');
const { POST: decide } = await import('@/app/api/admin/refunds/[id]/decide/route');

const ev = (o: Row = {}) => ({
  id: EVENT, gateway: 'paystack', provider_refund_id: '7001', payment_id: 'pay-1', business_id: 'b1', currency: 'NGN',
  amount: '250.00', taxed: false, state: 'reported', matched_refund_id: null, recorded_refund_id: null,
  decided_by: null, decided_at: null, close_reason: null, reported_at: '2026-12-28T10:00:00Z', created_at: '2026-12-28T10:00:00Z', ...o,
});

beforeEach(() => {
  Object.assign(st, { role: 'admin', sessionId: 'sess-1', rpc: [], rpcAnswer: {}, rows: {}, errors: {}, reads: [] });
});

describe('GET /api/admin/outside-refunds', () => {
  it('full admins only: every other role is refused', async () => {
    for (const role of ['finance', 'operations', 'support']) {
      st.role = role;
      expect((await list(get())).status).toBe(403);
    }
  });

  it('defaults to reported events, newest first, with shop, siblings, refunds and the F13 flag', async () => {
    st.rows.outside_refund_events = [ev(), ev({ id: 'ev-2', provider_refund_id: 'dispute_88', amount: '100.00', created_at: '2026-12-28T09:00:00Z' })];
    st.rows.refunds = [{ id: REFUND, payment_id: 'pay-1', amount: '50.00', status: 'success', provider_refund_id: 'rf_own', created_at: '2026-12-27T10:00:00Z' }];
    st.rows.businesses = [{ id: 'b1', name: 'Mama Put' }];
    const res = await list(get());
    expect(res.status).toBe(200);
    const first = st.reads[0];
    expect(first.table).toBe('outside_refund_events');
    expect(first.ops).toContainEqual(['eq', ['state', 'reported']]);
    expect(first.ops).toContainEqual(['order', ['created_at', { ascending: false }]]);
    expect(first.ops).toContainEqual(['limit', [200]]);
    const { events } = await res.json();
    expect(events[0]).toMatchObject({ id: EVENT, amount: 250, shop: 'Mama Put', warning: true, decided_by_name: null });
    expect(events[0].siblings).toEqual([{ id: 'ev-2', state: 'reported', amount: 100, provider_refund_id: 'dispute_88', created_at: '2026-12-28T09:00:00Z' }]);
    expect(events[0].refunds).toEqual([{ id: REFUND, amount: 50, status: 'success', provider_refund_id: 'rf_own', created_at: '2026-12-27T10:00:00Z' }]);
  });

  it('?state=all reads every state; an unknown state is refused', async () => {
    st.rows.outside_refund_events = [];
    expect((await list(get('?state=all'))).status).toBe(200);
    expect(st.reads[0].ops.some(([m]) => m === 'eq')).toBe(false);
    expect((await list(get('?state=bogus'))).status).toBe(400);
  });

  it('a read error answers 500 with the approved words', async () => {
    st.errors.outside_refund_events = { message: 'down' };
    const res = await list(get());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Provider refunds could not be read.' });
  });
});

describe('F13 possible double', () => {
  it('two open events, or one open event plus a refund that is not its own, warn; closed and own do not', async () => {
    const { possibleDouble } = await import('@/lib/payments/outside-refund-admin');
    const e = (id: string, state: string, own: Row = {}) => ({ id, state, matched_refund_id: null, recorded_refund_id: null, ...own });
    expect(possibleDouble([e('a', 'reported'), e('b', 'deferred')], [])).toBe(true);
    expect(possibleDouble([e('a', 'reported'), e('b', 'closed')], [])).toBe(false);
    expect(possibleDouble([e('a', 'reported')], [{ id: 'r1', status: 'success' }])).toBe(true);
    expect(possibleDouble([e('a', 'reported')], [{ id: 'r1', status: 'failed' }, { id: 'r2', status: 'declined' }])).toBe(false);
    expect(possibleDouble([e('a', 'matched', { matched_refund_id: 'r1' })], [{ id: 'r1', status: 'success' }])).toBe(false);
    expect(possibleDouble([e('a', 'closed')], [{ id: 'r1', status: 'success' }])).toBe(false);
  });
});

describe('POST /api/admin/outside-refunds/[id]/record', () => {
  beforeEach(() => { st.rows.outside_refund_events = { id: EVENT, provider_refund_id: '7001', amount: '250.00' }; });

  it('sends the event\'s own provider id and amount, never the request\'s; returns the refund', async () => {
    st.rpcAnswer.svc_record_outside_refund = { data: { status: 'recorded', refund_id: REFUND } };
    const res = await record(post({ stepUpId: STEP, providerStatus: 'succeeded', providerRefundId: 'forged', amount: 1 }), params(EVENT));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, status: 'recorded', refundId: REFUND });
    expect(st.rpc).toEqual([['svc_record_outside_refund', {
      p_event_id: EVENT, p_admin_id: 'admin-1', p_session_id: 'sess-1', p_step_up_id: STEP,
      p_provider_refund_id: '7001', p_provider_status: 'succeeded', p_provider_amount: '250.00',
    }]]);
  });

  it('full admins only; a step-up and session are required before anything is read', async () => {
    st.role = 'finance';
    expect((await record(post({ stepUpId: STEP, providerStatus: 'succeeded' }), params(EVENT))).status).toBe(403);
    st.role = 'admin';
    expect((await record(post({ providerStatus: 'succeeded' }), params(EVENT))).status).toBe(403);
    st.sessionId = undefined;
    expect((await record(post({ stepUpId: STEP, providerStatus: 'succeeded' }), params(EVENT))).status).toBe(403);
    expect(st.rpc).toEqual([]);
  });

  it.each([
    ['not_reported', 'This event was already decided.'],
    ['taxed', "Taxed sale: resolved by the Owner's taxed-refund process."],
    ['provider_not_succeeded', 'Wait until the provider shows the refund or chargeback as final.'],
    ['provider_id_mismatch', "The provider's record does not match this event. Check the provider dashboard."],
    ['amount_mismatch', "The provider's record does not match this event. Check the provider dashboard."],
    ['in_app_refund_active', 'A refund made in Waaiio is still running on this payment. Try again when it finishes.'],
    ['over_remaining', "This would refund more than the shop's part of the payment. Check the provider record."],
  ])('refusal %s: 409 with the approved words', async (reason, words) => {
    st.rpcAnswer.svc_record_outside_refund = { data: { status: 'refused', reason } };
    const res = await record(post({ stepUpId: STEP, providerStatus: 'succeeded' }), params(EVENT));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: words, code: `outside_refund_${reason}` });
  });

  it('an unknown event: 404; a read error: 500 and nothing recorded', async () => {
    st.rows.outside_refund_events = null;
    expect((await record(post({ stepUpId: STEP, providerStatus: 'succeeded' }), params(EVENT))).status).toBe(404);
    st.errors.outside_refund_events = { message: 'down' };
    expect((await record(post({ stepUpId: STEP, providerStatus: 'succeeded' }), params(EVENT))).status).toBe(500);
    expect(st.rpc).toEqual([]);
  });

  it('a stale or used step-up is mapped as elsewhere', async () => {
    st.rpcAnswer.svc_record_outside_refund = { error: { message: 'step_up_stale' } };
    const res = await record(post({ stepUpId: STEP, providerStatus: 'succeeded' }), params(EVENT));
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('step_up_stale');
  });
});

describe('record and close: an id that is not a UUID', () => {
  it('is refused with 400 before any read, step-up or database call', async () => {
    for (const handler of [record, close]) {
      const res = await handler(post({ stepUpId: STEP, reason: 'x', providerStatus: 'succeeded' }), params('not-a-uuid'));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Event not found.', code: 'outside_refund_invalid_id' });
    }
    expect(st.rpc).toEqual([]);
  });
});

describe('POST /api/admin/outside-refunds/[id]/close', () => {
  it('closes with the reason; the database trims it and binds the step-up to it', async () => {
    st.rpcAnswer.svc_close_outside_refund = { data: { status: 'closed' } };
    const res = await close(post({ stepUpId: STEP, reason: '  Duplicate of a refund already recorded  ' }), params(EVENT));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, status: 'closed' });
    expect(st.rpc).toEqual([['svc_close_outside_refund', {
      p_event_id: EVENT, p_admin_id: 'admin-1', p_session_id: 'sess-1', p_step_up_id: STEP, p_reason: '  Duplicate of a refund already recorded  ',
    }]]);
  });

  it('a blank or over-long reason is refused before the database', async () => {
    for (const reason of ['', '    ', 'x'.repeat(501), undefined]) {
      const res = await close(post({ stepUpId: STEP, reason }), params(EVENT));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Give a reason (up to 500 characters).', code: 'outside_refund_reason_required' });
    }
    expect(st.rpc).toEqual([]);
  });

  it('already decided: 409; unknown: 404; full admins only', async () => {
    st.rpcAnswer.svc_close_outside_refund = { data: { status: 'refused', reason: 'not_open' } };
    let res = await close(post({ stepUpId: STEP, reason: 'x' }), params(EVENT));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'This event was already decided.', code: 'outside_refund_not_open' });
    st.rpcAnswer.svc_close_outside_refund = { error: { message: 'outside_refund_not_found' } };
    res = await close(post({ stepUpId: STEP, reason: 'x' }), params(EVENT));
    expect(res.status).toBe(404);
    st.role = 'support';
    expect((await close(post({ stepUpId: STEP, reason: 'x' }), params(EVENT))).status).toBe(403);
  });
});

describe('F17a: approving a waiting refund while a provider event is open', () => {
  beforeEach(() => {
    st.rows.refunds = { id: REFUND, amount: 100000, business_id: 'b1', payment_id: 'pay-1' };
    st.rows.payments = { currency: 'NGN' };
    st.rows.businesses = { name: 'Mama Put', owner_id: 'owner-1' };
    st.rows.profiles = { email: 'owner@shop.test' };
    process.env.ENABLE_PAYOUTS = 'true';
  });

  it('a reported or deferred event refuses Approve with the approved words; the decision is not sent to the database', async () => {
    st.rows.outside_refund_events = [{ id: EVENT }];
    const res = await decide(post({ decision: 'approve', reason: 'ok', stepUpId: STEP }), params(REFUND));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "Can't approve: a provider refund or dispute arrived on this payment. Decline this refund. The shop can ask again once the dispute is resolved.",
      code: 'refund_provider_event_open',
    });
    const check = st.reads.find(r => r.table === 'outside_refund_events')!;
    expect(check.ops).toContainEqual(['eq', ['payment_id', 'pay-1']]);
    expect(check.ops).toContainEqual(['in', ['state', ['reported', 'deferred']]]);
    expect(st.rpc.map(([n]) => n)).not.toContain('svc_decide_waiting_refund');
  });

  it('when the check cannot run, nothing is decided', async () => {
    st.errors.outside_refund_events = { message: 'down' };
    const res = await decide(post({ decision: 'approve', reason: 'ok', stepUpId: STEP }), params(REFUND));
    expect(res.status).toBe(500);
    expect(st.rpc.map(([n]) => n)).not.toContain('svc_decide_waiting_refund');
  });

  it('Decline is never blocked, and Approve goes ahead when no event is open', async () => {
    st.rows.outside_refund_events = [{ id: EVENT }];
    st.rpcAnswer.svc_decide_waiting_refund = { data: { status: 'declined' } };
    await decide(post({ decision: 'decline', reason: 'dispute open', stepUpId: STEP }), params(REFUND));
    expect(st.rpc.map(([n]) => n)).toContain('svc_decide_waiting_refund');
    expect(st.reads.some(r => r.table === 'outside_refund_events')).toBe(false);
    st.rpc = []; st.rows.outside_refund_events = [];
    st.rpcAnswer.svc_decide_waiting_refund = { data: { status: 'approved' } };
    await decide(post({ decision: 'approve', reason: 'ok', stepUpId: STEP }), params(REFUND));
    expect(st.rpc.map(([n]) => n)).toContain('svc_decide_waiting_refund');
  });
});
