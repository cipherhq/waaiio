/**
 * #1792 S3, S4: the class create and edit routes accept a deposit per spot and check it with the Services rule.
 * Runs the real route handlers with the auth, guard and database clients mocked.
 */
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  user: { id: 'owner-1' } as { id: string } | null,
  allowed: true,
  cls: null as Record<string, unknown> | null,
  rpcCalls: [] as Array<{ fn: string; args: Record<string, unknown> }>,
  updates: [] as Record<string, unknown>[],
  guardCalls: [] as Record<string, unknown>[],
}));

vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: async () => null, getRateLimitKey: () => 'k' }));
vi.mock('@/lib/logger', () => ({ logger: { withContext: () => ({ error: vi.fn(), info: vi.fn(), warn: vi.fn() }) } }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getUser: async () => ({ data: { user: m.user } }) } }) }));
vi.mock('@/lib/capabilities/api-guard', () => ({
  requireCapability: async (_s: unknown, _svc: unknown, opts: Record<string, unknown>) => {
    m.guardCalls.push(opts);
    return m.allowed ? { allowed: true } : { allowed: false, status: 403, denial: { error: 'Forbidden' } };
  },
}));
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    rpc: async (fn: string, args: Record<string, unknown>) => {
      m.rpcCalls.push({ fn, args });
      return { data: { success: true, service_id: 'new-1' }, error: null };
    },
    from: () => {
      const q: Record<string, unknown> = {};
      let patch: Record<string, unknown> | null = null;
      for (const k of ['select', 'eq', 'is', 'order']) q[k] = () => q;
      q.update = (p: Record<string, unknown>) => { patch = p; m.updates.push(p); return q; };
      q.single = async () => (m.cls ? { data: m.cls, error: null } : { data: null, error: { code: 'PGRST116' } });
      q.maybeSingle = q.single;
      q.then = (r: (v: unknown) => unknown) => Promise.resolve({ data: patch ? null : [], error: null }).then(r);
      return q;
    },
  }),
}));

import { POST } from '@/app/api/classes/create/route';
import { PATCH } from '@/app/api/classes/[id]/route';

const FIXED_MSG = 'For fixed-price services and appointments, the deposit cannot exceed the price.';
const post = (body: Record<string, unknown>) => POST(new NextRequest('http://x/api/classes/create', { method: 'POST', body: JSON.stringify(body) }));
const patch = (body: Record<string, unknown>) => PATCH(
  new NextRequest('http://x/api/classes/cls-1', { method: 'PATCH', body: JSON.stringify(body) }),
  { params: Promise.resolve({ id: 'cls-1' }) },
);
const base = { businessId: 'biz-1', name: 'Yoga', price: 1000 };

beforeEach(() => {
  m.user = { id: 'owner-1' };
  m.allowed = true;
  m.cls = { id: 'cls-1', business_id: 'biz-1', is_class: true, is_active: true, deleted_at: null, price: 1000, deposit_amount: 300, price_is_variable: false };
  m.rpcCalls.length = 0;
  m.updates.length = 0;
  m.guardCalls.length = 0;
});

describe('#1792 S4 POST /api/classes/create', () => {
  it('passes a valid deposit to create_class_atomic', async () => {
    const res = await post({ ...base, depositAmount: 500 });
    expect(res.status).toBe(201);
    expect(m.rpcCalls[0]).toMatchObject({ fn: 'create_class_atomic', args: { p_price: 1000, p_deposit_amount: 500 } });
  });

  it('no deposit sent means 0', async () => {
    expect((await post(base)).status).toBe(201);
    expect(m.rpcCalls[0].args.p_deposit_amount).toBe(0);
  });

  it('deposit equal to the price is accepted (full payment at booking)', async () => {
    expect((await post({ ...base, depositAmount: 1000 })).status).toBe(201);
  });

  it.each([[-1], [10.5], ['500']])('refuses %p with 400 and creates nothing', async (d) => {
    const res = await post({ ...base, depositAmount: d });
    expect(res.status).toBe(400);
    expect(m.rpcCalls).toHaveLength(0);
  });

  it('refuses a deposit above the price with the Services message', async () => {
    const res = await post({ ...base, depositAmount: 1500 });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe(FIXED_MSG);
    expect(m.rpcCalls).toHaveLength(0);
  });

  it('a free class accepts only 0', async () => {
    expect((await post({ ...base, price: 0, depositAmount: 100 })).status).toBe(400);
    expect((await post({ ...base, price: 0, depositAmount: 0 })).status).toBe(201);
  });

  it('unauthenticated → 401 and the capability guard still decides', async () => {
    m.user = null;
    expect((await post({ ...base, depositAmount: 100 })).status).toBe(401);
    m.user = { id: 'owner-1' };
    m.allowed = false;
    expect((await post({ ...base, depositAmount: 100 })).status).toBe(403);
    expect(m.rpcCalls).toHaveLength(0);
  });
});

describe('#1792 S3 PATCH /api/classes/[id]', () => {
  it('saves a valid deposit', async () => {
    expect((await patch({ depositAmount: 800 })).status).toBe(200);
    expect(m.updates[0]).toEqual({ deposit_amount: 800 });
  });

  it('no deposit sent leaves it unchanged', async () => {
    expect((await patch({ name: 'New name' })).status).toBe(200);
    expect(m.updates[0]).not.toHaveProperty('deposit_amount');
  });

  it.each([[-5], [2.5], ['100']])('refuses %p with 400 and writes nothing', async (d) => {
    expect((await patch({ depositAmount: d })).status).toBe(400);
    expect(m.updates).toHaveLength(0);
  });

  it('refuses a deposit above a fixed price with the Services message', async () => {
    const res = await patch({ depositAmount: 1200 });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe(FIXED_MSG);
    expect(m.updates).toHaveLength(0);
  });

  it('a price-only edit below the stored deposit → 400, not a database error', async () => {
    const res = await patch({ price: 200 });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe(FIXED_MSG);
    expect(m.updates).toHaveLength(0);
  });

  it('a new price and a new deposit are checked together', async () => {
    expect((await patch({ price: 2000, depositAmount: 1500 })).status).toBe(200);
    expect(m.updates[0]).toEqual({ price: 2000, deposit_amount: 1500 });
  });

  it('a variable-price class accepts a deposit above its price', async () => {
    m.cls = { ...m.cls!, price_is_variable: true };
    expect((await patch({ depositAmount: 5000 })).status).toBe(200);
    expect(m.updates[0]).toEqual({ deposit_amount: 5000 });
  });

  it("another business's class is denied by the guard before any write", async () => {
    m.allowed = false;
    expect((await patch({ depositAmount: 100 })).status).toBe(403);
    expect(m.guardCalls[0]).toMatchObject({ businessId: 'biz-1', action: 'manage_existing' });
    expect(m.updates).toHaveLength(0);
  });

  it('a class that does not exist → 404', async () => {
    m.cls = null;
    expect((await patch({ depositAmount: 100 })).status).toBe(404);
  });
});
