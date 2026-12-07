/**
 * Refund fix PR 6b (R6, N25, AT-22c, handler side): GET
 * /api/admin/payouts/quiet-debts lists shops whose debt view is below 0 in a
 * currency (from the one sum) and whose last Waaiio-held sale in that currency
 * is more than 90 days old. Real route handler and the real one-sum helpers
 * (shopFigures, heldSaleCurrencies); the database is a stand-in that filters,
 * orders and pages like PostgREST (at most 1,000 rows per read) and records
 * every write. The figures function itself is proven on real PostgreSQL in
 * payout-one-sum.pg.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

type Row = Record<string, any>;
const st = vi.hoisted(() => ({
  role: 'admin' as string,
  tables: {} as Record<string, Row[]>,
  figures: {} as Record<string, unknown>,
  rpc: [] as string[], writes: [] as string[], reads: [] as string[], failTable: '' as string,
}));

vi.mock('@/lib/admin-auth', () => ({
  requirePlatformAdmin: vi.fn(async (_r: unknown, opts?: { requiredRole?: string | string[] }) => {
    const need = opts?.requiredRole ? (Array.isArray(opts.requiredRole) ? opts.requiredRole : [opts.requiredRole]) : null;
    if (need && !need.includes(st.role)) return null;
    return { id: 'admin-1', userId: 'admin-1', role: st.role, aal: 'aal2', sessionId: 'sess-1' };
  }),
}));

/** A PostgREST stand-in: eq/in filters, order, range, a 1,000-row cap; writes are recorded and refused. */
function fakeService() {
  const from = (table: string) => {
    const eqs: [string, unknown][] = [];
    const ins: [string, unknown[]][] = [];
    const orders: [string, boolean][] = [];
    let range: [number, number] = [0, 999];
    const q: Row = {};
    q.select = () => q;
    q.eq = (c: string, v: unknown) => { eqs.push([c, v]); return q; };
    q.in = (c: string, v: unknown[]) => { ins.push([c, v]); return q; };
    q.order = (c: string, o?: { ascending?: boolean }) => { orders.push([c, o?.ascending !== false]); return q; };
    q.range = (a: number, b: number) => { range = [a, b]; return q; };
    for (const w of ['insert', 'update', 'upsert', 'delete']) q[w] = () => { st.writes.push(`${w}:${table}`); return q; };
    q.then = (resolve: any, reject: any) => {
      st.reads.push(table);
      if (st.failTable === table) return Promise.resolve({ data: null, error: { message: 'read failed' } }).then(resolve, reject);
      let rows = (st.tables[table] ?? []).filter(r => eqs.every(([c, v]) => r[c] === v) && ins.every(([c, v]) => v.includes(r[c])));
      rows = [...rows].sort((a, b) => {
        for (const [c, asc] of orders) { if (a[c] < b[c]) return asc ? -1 : 1; if (a[c] > b[c]) return asc ? 1 : -1; }
        return 0;
      });
      const [start, end] = range;
      return Promise.resolve({ data: rows.slice(start, Math.min(end, start + 999) + 1), error: null }).then(resolve, reject);
    };
    return q;
  };
  return {
    from,
    rpc: async (name: string, args: Row) => {
      st.rpc.push(name);
      if (name !== 'svc_payout_figures') { st.writes.push(`rpc:${name}`); return { data: null, error: { message: 'not allowed' } }; }
      return { data: st.figures[`${args.p_business_id}:${args.p_currency}`] ?? { owed_now: 0, debt_view: 0 }, error: null };
    },
  };
}
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => fakeService() }));

const NOW = new Date('2026-12-03T12:00:00Z');
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString();
let feeSeq = 0;
const fee = (business_id: string, payment_id: string, created_at: string, held = true) =>
  ({ id: `fee-${String(++feeSeq).padStart(6, '0')}`, business_id, payment_id, created_at, is_direct_transfer: !held });

async function get() {
  const { GET } = await import('@/app/api/admin/payouts/quiet-debts/route');
  const res = await GET(new NextRequest('http://localhost/api/admin/payouts/quiet-debts'));
  return { status: res.status, body: await res.json() };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  feeSeq = 0;
  Object.assign(st, { role: 'admin', rpc: [], writes: [], reads: [], failTable: '', figures: {} });
  st.tables = {
    businesses: [
      { id: 'b-old', name: 'Old Debt Shop', payout_mode: 'platform_managed' },
      { id: 'b-recent', name: 'Recent Sale Shop', payout_mode: 'platform_managed' },
      { id: 'b-split', name: 'Split Shop', payout_mode: 'direct_split' },
      { id: 'b-refused', name: 'Refused Shop', payout_mode: 'platform_managed' },
      { id: 'b-owed', name: 'Owed Shop', payout_mode: 'platform_managed' },
      { id: 'b-89', name: 'Day 89 Shop', payout_mode: 'platform_managed' },
    ],
    payments: [
      { id: 'p-old', currency: 'NGN' }, { id: 'p-old-direct', currency: 'NGN' }, { id: 'p-old-usd', currency: 'USD' },
      { id: 'p-recent-1', currency: 'NGN' }, { id: 'p-recent-2', currency: 'NGN' },
      { id: 'p-split', currency: 'GBP' }, { id: 'p-refused', currency: 'NGN' }, { id: 'p-owed', currency: 'NGN' },
      { id: 'p-89', currency: 'CAD' },
    ],
    platform_fees: [
      fee('b-old', 'p-old', daysAgo(150)),
      // A recent sale paid straight to the shop is not a Waaiio-held sale.
      fee('b-old', 'p-old-direct', daysAgo(2), false),
      // A recent held sale in another currency does not count for the NGN debt.
      fee('b-old', 'p-old-usd', daysAgo(3)),
      fee('b-recent', 'p-recent-1', daysAgo(200)),
      fee('b-recent', 'p-recent-2', daysAgo(10)),
      fee('b-split', 'p-split', daysAgo(91)),
      fee('b-refused', 'p-refused', daysAgo(300)),
      fee('b-owed', 'p-owed', daysAgo(300)),
      fee('b-89', 'p-89', daysAgo(89)),
    ],
  };
  st.figures = {
    'b-old:NGN': { owed_now: -97000, debt_view: -97000 },
    'b-old:USD': { owed_now: 40, debt_view: 40 },
    'b-recent:NGN': { owed_now: -5000, debt_view: -5000 },
    'b-split:GBP': { owed_now: -12.5, debt_view: -12.5 },
    'b-refused:NGN': { refused: 'old_records' },
    'b-owed:NGN': { owed_now: 500, debt_view: 500 },
    'b-89:CAD': { owed_now: -30, debt_view: -30 },
  };
});
afterEach(() => { vi.useRealTimers(); });

describe('GET /api/admin/payouts/quiet-debts (N25)', () => {
  it('admin and finance are allowed; support and operations are refused before any read', async () => {
    for (const role of ['support', 'operations']) {
      st.role = role; st.reads = []; st.rpc = [];
      expect(await get()).toEqual({ status: 403, body: { error: 'Unauthorized' } });
      expect(st.reads).toEqual([]);
      expect(st.rpc).toEqual([]);
    }
    for (const role of ['admin', 'finance']) {
      st.role = role;
      expect((await get()).status).toBe(200);
    }
  });

  it('lists shops owing money whose last held sale in that currency is more than 90 days old; split shops included; refused figures skipped; nothing written', async () => {
    const r = await get();
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ shops: [
      { business_id: 'b-old', name: 'Old Debt Shop', payout_mode: 'platform_managed', currency: 'NGN', debt: 97000, last_sale_at: daysAgo(150) },
      { business_id: 'b-split', name: 'Split Shop', payout_mode: 'direct_split', currency: 'GBP', debt: 12.5, last_sale_at: daysAgo(91) },
    ] });
    // Not listed: a held sale 10 days ago (b-recent), 89 days ago (b-89), no debt (b-owed), refused figures (b-refused).
    const names = r.body.shops.map((s: Row) => s.name);
    for (const n of ['Recent Sale Shop', 'Day 89 Shop', 'Owed Shop', 'Refused Shop']) expect(names).not.toContain(n);
    expect(st.writes).toEqual([]);
    expect(new Set(st.rpc)).toEqual(new Set(['svc_payout_figures']));
  });

  it('the 90-day rule: exactly 90 days is not more than 90; 90 days and a minute is', async () => {
    st.tables.platform_fees = st.tables.platform_fees.filter(f => f.business_id !== 'b-89');
    st.tables.platform_fees.push(fee('b-89', 'p-89', daysAgo(90)));
    expect((await get()).body.shops.map((s: Row) => s.business_id)).not.toContain('b-89');
    vi.setSystemTime(new Date(NOW.getTime() + 60_000));
    expect((await get()).body.shops.map((s: Row) => s.business_id)).toContain('b-89');
  });

  it('the last held sale is found past the first 1,000 rows (newest first, paged)', async () => {
    // 1,200 newer held sales in USD, then the shop's only NGN held sale, 120 days ago.
    for (let i = 0; i < 1200; i += 1) {
      st.tables.payments.push({ id: `p-many-${i}`, currency: 'USD' });
      st.tables.platform_fees.push(fee('b-recent', `p-many-${i}`, daysAgo(1 + i / 10000)));
    }
    st.tables.platform_fees = st.tables.platform_fees.filter(f => f.payment_id !== 'p-recent-2');
    st.tables.platform_fees.find(f => f.payment_id === 'p-recent-1')!.created_at = daysAgo(120);
    const shops = (await get()).body.shops as Row[];
    expect(shops.find(s => s.business_id === 'b-recent')).toEqual({
      business_id: 'b-recent', name: 'Recent Sale Shop', payout_mode: 'platform_managed', currency: 'NGN', debt: 5000, last_sale_at: daysAgo(120),
    });
  });

  it('a failed read answers 500 with the approved words', async () => {
    st.failTable = 'platform_fees';
    expect(await get()).toEqual({ status: 500, body: { error: 'Shops owing money with no sales for 90 days could not be read.' } });
    st.failTable = 'businesses';
    expect(await get()).toEqual({ status: 500, body: { error: 'Shops owing money with no sales for 90 days could not be read.' } });
    expect(st.writes).toEqual([]);
  });
});
