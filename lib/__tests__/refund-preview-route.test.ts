/**
 * Refund fix PR 6b: GET /api/payments/refund/preview. The same checks as the
 * refund POST (signed in, owns the shop, may manage payments, the payment is
 * the shop's), the send's amount rule (more than 0, at most what is left, in
 * whole cents), and the database's figures passed through, read only.
 * Chargeback pickup F17: refused while a provider refund or dispute is open on
 * the payment, and when that check cannot run.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

type Row = Record<string, unknown>;
const st = vi.hoisted(() => ({
  user: { id: 'owner-1' } as { id: string } | null,
  business: { id: 'b' } as Row | null,
  payment: { id: 'p', amount: 100000, refund_amount: 40000 } as Row | null,
  allowed: true,
  rpc: [] as [string, Row][],
  answer: { held: true, currency: 'NGN', full: true } as Row,
  rpcError: null as { message: string } | null,
  writes: 0,
  events: [] as Row[],
  eventsError: null as { message: string } | null,
}));
const PAY = '11111111-1111-4111-8111-111111111111';
const BIZ = '22222222-2222-4222-8222-222222222222';

function table(name: string) {
  const q: Row = {};
  for (const f of ['select', 'eq', 'in', 'limit']) q[f] = () => q;
  // Chargeback pickup F17: the open provider event check reads outside_refund_events as a list.
  q.then = (a: (r: unknown) => unknown, b: (e: unknown) => unknown) =>
    Promise.resolve(name === 'outside_refund_events' ? { data: st.eventsError ? null : st.events, error: st.eventsError } : { data: [], error: null }).then(a, b);
  for (const f of ['insert', 'update', 'delete', 'upsert']) q[f] = () => { st.writes++; return q; };
  q.single = async () => ({ data: name === 'businesses' ? st.business : name === 'payments' ? st.payment : null, error: null });
  return q;
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getUser: async () => ({ data: { user: st.user } }) }, from: table }) }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => ({
  from: table,
  rpc: async (name: string, args: Row) => { st.rpc.push([name, args]); return { data: st.rpcError ? null : st.answer, error: st.rpcError }; },
}) }));
vi.mock('@/lib/capabilities/api-guard', () => ({ requireCapability: async () => (st.allowed ? { allowed: true } : { allowed: false, status: 403, denial: { error: 'denied' } }) }));
vi.mock('@/lib/logger', () => ({ logger: { withContext: () => ({ error: vi.fn() }) } }));

import { GET } from '@/app/api/payments/refund/preview/route';

async function call(q: Record<string, string>) {
  const res = await GET(new NextRequest(`http://x/api/payments/refund/preview?${new URLSearchParams(q)}`));
  return { status: res.status, body: await res.json() };
}
const ok = { paymentId: PAY, businessId: BIZ, amount: '60000' };

beforeEach(() => {
  st.user = { id: 'owner-1' }; st.business = { id: BIZ }; st.payment = { id: PAY, amount: 100000, refund_amount: 40000 };
  st.allowed = true; st.rpc = []; st.answer = { held: true, currency: 'NGN', full: true }; st.rpcError = null; st.writes = 0;
  st.events = []; st.eventsError = null;
});

describe('GET /api/payments/refund/preview', () => {
  it('passes the database figures through for the exact amount; writes nothing', async () => {
    expect(await call(ok)).toEqual({ status: 200, body: { held: true, currency: 'NGN', full: true } });
    expect(st.rpc).toEqual([['svc_refund_preview', { p_payment_id: PAY, p_business_id: BIZ, p_amount: 60000 }]]);
    expect(st.writes).toBe(0);
  });

  it('a sale Waaiio does not hold: held false', async () => {
    st.answer = { held: false, currency: 'NGN' };
    expect((await call(ok)).body).toEqual({ held: false, currency: 'NGN' });
  });

  it('refuses: not signed in, not the owner, not allowed, not the shop\'s payment', async () => {
    st.user = null; expect((await call(ok)).status).toBe(401);
    st.user = { id: 'owner-1' }; st.business = null; expect((await call(ok)).status).toBe(403);
    st.business = { id: BIZ }; st.allowed = false; expect((await call(ok)).status).toBe(403);
    st.allowed = true; st.payment = null; expect((await call(ok)).status).toBe(404);
    expect(st.rpc).toEqual([]);
  });

  it('the send\'s amount rule: more than 0, at most what is left (in whole cents), valid ids', async () => {
    for (const amount of ['0', '-1', 'abc', '60000.01']) {
      expect({ amount, status: (await call({ ...ok, amount })).status }).toEqual({ amount, status: 400 });
    }
    expect((await call({ ...ok, paymentId: 'not-a-uuid' })).status).toBe(400);
    expect((await call({ ...ok, amount: '60000.004' })).status).toBe(200); // rounds to 60000.00: allowed
    expect(st.rpc.at(-1)?.[1].p_amount).toBe(60000);
  });

  it('a database error: 500, no figures', async () => {
    st.rpcError = { message: 'boom' };
    expect(await call(ok)).toEqual({ status: 500, body: { error: 'The refund details could not be worked out.' } });
  });

  it('F17: a provider refund or dispute open on the payment refuses the preview; the figures are not read', async () => {
    st.events = [{ id: 'ev-1' }];
    expect(await call(ok)).toEqual({ status: 409, body: {
      error: 'Waaiio is reviewing a bank dispute or provider refund on this payment. Contact support before refunding.', code: 'provider_event_open',
    } });
    expect(st.rpc).toEqual([]);
  });

  it('F17: when the check cannot run, the preview refuses too', async () => {
    st.eventsError = { message: 'timeout' };
    expect(await call(ok)).toEqual({ status: 409, body: { error: 'The refund could not be checked right now. Please try again.', code: 'provider_event_open' } });
    expect(st.rpc).toEqual([]);
  });
});
