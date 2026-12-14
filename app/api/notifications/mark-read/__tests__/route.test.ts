/**
 * POST /api/notifications/mark-read (M620): owner-checked, scoped to the business, sets read_at only
 * on unread rows, never touches status, and refuses bad input before any database call.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const BIZ = '11111111-1111-4111-8111-111111111111';
const N1 = '22222222-2222-4222-8222-222222222222';
const N2 = '33333333-3333-4333-8333-333333333333';

const h = vi.hoisted(() => ({
  auth: null as null | 'unauthorized' | 'forbidden',
  authCalls: [] as Array<{ requireBusinessOwnership?: boolean; body?: Record<string, unknown> }>,
  calls: [] as Array<[string, ...unknown[]]>,
  result: { data: [{ id: 'x' }] as unknown[] | null, error: null as null | { message: string } },
}));

vi.mock('@/lib/rate-limit', () => ({ getRateLimitKey: () => 'k', rateLimitResponseAsync: async () => null }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn() } }));
vi.mock('@/lib/api-auth', () => ({
  authenticateRequest: async (_req: unknown, opts: { requireBusinessOwnership?: boolean; body?: Record<string, unknown> }) => {
    h.authCalls.push(opts);
    if (h.auth === 'unauthorized') return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    if (h.auth === 'forbidden') return NextResponse.json({ error: 'Forbidden: you do not own this business' }, { status: 403 });
    const service = {
      from: (table: string) => {
        h.calls.push(['from', table]);
        const q: any = {};
        for (const m of ['update', 'eq', 'is', 'in', 'select']) q[m] = (...args: unknown[]) => { h.calls.push([m, ...args]); return q; };
        q.then = (resolve: any) => Promise.resolve(h.result).then(resolve);
        return q;
      },
    };
    return { user: { id: 'owner-1' }, businessId: opts.body?.businessId, service };
  },
}));

import { POST } from '../route';

const post = (body: unknown) => POST(new NextRequest('http://localhost/api/notifications/mark-read', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body),
}));
const callsOf = (m: string) => h.calls.filter(c => c[0] === m).map(c => c.slice(1));

afterEach(() => { h.auth = null; h.authCalls = []; h.calls = []; h.result = { data: [{ id: 'x' }], error: null }; });

describe('POST /api/notifications/mark-read', () => {
  it('marks the chosen rows read for the owner\'s business only, unread rows only, read_at only', async () => {
    h.result = { data: [{ id: N1 }, { id: N2 }], error: null };
    const res = await post({ businessId: BIZ, ids: [N1, N2] });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ updated: 2 });
    expect(h.authCalls[0].requireBusinessOwnership).toBe(true);
    expect(callsOf('from')).toEqual([['notifications']]);
    const [[patch]] = callsOf('update') as [[Record<string, unknown>]];
    expect(Object.keys(patch)).toEqual(['read_at']);
    expect(Number.isNaN(Date.parse(patch.read_at as string))).toBe(false);
    expect(callsOf('eq')).toEqual([['business_id', BIZ]]);
    expect(callsOf('is')).toEqual([['read_at', null]]);
    expect(callsOf('in')).toEqual([['id', [N1, N2]]]);
  });

  it('all: true marks every unread row of the business (no id filter)', async () => {
    const res = await post({ businessId: BIZ, all: true });
    expect(res.status).toBe(200);
    expect(callsOf('eq')).toEqual([['business_id', BIZ]]);
    expect(callsOf('is')).toEqual([['read_at', null]]);
    expect(callsOf('in')).toEqual([]);
  });

  it('a user who does not own the business gets 403 and nothing is written', async () => {
    h.auth = 'forbidden';
    const res = await post({ businessId: BIZ, ids: [N1] });
    expect(res.status).toBe(403);
    expect(h.calls).toEqual([]);
  });

  it('no session gets 401 and nothing is written', async () => {
    h.auth = 'unauthorized';
    const res = await post({ businessId: BIZ, all: true });
    expect(res.status).toBe(401);
    expect(h.calls).toEqual([]);
  });

  it.each([
    ['no businessId', { ids: [N1] }],
    ['businessId not a uuid', { businessId: 'biz-1', ids: [N1] }],
    ['no ids and no all', { businessId: BIZ }],
    ['empty ids', { businessId: BIZ, ids: [] }],
    ['an id that is not a uuid', { businessId: BIZ, ids: [N1, "x') or 1=1"] }],
    ['all not exactly true', { businessId: BIZ, all: 'true' }],
    ['more than 100 ids', { businessId: BIZ, ids: Array.from({ length: 101 }, () => N1) }],
    ['an array body', [BIZ]],
    ['invalid JSON', '{nope'],
  ])('refuses %s with 400 before auth or any write', async (_name, body) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(h.authCalls).toEqual([]);
    expect(h.calls).toEqual([]);
  });

  it('a database error returns 500, not success', async () => {
    h.result = { data: null, error: { message: 'boom' } };
    const res = await post({ businessId: BIZ, ids: [N1] });
    expect(res.status).toBe(500);
  });
});
