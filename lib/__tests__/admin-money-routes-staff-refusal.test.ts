/**
 * Admin redesign D5 / S12: every staff role can SEE payments, only full admins
 * can MOVE money. This regression pins the server side of that rule: support,
 * finance and operations (signed in with MFA, aal2) are refused by every
 * money-moving admin route, and support/operations by the admin+finance payout
 * reads (one of which takes the settlement lock). Each handler runs for real
 * through requirePlatformAdmin; Supabase is mocked only at its boundary.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const f = vi.hoisted(() => ({ role: 'support', tables: [] as string[], rpcs: [] as string[] }));
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    from: (table: string) => {
      f.tables.push(table);
      const q: any = {};
      for (const m of ['select', 'eq', 'in', 'order', 'limit', 'range', 'is', 'not', 'gte', 'lte', 'insert', 'update', 'upsert', 'delete']) q[m] = () => q;
      q.maybeSingle = async () => ({ data: null, error: null });
      q.single = async () => ({ data: null, error: null });
      q.then = (resolve: any) => Promise.resolve({ data: [], error: null }).then(resolve);
      return q;
    },
    auth: {
      getClaims: async () => ({ data: { claims: { sub: 'actor', session_id: 'session', aal: 'aal2' } } }),
      getUser: async () => ({ data: { user: { id: 'actor', email: 'staff@example.invalid', app_metadata: { role: f.role } } } }),
    },
    rpc: (name: string) => {
      if (name !== 'admin_session_exists' && !name.includes('session')) f.rpcs.push(name);
      return { maybeSingle: async () => ({ data: { session_exists: true }, error: null }), then: (r: any) => Promise.resolve({ data: null, error: null }).then(r) };
    },
  }),
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getSession: async () => ({ data: { session: null } }), getUser: async () => ({ data: { user: null } }) } }) }));

const ID = '11111111-1111-4111-8111-111111111111';
const req = (method: string, path: string) => new NextRequest(`https://staging.waaiio.com${path}`, {
  method,
  headers: { Origin: 'https://admin-staging.waaiio.com', Authorization: 'Bearer test', 'Content-Type': 'application/json' },
  ...(method === 'GET' ? {} : { body: JSON.stringify({ id: ID, payoutId: ID, paymentId: ID, amount: 1, businessId: ID, tier: 'pro' }) }),
});
const ctx = { params: Promise.resolve({ id: ID }) };

// [module path, handler, method] — every money-moving admin handler (full admin only).
const MONEY_ROUTES: Array<[string, string, string]> = [
  ['@/app/api/admin/payments/refund/route', 'POST', 'POST'],
  ['@/app/api/admin/refunds/[id]/decide/route', 'POST', 'POST'],
  ['@/app/api/admin/refund-requests/[id]/decide/route', 'POST', 'POST'],
  ['@/app/api/admin/payouts/[id]/approve/route', 'POST', 'POST'],
  ['@/app/api/admin/payouts/[id]/cancel-unsent/route', 'POST', 'POST'],
  ['@/app/api/admin/payouts/[id]/confirm-settlement/route', 'POST', 'POST'],
  ['@/app/api/admin/payouts/[id]/force-settle/route', 'POST', 'POST'],
  ['@/app/api/admin/payouts/[id]/record-sent/route', 'POST', 'POST'],
  ['@/app/api/admin/payouts/[id]/reject/route', 'POST', 'POST'],
  ['@/app/api/admin/payouts/[id]/release-withheld/route', 'POST', 'POST'],
  ['@/app/api/admin/payouts/generate/route', 'POST', 'POST'],
  ['@/app/api/admin/reseller-payouts/route', 'POST', 'POST'],
  ['@/app/api/admin/reseller-payouts/[id]/route', 'PATCH', 'PATCH'],
  ['@/app/api/admin/subscriptions/route', 'POST', 'POST'],
  ['@/app/api/admin/recurring/route', 'POST', 'POST'],
  ['@/app/api/admin/businesses/[id]/tier/route', 'POST', 'POST'],
  ['@/app/api/admin/platform-settings/fee-bank/route', 'PUT', 'PUT'],
];

// Admin + finance payout reads: support and operations must be refused.
const PAYOUT_READS: Array<[string, string]> = [
  ['@/app/api/admin/payouts/route', '/api/admin/payouts'],
  ['@/app/api/admin/payouts/figures/route', `/api/admin/payouts/figures?businessId=${ID}&currency=GBP`],
  ['@/app/api/admin/payouts/owed-summary/route', '/api/admin/payouts/owed-summary'],
  ['@/app/api/admin/payouts/split-balances/route', '/api/admin/payouts/split-balances'],
  ['@/app/api/admin/payouts/quiet-debts/route', '/api/admin/payouts/quiet-debts'],
];

// Payouts are switched off in production (ENABLE_PAYOUTS); turn the kill switch
// on here so the role check itself is what refuses the request.
beforeEach(() => { f.tables = []; f.rpcs = []; vi.stubEnv('ENABLE_PAYOUTS', 'true'); });

describe('money-moving admin routes refuse every staff role except full admin', () => {
  for (const role of ['support', 'finance', 'operations']) {
    for (const [path, handler, method] of MONEY_ROUTES) {
      it(`${role} (aal2) is refused by ${method} ${path.replace('@/app', '')}`, async () => {
        f.role = role;
        const mod = await import(/* @vite-ignore */ path);
        const res = await mod[handler](req(method, '/api/admin/x'), ctx);
        expect([401, 403]).toContain(res.status);
        expect((await res.clone().json().catch(() => ({})))?.code).toBeUndefined();
        // Refused before touching any money table or calling any money function.
        expect(f.tables.filter(t => !['admin_sessions', 'admin_audit_log'].includes(t))).toEqual([]);
        expect(f.rpcs).toEqual([]);
      });
    }
  }
});

describe('admin + finance payout reads refuse support and operations', () => {
  for (const role of ['support', 'operations']) {
    for (const [path, url] of PAYOUT_READS) {
      it(`${role} (aal2) is refused by GET ${url.split('?')[0]}`, async () => {
        f.role = role;
        const mod = await import(/* @vite-ignore */ path);
        const res = await mod.GET(req('GET', url), ctx);
        expect([401, 403]).toContain(res.status);
        expect(f.rpcs).toEqual([]);
      });
    }
  }
});

describe('control: the refusal comes from the role check', () => {
  for (const [path, handler, method] of MONEY_ROUTES) {
    it(`a full admin gets past the role check of ${method} ${path.replace('@/app', '')}`, async () => {
      const mod = await import(/* @vite-ignore */ path);
      // What a refused staff member gets from this route.
      f.role = 'support'; f.tables = []; f.rpcs = [];
      const staff = await mod[handler](req(method, '/api/admin/x'), ctx);
      const staffSeen = { status: staff.status, body: await staff.clone().json().catch(() => null) };
      // A full admin must get something else, or reach a table or function.
      f.role = 'admin'; f.tables = []; f.rpcs = [];
      let adminSeen: { status: number; body: unknown } | null = null;
      try {
        const res = await mod[handler](req(method, '/api/admin/x'), ctx);
        adminSeen = { status: res.status, body: await res.clone().json().catch(() => null) };
      } catch { adminSeen = null; }
      const reachedData = f.tables.some(t => !['admin_sessions', 'admin_audit_log'].includes(t)) || f.rpcs.length > 0;
      const answeredDifferently = adminSeen !== null && JSON.stringify(adminSeen) !== JSON.stringify(staffSeen);
      expect(reachedData || answeredDifferently).toBe(true);
    });
  }
});
