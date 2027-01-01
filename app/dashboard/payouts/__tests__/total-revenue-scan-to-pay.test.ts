/**
 * #1760 F7 / S15 (Owner Q2 = B): the payouts page's total revenue counts a shop's Scan to Pay payments once
 * each, at the amount the customer paid; pending and failed ones never count; a refund comes off exactly once;
 * another shop's payments and entity payments (booking, order, invoice…) are never counted as Scan to Pay; a
 * failed Scan to Pay read is an error, never a lower total.
 *
 * The real balance route runs over an in-memory store that applies every filter the route sends (eq, in, is,
 * not-is-null, jsonb ->> paths, order, range), so the query shape itself is under test. The payout figures
 * (the one sum) are unchanged by this work and are stubbed. RLS for the owner's read is proven on real
 * PostgreSQL in `lib/__tests__/scan-to-pay-fee-settlement-db.test.ts`. Synthetic amounts only.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

type Row = Record<string, any>;
const s = vi.hoisted(() => ({ tables: {} as Record<string, Row[]>, failPayments: false, paymentReads: 0 }));

vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock('@/lib/countries', () => ({ loadCountries: vi.fn() }));
vi.mock('@/lib/constants', () => ({ getCurrencyCode: () => 'NGN' }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => ({}) }));
vi.mock('@/lib/payouts/accounting-hold', () => ({ getMerchantAccountingHold: async () => false }));
vi.mock('@/lib/payments/merchant-recorded-report', () => ({ readMerchantRecordedFees: async () => null }));
vi.mock('@/lib/payments/merchant-report-owner', () => ({ currentMerchantReportOwner: async () => true }));
vi.mock('@/lib/payouts/one-sum', () => ({
  heldSaleCurrencies: async () => new Map(),
  figuresRefused: () => false,
  payoutFigures: async () => ({ sales: 0, platform_fees: 0, gateway_fees: 0, owed_now: 0, debt_view: 0 }),
}));

/** The value at `col`, including PostgREST's `metadata->>key` text path. */
const read = (row: Row, col: string) => {
  const [head, key] = col.split('->>');
  if (key === undefined) return row[head.trim()];
  const v = row[head.trim()]?.[key.trim()];
  return v === undefined || v === null ? null : String(v);
};
function query(table: string) {
  const tests: Array<(r: Row) => boolean> = [];
  let head = false; let counted = false; let from = 0; let to = Infinity;
  const chain: any = {
    select: (_c?: string, o?: { count?: string; head?: boolean }) => { head = !!o?.head; counted = !!o?.count; return chain; },
    eq: (c: string, v: unknown) => { tests.push(r => read(r, c) === v); return chain; },
    in: (c: string, v: unknown[]) => { tests.push(r => v.includes(read(r, c))); return chain; },
    is: (c: string, v: null) => { if (v !== null) throw new Error('is(non-null)'); tests.push(r => read(r, c) == null); return chain; },
    not: (c: string, op: string, v: null) => {
      if (op !== 'is' || v !== null) throw new Error(`not(${op})`);
      tests.push(r => read(r, c) != null); return chain;
    },
    order: () => chain,
    range: (a: number, b: number) => { from = a; to = b; return chain; },
    single: async () => run(true), maybeSingle: async () => run(true),
    then: (a: any, b: any) => Promise.resolve(run(false)).then(a, b),
  };
  const run = (one: boolean) => {
    if (table === 'payments') {
      s.paymentReads++;
      if (s.failPayments) return { data: null, error: { message: 'read failed' } };
    }
    const rows = (s.tables[table] ?? []).filter(r => tests.every(t => t(r))).slice(from, to + 1);
    if (counted) return { data: head ? null : rows, count: rows.length, error: null };
    return { data: one ? rows[0] ?? null : rows, error: null };
  };
  return chain;
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({
  auth: { getUser: async () => ({ data: { user: { id: 'owner-a' } } }) },
  from: (table: string) => query(table),
}) }));

const A = 'shop-a', B = 'shop-b';
const scan = (business_id: string, amount: number, status: string, extra: Row = {}): Row => ({
  id: `p-${Math.random()}`, business_id, amount, status, booking_id: null, order_id: null, invoice_id: null,
  reservation_id: null, campaign_id: null, metadata: { payment_link_id: 'link-1', source: 'scan_to_pay' }, ...extra,
});

function world() {
  s.tables = {
    businesses: [{ id: A, owner_id: 'owner-a', payout_mode: 'platform_managed', country_code: 'NG' }],
    bookings: [{ id: 'bk-1', business_id: A, total_amount: 200, deposit_amount: null, deposit_status: 'paid', status: 'confirmed' }],
    orders: [{ id: 'or-1', business_id: A, total_amount: 300, status: 'confirmed' }],
    invoices: [{ id: 'in-1', business_id: A, total_amount: 400, status: 'paid' }],
    payments: [
      // Entity payments: counted through their booking / order / invoice, never as Scan to Pay.
      scan(A, 200, 'success', { booking_id: 'bk-1', metadata: {} }),
      scan(A, 300, 'success', { order_id: 'or-1', metadata: { order_id: 'or-1' } }),
      scan(A, 400, 'success', { invoice_id: 'in-1', metadata: {} }),
      // A link payment that is really an order (metadata order id) is not Scan to Pay either.
      scan(A, 999, 'success', { metadata: { payment_link_id: 'link-1', order_id: 'or-legacy' } }),
      // Scan to Pay: 1 successful, 1 pending, 1 failed, 1 fully refunded.
      scan(A, 100, 'success', { id: 'scan-ok' }),
      scan(A, 70, 'pending'),
      scan(A, 60, 'failed'),
      scan(A, 50, 'refunded', { id: 'scan-refunded' }),
      // Another shop's Scan to Pay payment.
      scan(B, 5000, 'success'),
    ],
    refunds: [{ business_id: A, amount: 50, status: 'success', payment_id: 'scan-refunded',
      payments: { booking_id: null, order_id: null, orders: null } }],
    business_payouts: [], payout_adjustments: [],
  };
}
async function totalRevenue() {
  const { GET } = await import('@/app/api/payouts/balance/route');
  const res = await GET(new NextRequest(`https://example.invalid/api/payouts/balance?business_id=${A}`));
  return { status: res.status, body: await res.json() };
}

beforeEach(() => { s.failPayments = false; s.paymentReads = 0; world(); });

describe('F7 / S15: Scan to Pay in total revenue', () => {
  it('adds exactly the successful payment; pending and failed never count; a full refund nets to 0', async () => {
    // Bookings 200 + orders 300 + invoices 400 = 900; Scan to Pay success 100 + refunded 50 − its refund 50.
    const { status, body } = await totalRevenue();
    expect(status).toBe(200);
    expect(body.total_revenue).toBe(1000);
  });

  it('without the Scan to Pay rows the figure is the entity revenue alone, so the rise is exactly 100', async () => {
    s.tables.payments = s.tables.payments.filter(p => !p.metadata?.payment_link_id || p.metadata.order_id);
    s.tables.refunds = [];
    expect((await totalRevenue()).body.total_revenue).toBe(900);
  });

  it('a partial refund of 20 on the successful payment leaves 80 of it', async () => {
    s.tables.refunds.push({ business_id: A, amount: 20, status: 'success', payment_id: 'scan-ok',
      payments: { booking_id: null, order_id: null, orders: null } });
    expect((await totalRevenue()).body.total_revenue).toBe(980);
  });

  it('computing again (a replayed provider notice changes no row) gives the same figure', async () => {
    const first = (await totalRevenue()).body.total_revenue;
    expect((await totalRevenue()).body.total_revenue).toBe(first);
  });

  it('pages through more than one page of Scan to Pay payments, counting each once', async () => {
    for (let i = 0; i < 1500; i++) s.tables.payments.push(scan(A, 1, 'success', { id: `bulk-${i}` }));
    expect((await totalRevenue()).body.total_revenue).toBe(2500);
  });

  it('a failed Scan to Pay read is an error response, never a lower total', async () => {
    s.failPayments = true;
    const { status, body } = await totalRevenue();
    expect(status).toBe(500);
    expect(body.total_revenue).toBeUndefined();
    expect(s.paymentReads).toBeGreaterThan(0);
  });
});
