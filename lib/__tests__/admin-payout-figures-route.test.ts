/**
 * AT-31 (refund fix PR 4): the admin payout figures route. Admin and finance
 * roles may read a shop's figures; support and operations are refused. The
 * figures come only from the database function (svc_payout_figures), passed
 * through unchanged. The real route handler; the role check is the real
 * requiredRole list handed to requirePlatformAdmin.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const st = vi.hoisted(() => ({ role: 'admin', calls: [] as unknown[][], rpcResult: { owed_now: 152000, debt_view: 152000 } as unknown, rpcError: null as null | { message: string } }));

vi.mock('@/lib/admin-auth', () => ({
  requirePlatformAdmin: vi.fn(async (_req: unknown, opts?: { requiredRole?: string | string[] }) => {
    const required = opts?.requiredRole ? (Array.isArray(opts.requiredRole) ? opts.requiredRole : [opts.requiredRole]) : null;
    if (required && !required.includes(st.role)) return null;
    return { id: 'a1', userId: 'a1', role: st.role, aal: 'aal2' };
  }),
}));
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    rpc: async (name: string, args: unknown) => { st.calls.push([name, args]); return { data: st.rpcResult, error: st.rpcError }; },
  }),
}));

const BIZ = '11111111-1111-4111-8111-111111111111';
const PAYOUT = '22222222-2222-4222-8222-222222222222';
async function get(query: string) {
  const { GET } = await import('@/app/api/admin/payouts/figures/route');
  const res = await GET(new NextRequest(`http://localhost/api/admin/payouts/figures?${query}`));
  return { status: res.status, body: await res.json() };
}

beforeEach(() => { st.role = 'admin'; st.calls = []; st.rpcResult = { owed_now: 152000, debt_view: 152000 }; st.rpcError = null; });

describe('AT-31 admin payout figures route', () => {
  it('admin and finance may read; the figures are the database function\'s, unchanged', async () => {
    for (const role of ['admin', 'finance']) {
      st.role = role; st.calls = [];
      const r = await get(`businessId=${BIZ}&currency=NGN&payoutId=${PAYOUT}`);
      expect({ role, status: r.status }).toEqual({ role, status: 200 });
      expect(r.body).toEqual({ business_id: BIZ, currency: 'NGN', payout_id: PAYOUT, figures: { owed_now: 152000, debt_view: 152000 } });
      expect(st.calls).toEqual([['svc_payout_figures', { p_business_id: BIZ, p_currency: 'NGN', p_payout_id: PAYOUT }]]);
    }
  });

  it('support and operations are refused before anything is read', async () => {
    for (const role of ['support', 'operations']) {
      st.role = role;
      expect({ role, status: (await get(`businessId=${BIZ}&currency=NGN`)).status }).toEqual({ role, status: 403 });
    }
    expect(st.calls).toEqual([]);
  });

  it('a refusal is passed on as it is (never guessed)', async () => {
    st.rpcResult = { refused: 'accounting_hold' };
    expect((await get(`businessId=${BIZ}&currency=NGN`)).body.figures).toEqual({ refused: 'accounting_hold' });
  });

  it('bad parameters are refused; a payout of another shop is a 400; a database error is a 500', async () => {
    expect((await get('businessId=x&currency=NGN')).status).toBe(400);
    expect((await get(`businessId=${BIZ}&currency=ngn`)).status).toBe(400);
    expect((await get(`businessId=${BIZ}&currency=NGN&payoutId=nope`)).status).toBe(400);
    st.rpcError = { message: 'payout_figures_payout_mismatch' };
    expect((await get(`businessId=${BIZ}&currency=NGN&payoutId=${PAYOUT}`)).status).toBe(400);
    st.rpcError = { message: 'connection reset' };
    expect((await get(`businessId=${BIZ}&currency=NGN`)).status).toBe(500);
  });
});
