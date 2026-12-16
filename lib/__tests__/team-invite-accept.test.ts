/**
 * POST /api/team/accept: only the invited person can accept, once.
 *
 * Handler tests over an in-memory business_members row. The fake service
 * client applies an update only when every .eq() condition matches the row at
 * the moment of the write (as PostgreSQL does for one UPDATE statement), so the
 * concurrent case below proves the route relies on a conditioned update, not
 * on its earlier read. The same single-statement guarantee is proven on real
 * PostgreSQL in hardening-630.pg.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

type Row = Record<string, unknown>;
type User = { id: string; email?: string; email_confirmed_at?: string | null } | null;

const m = vi.hoisted(() => ({
  user: null as User,
  row: {} as Row,
  updates: [] as Row[],
  readGate: null as null | Promise<void>,
}));

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: m.user } }) } }),
}));

vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    from: (table: string) => {
      if (table === 'businesses') {
        const chain = { select: () => chain, eq: () => chain, single: async () => ({ data: { name: 'Sample Mart' } }) };
        return chain;
      }
      return {
        select: () => {
          const conds: Array<[string, unknown]> = [];
          const chain = {
            eq: (col: string, val: unknown) => { conds.push([col, val]); return chain; },
            maybeSingle: async () => {
              const snapshot = { ...m.row };
              if (m.readGate) await m.readGate; // both requests read before either writes
              return { data: conds.every(([c, v]) => snapshot[c] === v) ? snapshot : null };
            },
          };
          return chain;
        },
        update: (patch: Row) => {
          const conds: Array<[string, unknown]> = [];
          const chain = {
            eq: (col: string, val: unknown) => { conds.push([col, val]); return chain; },
            select: async () => {
              if (!conds.every(([c, v]) => m.row[c] === v)) return { data: [], error: null };
              m.row = { ...m.row, ...patch };
              m.updates.push(patch);
              return { data: [{ id: m.row.id }], error: null };
            },
          };
          return chain;
        },
      };
    },
  }),
}));

import { POST } from '@/app/api/team/accept/route';

const TOKEN = 'tok_1234567890';
const invited = (): Row => ({
  id: 'member-1', email: 'Staff@Example.com', role: 'staff', status: 'invited',
  invited_at: new Date().toISOString(), business_id: 'biz-1', invite_token: TOKEN, user_id: null,
});
const accept = (token: unknown = TOKEN) =>
  POST(new NextRequest('https://x.test/api/team/accept', { method: 'POST', body: JSON.stringify({ token }) }));

beforeEach(() => {
  m.row = invited();
  m.updates = [];
  m.readGate = null;
  m.user = { id: 'user-a', email: 'staff@example.com', email_confirmed_at: '2026-12-01T00:00:00Z' };
});

describe('team invite accept', () => {
  it('accepts for the invited, confirmed email (case-insensitive) and binds that account', async () => {
    const res = await accept();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, business_name: 'Sample Mart', role: 'staff' });
    expect(m.row).toMatchObject({ status: 'active', user_id: 'user-a', invite_token: null });
  });

  it('refuses an invite accepted by a different email', async () => {
    m.user = { id: 'user-b', email: 'someone@else.com', email_confirmed_at: '2026-12-01T00:00:00Z' };
    const res = await accept();
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe('This invitation was sent to a different email address. Please sign in with that email to accept it.');
    expect(m.updates).toHaveLength(0);
    expect(m.row.status).toBe('invited');
  });

  it('refuses an account whose email is not confirmed', async () => {
    m.user = { id: 'user-a', email: 'staff@example.com', email_confirmed_at: null };
    const res = await accept();
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe('Please confirm your email address, then open this invitation again.');
    expect(m.updates).toHaveLength(0);
  });

  it('refuses an account with no email', async () => {
    m.user = { id: 'user-p', email_confirmed_at: '2026-12-01T00:00:00Z' };
    expect((await accept()).status).toBe(403);
    expect(m.updates).toHaveLength(0);
  });

  it('refuses reuse of a link that was already accepted', async () => {
    expect((await accept()).status).toBe(200);
    m.user = { id: 'user-a2', email: 'staff@example.com', email_confirmed_at: '2026-12-01T00:00:00Z' };
    const again = await accept();
    expect(again.status).toBe(404); // token cleared on first use
    expect(m.updates).toHaveLength(1);
    expect(m.row.user_id).toBe('user-a');
  });

  it('two concurrent accepts: exactly one activates, the other is refused', async () => {
    let open!: () => void;
    m.readGate = new Promise<void>(r => { open = r; });
    const both = Promise.all([accept(), accept()]);
    await new Promise(r => setTimeout(r, 0));
    open();
    const [a, b] = await both;
    expect([a.status, b.status].sort()).toEqual([200, 400]);
    const loser = a.status === 400 ? a : b;
    expect((await loser.json()).error).toBe('Already accepted');
    expect(m.updates).toHaveLength(1);
  });

  it('refuses an expired invite without writing', async () => {
    m.row = { ...invited(), invited_at: new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString() };
    expect((await accept()).status).toBe(410);
    expect(m.updates).toHaveLength(0);
  });

  it('refuses a suspended member row', async () => {
    m.row = { ...invited(), status: 'suspended' };
    expect((await accept()).status).toBe(400);
    expect(m.updates).toHaveLength(0);
  });

  it('requires sign-in and a string token', async () => {
    m.user = null;
    expect((await accept()).status).toBe(401);
    m.user = { id: 'user-a', email: 'staff@example.com', email_confirmed_at: '2026-12-01T00:00:00Z' };
    expect((await accept({ $ne: '' })).status).toBe(400);
    expect(m.updates).toHaveLength(0);
  });
});
