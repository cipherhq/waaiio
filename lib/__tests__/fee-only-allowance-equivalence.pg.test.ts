/**
 * M580 restates private.fee_only_allowance (M573) as the sum of the new
 * private.fee_only_sales, so the refund gate and the switch-on email read one
 * selection (F20). This file proves the restatement changes no result: M573's
 * own body, taken from its migration file, is installed as a pg_temp function
 * and compared with the restated one for every shop, currency and refund (and
 * no refund) across worlds that cover:
 *   - in-flight refunds: provider pending, outcome unknown, confirmed not
 *     finished, waiting for approval, sent and pending, approved and unsent;
 *     a part refund in flight (does not complete its sale); a failed refund
 *   - refunds before and after each boundary: a paid payout, a withheld
 *     payout, a write-off line, a standing held sale
 *   - a paid-out sale (never counted), a finished refund through the real
 *     route, and a USD shop
 * Rows are written as the database owner (triggers off for the session) so
 * their times can be placed exactly; the functions only read them.
 *
 * Fails, never skips, without a disposable local database.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

vi.hoisted(() => {
  const placeholder = ['not', 'a', 'real', 'key'].join('-'); // synthetic providers only
  process.env.PAYSTACK_SECRET_KEY = placeholder; process.env.STRIPE_SECRET_KEY = placeholder;
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://localhost:1'; process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'x';
  process.env.ENABLE_PAYOUTS = 'false';
});
vi.mock('@/lib/supabase/service', async () => { const { h } = await import('./fixtures/refund-fix-world'); return { createServiceClient: () => h.service }; });
vi.mock('@/lib/supabase/client', async () => { const { h } = await import('./fixtures/refund-fix-world'); return { createClient: () => h.service }; });
vi.mock('@/lib/supabase/server', async () => { const { h } = await import('./fixtures/refund-fix-world'); return { createClient: async () => h.auth }; });
vi.mock('@supabase/supabase-js', async (orig) => { const { h } = await import('./fixtures/refund-fix-world'); return { ...(await orig() as object), createClient: () => h.service }; });
vi.mock('@/lib/capabilities/api-guard', () => ({ requireCapability: async () => ({ allowed: true }) }));
vi.mock('@/lib/email/client', () => ({ sendEmail: async () => ({ success: true }) }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));

import { World, fetchStub, hostedGrants, type Sale } from './fixtures/refund-fix-world';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the fee-only allowance equivalence test');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

/** M573's own definition of the allowance, renamed into pg_temp. */
const OLD_BODY = (() => {
  const m573 = readFileSync('supabase/migrations/573_refund_approval_withheld_write_offs.sql', 'utf8');
  const start = m573.indexOf('CREATE OR REPLACE FUNCTION private.fee_only_allowance(');
  const end = m573.indexOf('\n$function$;', start);
  if (start < 0 || end < 0) throw new Error('M573 fee_only_allowance definition not found');
  return m573.slice(start, end + '\n$function$;'.length)
    .replace('CREATE OR REPLACE FUNCTION private.fee_only_allowance(', 'CREATE OR REPLACE FUNCTION pg_temp.fee_only_allowance_573(');
})();

pg.types.setTypeParser(1700, Number);
let pool: pg.Pool;
let db: pg.Client; // one session: the pg_temp function lives here
const raw = async (text: string, values: unknown[] = []) => (await db.query(text, values)).rows;
const ADMIN = '00000000-0000-0000-0000-0000000005e0';
const shops: World[] = [];

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: url, max: 4 }); await hostedGrants(pool); vi.stubGlobal('fetch', fetchStub());
  db = new pg.Client({ connectionString: url }); await db.connect();
  await raw(OLD_BODY);
});
afterAll(async () => { vi.unstubAllGlobals(); await db.end(); await pool.end(); });

async function world(name: string, country = 'NG') {
  const w = new World(pool, { country }); await w.init(name); shops.push(w); return w;
}
/** A refund row as the database owner: status, time and (for approved) the approval columns. */
async function refund(w: World, sale: Sale, o: { amount?: number; status: string; at: string; dispatched?: boolean; approved?: boolean }) {
  const amount = o.amount ?? sale.amount;
  await raw(`SET session_replication_role = replica`);
  try {
    await raw(`INSERT INTO public.refunds (id, payment_id, business_id, amount, reason, status, initiated_by_role, refund_type, created_at,
        dispatched_at, approved_at, approved_by, decision_step_up_id)
      VALUES ($1, $2, $3, $4, 'eq', $5, 'business', $6, $7, $8, $9, $10, $11)`,
      [randomUUID(), sale.id, w.biz, amount, o.status, amount >= sale.amount ? 'full' : 'partial', o.at,
        o.dispatched ? o.at : null, o.approved ? o.at : null, o.approved ? ADMIN : null, o.approved ? randomUUID() : null]);
    if (o.status === 'success') await raw(`UPDATE public.payments SET refund_amount = COALESCE(refund_amount, 0) + $2 WHERE id = $1`, [sale.id, amount]);
  } finally { await raw(`SET session_replication_role = origin`); }
}
async function payout(w: World, o: { status: string; at: string; withheld?: boolean; currency?: string }) {
  await raw(`SET session_replication_role = replica`);
  try {
    await raw(`INSERT INTO public.business_payouts (business_id, period_start, period_end, covered_from, covered_to, gross_amount, platform_fee, net_amount,
        status, currency, created_at, withheld_at, withheld_by)
      VALUES ($1, '2026-10-19', '2026-10-25', '2026-10-19T00:00:00Z', '2026-10-26T00:00:00Z', 0, 0, 0, $2, $3, $4, $5, $6)`,
      [w.biz, o.status, o.currency ?? 'NGN', o.at, o.withheld ? o.at : null, o.withheld ? ADMIN : null]);
  } finally { await raw(`SET session_replication_role = origin`); }
}
async function writeOff(w: World, at: string) {
  const id = randomUUID();
  await raw(`SET session_replication_role = replica`);
  try {
    await raw(`INSERT INTO public.debt_write_offs (id, business_id, currency, amount, reason, state, prepared_by, prepared_at, prepare_step_up_id,
        decided_by, decided_at, decision_step_up_id, created_at)
      VALUES ($1, $2, 'NGN', 100, 'eq', 'approved', $3, $4, $5, $3, $4, $6, $4)`, [id, w.biz, ADMIN, at, randomUUID(), randomUUID()]);
    await raw(`INSERT INTO public.payout_adjustments (business_id, currency, amount, reason, write_off_id, created_at) VALUES ($1, 'NGN', 100, 'eq', $2, $3)`, [w.biz, id, at]);
  } finally { await raw(`SET session_replication_role = origin`); }
}
const allowance = async (fn: string, biz: string, currency: string, refundId: string | null) =>
  Number((await raw(`SELECT ${fn}($1, $2, $3) AS v`, [biz, currency, refundId]))[0].v);

describe('M580: the restated fee-only allowance equals M573\'s for every shop, currency and refund', () => {
  it('old = new everywhere, and the worlds really exercise it', async () => {
    // In-flight refunds of every kind (the boundary, a sale left standing by a failed refund, comes first).
    const a = await world('eq-in-flight');
    const standing = await a.pay({ at: '2026-11-01T10:00:00Z', label: 'standing' });
    const sales: Sale[] = [];
    for (let i = 0; i < 8; i++) sales.push(await a.pay({ at: `2026-11-0${2 + (i % 5)}T1${i}:00:00Z`, label: `S${i}` }));
    expect(await a.refund(sales[0], 100000)).toMatchObject({ state: 'success' }); // the real route, now (after the boundary)
    await refund(a, standing, { status: 'failed', at: '2026-11-07T09:00:00Z' });
    await refund(a, sales[1], { status: 'provider_pending', at: '2026-11-07T10:00:00Z', dispatched: true });
    await refund(a, sales[2], { status: 'provider_ambiguous', at: '2026-11-07T10:05:00Z', dispatched: true });
    await refund(a, sales[3], { status: 'provider_success_unfinalized', at: '2026-11-07T10:10:00Z', dispatched: true });
    await refund(a, sales[4], { status: 'awaiting_approval', at: '2026-11-07T10:15:00Z' });
    await refund(a, sales[5], { status: 'pending', at: '2026-11-07T10:20:00Z', dispatched: true });
    await refund(a, sales[6], { status: 'pending', at: '2026-11-07T10:25:00Z', approved: true });
    await refund(a, sales[7], { status: 'provider_pending', amount: 40000, at: '2026-11-07T10:30:00Z', dispatched: true }); // part: does not complete

    // Boundaries: a paid payout, a withheld payout, a write-off line, a standing held sale; refunds before and after each.
    const boundaries: [string, (w: World) => Promise<void>][] = [
      ['eq-paid', w => payout(w, { status: 'paid', at: '2026-11-05T12:00:00Z' })],
      ['eq-withheld', w => payout(w, { status: 'rejected', withheld: true, at: '2026-11-05T12:00:00Z' })],
      ['eq-write-off', w => writeOff(w, '2026-11-05T12:00:00Z')],
      ['eq-standing', async w => { await w.pay({ at: '2026-11-05T12:00:00Z', label: 'standing' }); }],
    ];
    for (const [name, boundary] of boundaries) {
      const w = await world(name);
      const before = await w.pay({ at: '2026-11-02T10:00:00Z', label: 'before' });
      const after = await w.pay({ at: '2026-11-03T10:00:00Z', label: 'after' });
      const afterInFlight = await w.pay({ at: '2026-11-03T11:00:00Z', label: 'after-in-flight' });
      await boundary(w);
      await refund(w, before, { status: 'success', at: '2026-11-04T10:00:00Z' });
      await refund(w, after, { status: 'success', at: '2026-11-06T10:00:00Z' });
      await refund(w, afterInFlight, { status: 'provider_pending', at: '2026-11-06T11:00:00Z', dispatched: true });
    }

    // A paid-out sale (never counted) beside an unpaid one, and a USD shop.
    const p = await world('eq-paid-out');
    const paidOut = await p.pay({ at: '2026-11-03T10:00:00Z', label: 'paid' });
    await p.paidPayout('2026-11-02', '2026-11-08', 95400);
    await raw(`UPDATE public.business_payouts SET created_at = '2026-11-09T09:00:00Z' WHERE business_id = $1`, [p.biz]); // paid on 9 Nov (the boundary)
    const unpaid = await p.pay({ at: '2026-11-10T10:00:00Z', label: 'unpaid' });
    await refund(p, paidOut, { status: 'success', at: '2026-11-11T10:00:00Z' });
    await refund(p, unpaid, { status: 'provider_pending', at: '2026-11-11T11:00:00Z', dispatched: true });
    const us = await world('eq-usd', 'US');
    const usSale = await us.pay({ amount: 10000, gw: 290.3, at: '2026-11-03T10:00:00Z' });
    await refund(us, usSale, { status: 'provider_pending', at: '2026-11-04T10:00:00Z', dispatched: true });

    let compared = 0, nonZero = 0;
    for (const w of shops) {
      const refunds = (await raw(`SELECT id FROM public.refunds WHERE business_id = $1`, [w.biz])).map(r => r.id as string);
      for (const currency of ['NGN', 'USD']) for (const refundId of [null, ...refunds]) {
        const before = await allowance('pg_temp.fee_only_allowance_573', w.biz, currency, refundId);
        const after = await allowance('private.fee_only_allowance', w.biz, currency, refundId);
        expect({ shop: w.biz, currency, refundId, value: after }).toEqual({ shop: w.biz, currency, refundId, value: before });
        compared += 1; if (after > 0) nonZero += 1;
      }
    }
    // Not a vacuous comparison: many pairs, many with an allowance.
    expect(compared).toBeGreaterThanOrEqual(60);
    expect(nonZero).toBeGreaterThanOrEqual(20);
    // In flight: sales 0 (finished), 1, 2, 3, 4, 5, 6 complete their sales after the boundary (1,600 each);
    // 7 is a part refund and the failed refund leaves its sale standing (the boundary).
    expect(await allowance('private.fee_only_allowance', a.biz, 'NGN', null)).toBe(7 * 1600);
    // Each boundary: only the refunds made after it count (the finished one and the one in flight).
    for (const w of shops.filter(s => s !== a && s !== p && s !== us)) expect(await allowance('private.fee_only_allowance', w.biz, 'NGN', null)).toBe(2 * 1600);
    // The paid-out sale is never counted; the unpaid one in flight is.
    expect(await allowance('private.fee_only_allowance', p.biz, 'NGN', null)).toBe(1600);
    expect(await allowance('private.fee_only_allowance', us.biz, 'USD', null)).toBe(290.3);
  });

  it('the rows behind the allowance: one per sale with its completing refund, and their fees add up to it', async () => {
    for (const w of shops) for (const currency of ['NGN', 'USD']) {
      const rows = await raw(`SELECT payment_id, refund_id, gateway_fee FROM private.fee_only_sales($1, $2, NULL)`, [w.biz, currency]);
      expect(new Set(rows.map(r => r.payment_id)).size).toBe(rows.length);
      for (const r of rows) expect(r.refund_id).toBeTruthy();
      const sum = Math.round(rows.reduce((t, r) => t + Number(r.gateway_fee), 0) * 100) / 100;
      expect(sum).toBe(await allowance('private.fee_only_allowance', w.biz, currency, null));
    }
  });
});
