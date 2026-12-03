/**
 * Refund fix harness (AT-30a): settlement lines for cases 1 to 13 (untaxed and
 * taxed) and 40 to 45 (Stripe, Waaiio-held, US), through the app's real refund
 * route on a disposable replayed database (a clone of the catalog oracle's).
 * Synthetic providers; no network.
 *
 * Each case checks the refunded sale's settlement against the Owner's rule
 * (2026-12-01): the merchant loses what was refunded, Waaiio's fee drops in
 * proportion (all of it on a full refund), and the recorded provider fee stays
 * with the merchant. Taxed cases settle exactly as before M570 (unchanged).
 * AT-30b (refund fix PR 4): payout outcomes. Each case runs for several weeks
 * through the real routes (Generate, or the weekly job; approve and confirm,
 * or a Paystack transfer approved and its signed webhook), one sale a week,
 * every week settled, held payouts approved by an admin. At the end nothing is
 * left open or stuck, and what was paid plus what is still owed (a debt is
 * negative) equals what the merchant should get under the Owner's rule.
 *
 * Fails, never skips, without a database.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

vi.hoisted(() => {
  const placeholder = ['not', 'a', 'real', 'key'].join('-'); // synthetic providers only
  process.env.PAYSTACK_SECRET_KEY = placeholder; process.env.STRIPE_SECRET_KEY = placeholder;
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://localhost:1'; process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'x';
  process.env.ENABLE_PAYOUTS = 'true';
});
vi.mock('@/lib/supabase/service', async () => { const { h } = await import('./fixtures/refund-fix-world'); return { createServiceClient: () => h.service }; });
vi.mock('@/lib/supabase/client', async () => { const { h } = await import('./fixtures/refund-fix-world'); return { createClient: () => h.service }; });
vi.mock('@/lib/supabase/server', async () => { const { h } = await import('./fixtures/refund-fix-world'); return { createClient: async () => h.auth }; });
vi.mock('@supabase/supabase-js', async (orig) => { const { h } = await import('./fixtures/refund-fix-world'); return { ...(await orig() as object), createClient: () => h.service }; });
vi.mock('@/lib/capabilities/api-guard', () => ({ requireCapability: async () => ({ allowed: true }) }));
vi.mock('@/lib/admin-auth', () => ({ requirePlatformAdmin: async () => ({ id: '00000000-0000-0000-0000-000000000001', userId: 'x', role: 'admin', aal: 'aal2' }) }));
vi.mock('@/lib/admin-step-up', () => ({ consumeStepUp: async () => true, consumeStepUpOrPasskeyWaiver: async () => true, StepUpError: class extends Error {} }));
vi.mock('@/lib/admin-audit', () => ({ logAdminAudit: async () => undefined }));
vi.mock('@/lib/email/client', () => ({ sendEmail: async (m: Record<string, unknown>) => { ((globalThis as Record<string, unknown>).__mails as unknown[] ?? ((globalThis as Record<string, unknown>).__mails = [])).push(m); return { success: true }; } }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('@/lib/cron-auth', () => ({ verifyCronAuth: () => null }));

import { World, fetchStub, hostedGrants, day, WEEK, h, round, type Sale } from './fixtures/refund-fix-world';
import { NextRequest } from 'next/server';
import { createHmac, randomUUID } from 'node:crypto';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the refund fix cases');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

let pool: pg.Pool;
const ADMIN = '00000000-0000-0000-0000-000000000001';
beforeAll(async () => {
  pool = new pg.Pool({ connectionString: url, max: 8 }); await hostedGrants(pool);
  // Synthetic Paystack transfers for payouts, on top of the refund stub.
  const refunds = fetchStub();
  vi.stubGlobal('fetch', vi.fn(async (input: unknown, init: Record<string, unknown> = {}) => {
    const u = new URL(String(input));
    const ok = (b: unknown) => ({ ok: true, status: 200, json: async () => b, text: async () => JSON.stringify(b), headers: new Headers() });
    if (u.host === 'api.paystack.co' && u.pathname === '/transferrecipient') return ok({ status: true, data: { recipient_code: 'RCP_test' } });
    if (u.host === 'api.paystack.co' && u.pathname === '/transfer') return ok({ status: true, data: { transfer_code: 'TRF_' + randomUUID().slice(0, 12), status: 'pending' } });
    return refunds(input, init);
  }));
  await pool.query(`ALTER TABLE auth.users DISABLE TRIGGER ALL; INSERT INTO auth.users (id) VALUES ('${ADMIN}') ON CONFLICT DO NOTHING;
    ALTER TABLE auth.users ENABLE TRIGGER ALL; INSERT INTO public.profiles (id, email) VALUES ('${ADMIN}', 'admin-cases@test.local') ON CONFLICT DO NOTHING;`);
});
afterAll(async () => { vi.unstubAllGlobals(); await pool.end(); });

type Step = { refund: number } | { paid: true };
/**
 * One case: a sale A (and, for some, a sale B), then refunds and payouts in
 * order. Checks every refund succeeded, A's settlement equals the rule, B is
 * untouched, and each refund of a Waaiio-held untaxed sale wrote one line.
 */
async function runCase(name: string, o: { taxed?: boolean; amount?: number; two?: boolean; steps: Step[]; expect?: number; us?: boolean; gw?: number; waits?: number }) {
  const w = new World(pool, { approveWaiting: true, ...(o.us ? { country: 'US' } : {}) });
  await w.init(name);
  const a = await w.pay({ label: 'A', at: o.us ? day(1, 2, '15:00:00') : day(1, 2), taxed: o.taxed, amount: o.amount, gw: o.gw });
  const b: Sale | null = o.two ? await w.pay({ label: 'B', at: day(1, 3), amount: o.us ? 10000 : undefined, gw: o.gw }) : null;
  let refunded = 0, refunds = 0;
  for (const step of o.steps) {
    if ('paid' in step) { await w.paidPayout(WEEK[1], day(1, 6).slice(0, 10)); continue; }
    const r = await w.refund(a, step.refund);
    expect(r.status, w.log.join('\n')).toBe(200);
    expect(r.state ?? 'succeeded').not.toMatch(/fail|pending|ambiguous/);
    refunded += step.refund; refunds++;
  }
  expectApprovals(w, o.waits ?? 0);
  const owed = await w.owed(a);
  expect(owed).toBe(w.rule(a, refunded));
  if (o.expect !== undefined) expect(owed).toBe(o.expect);
  const lines = await w.lines(a);
  if (o.taxed) {
    expect(lines.every(l => l.tax_refund_id && !l.refund_id && !l.payout_id)).toBe(true);
  } else {
    expect(lines).toHaveLength(refunds);
    expect(lines.every(l => l.refund_id && !l.payout_id && !l.tax_refund_id)).toBe(true);
  }
  if (b) { expect(await w.lines(b)).toEqual([]); expect(await w.owed(b)).toBe(w.rule(b, 0)); }
}

/**
 * Refund fix PR 5: shop refunds that waited for approval and were approved by the
 * harness. Exactly the expected number (B34: only a refund leaving refund money
 * owed waits), and only refunds of a sale that had been paid out. A fee-only,
 * admin or before-payout refund that waited fails here.
 */
function expectApprovals(w: World, expected: number) {
  expect(w.approvals.filter(a => !a.paidOut), w.log.join('\n')).toEqual([]);
  expect(w.approvals.length, w.log.join('\n')).toBe(expected);
}

const R = (refund: number): Step => ({ refund });
const PAID: Step = { paid: true };
// Cases 1 to 13 of the refund check. NG sale 100,000: Waaiio 3% = 3,000, Paystack 1,600.
// 12 and 13: a 5,000 sale (Waaiio 150, Paystack 175).
// waits: AT-30a's "paid" payout has a net of 0, so only a refund that completes a full refund leaves a debt and waits.
const NG_CASES: [string, { amount?: number; two?: boolean; steps: Step[]; untaxed: number; waits?: number }][] = [
  ['1 partial 40k before payout', { steps: [R(40000)], untaxed: 56600 }],
  ['2 two partials 30k+30k before payout', { steps: [R(30000), R(30000)], untaxed: 37200 }],
  ['3 partial 40k then rest before payout', { steps: [R(40000), R(60000)], untaxed: -1600 }],
  ['4 full before payout', { steps: [R(100000)], untaxed: -1600 }],
  ['5 partial 40k after paid', { steps: [PAID, R(40000)], untaxed: 56600 }],
  ['6 two partials after paid', { steps: [PAID, R(30000), R(30000)], untaxed: 37200 }],
  ['7 partial then rest after paid', { steps: [PAID, R(40000), R(60000)], untaxed: -1600, waits: 1 }],
  ['8 full after paid', { steps: [PAID, R(100000)], untaxed: -1600, waits: 1 }],
  ['9 partial before payout, rest after paid', { steps: [R(40000), PAID, R(60000)], untaxed: -1600, waits: 1 }],
  ['10 full after paid, two sales in the payout', { two: true, steps: [PAID, R(100000)], untaxed: -1600 }],
  ['11 partial before payout, two sales in the payout', { two: true, steps: [R(40000), PAID], untaxed: 56600 }],
  ['12 full after paid, small sale', { amount: 5000, steps: [PAID, R(5000)], untaxed: -175, waits: 1 }],
  ['13 partial after paid, small sale', { amount: 5000, steps: [PAID, R(2000)], untaxed: 2735 }],
];

describe('AT-30a cases 1 to 13, NG, untaxed: one refund line each, merchant pays the provider fee', () => {
  for (const [name, c] of NG_CASES) it(name, () => runCase(name + ' | untaxed', { ...c, expect: c.untaxed }), 60_000);
});

describe('AT-30a (=) cases 1 to 13, NG, taxed: settled as before (tax lines only)', () => {
  for (const [name, c] of NG_CASES) it(name, () => runCase(name + ' | taxed', { ...c, taxed: true }), 60_000);
});

// Cases 40 to 45: US sale $10,000 (Waaiio $300), Stripe fee recorded 0 or $290.30.
describe('Case 85 (refund fix PR 7a, F54): the last refund of a part-refunded sale sends its exact amount', () => {
  for (const [name, steps] of [
    ['85 partial 40k then the exact rest', [40000, 60000]],
    ['85b thirds with cents: 33,333.33, 33,333.33, then 33,333.34', [33333.33, 33333.33, 33333.34]],
  ] as [string, number[]][]) {
    it(name, async () => {
      h.sentAmounts = [];
      await runCase(name, { steps: steps.map(R), expect: -1600 });
      // Each refund, the last one included, asked the provider for exactly its own amount (never "the rest").
      expect(h.sentAmounts).toEqual(steps.map((a) => Math.round(a * 100)));
    }, 60_000);
  }
});

describe('AT-30a cases 40 to 45, US, Waaiio-held Stripe', () => {
  for (const gw of [0, 290.3]) {
    const G = `fee recorded ${gw}`;
    const base = { us: true, amount: 10000, gw };
    it(`40 partial 4,000 before payout | ${G}`, () => runCase('40', { ...base, steps: [R(4000)], expect: gw ? 5529.7 : 5820 }), 60_000);
    it(`41 full before payout | ${G}`, () => runCase('41', { ...base, steps: [R(10000)], expect: gw ? -gw : 0 }), 60_000);
    it(`42 full after paid | ${G}`, () => runCase('42', { ...base, steps: [PAID, R(10000)], expect: gw ? -gw : 0, waits: gw ? 1 : 0 }), 60_000);
    it(`43 partial after paid | ${G}`, () => runCase('43', { ...base, steps: [PAID, R(4000)], expect: gw ? 5529.7 : 5820 }), 60_000);
    it(`44 taxed full after paid | ${G}`, () => runCase('44', { ...base, taxed: true, steps: [PAID, R(10000)], expect: gw ? -gw : 0, waits: gw ? 1 : 0 }), 60_000);
    it(`45 small $1,000 sale, full refund after paid | ${G}`, () => runCase('45', { us: true, amount: 1000, gw: gw ? 29.3 : 0, steps: [PAID, R(1000)], expect: gw ? -29.3 : 0, waits: gw ? 1 : 0 }), 60_000);
  }
});

// ── AT-30b: payout outcomes over several weeks (refund fix PR 4) ──
type Mode = 'manual' | 'auto';
const BASE = Date.parse('2026-10-05T00:00:00Z'); // a Monday; eight weeks end before the database's own today
const wk = (k: number, dow = 1, time = '10:00:00') => new Date(BASE + ((k - 1) * 7 + dow) * 86400000).toISOString().slice(0, 10) + 'T' + time + 'Z';
const runAt = (k: number) => new Date(BASE + k * 7 * 86400000 + 12 * 3600000).toISOString(); // the Monday after week k, 12:00 UTC
const reqJson = (u: string, body: unknown, headers: Record<string, string> = {}) => new NextRequest(u, { method: 'POST', body: JSON.stringify(body), headers });

class PayoutWorld extends World {
  async setup(name: string) {
    await this.init(name);
    await this.q(`INSERT INTO public.payout_accounts (business_id, gateway, is_active, verified_at, bank_code, account_number, account_name)
      VALUES ($1, 'paystack', true, now(), '058', '0000000000', 'Test')`, [this.biz]);
    return this;
  }
  async open() { return this.q(`SELECT id, status, gateway_transfer_code FROM public.business_payouts WHERE business_id = $1 AND status IN ('pending', 'held', 'approved', 'processing') ORDER BY created_at, id`, [this.biz]); }
  async run(k: number, mode: Mode) {
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(runAt(k)));
    try {
      if (mode === 'auto') { const { GET } = await import('@/app/api/cron/auto-payout/route'); await GET(new NextRequest('http://localhost/api/cron/auto-payout')); }
      else { const { POST } = await import('@/app/api/admin/payouts/generate/route'); await POST(reqJson('http://localhost/api/admin/payouts/generate', { stepUpId: 'su' })); }
    } finally { vi.useRealTimers(); }
  }
  async approve(id: string, method: string) {
    const { POST } = await import('@/app/api/admin/payouts/[id]/approve/route');
    const res = await POST(reqJson(`http://localhost/api/admin/payouts/${id}/approve`, { transfer_method: method, stepUpId: 'su' }), { params: Promise.resolve({ id }) });
    return res.status;
  }
  async confirm(id: string) {
    const { POST } = await import('@/app/api/admin/payouts/[id]/confirm-settlement/route');
    return (await POST(reqJson(`http://localhost/api/admin/payouts/${id}/confirm-settlement`, { transfer_reference: 'BANK-' + id.slice(0, 8), attestation: true, stepUpId: 'su' }), { params: Promise.resolve({ id }) })).status;
  }
  async reject(id: string) {
    const { POST } = await import('@/app/api/admin/payouts/[id]/reject/route');
    return (await POST(reqJson(`http://localhost/api/admin/payouts/${id}/reject`, { reason: 'Wrong account', stepUpId: 'su' }), { params: Promise.resolve({ id }) })).status;
  }
  async transfer(id: string, event: 'transfer.success' | 'transfer.failed' | 'transfer.reversed') {
    const [p] = await this.q('SELECT gateway_transfer_code FROM public.business_payouts WHERE id = $1', [id]);
    const raw = JSON.stringify({ event, data: { transfer_code: p.gateway_transfer_code, reason: 'test' } });
    const sig = createHmac('sha512', process.env.PAYSTACK_SECRET_KEY!).update(raw).digest('hex');
    const { POST } = await import('@/app/api/webhooks/paystack-transfer/route');
    return (await POST(new NextRequest('http://localhost/api/webhooks/paystack-transfer', { method: 'POST', body: raw, headers: { 'x-paystack-signature': sig } }))).status;
  }
  /** Pay out one open payout: by bank (approve, confirm) or by Paystack transfer (approve, signed success webhook). */
  async settle(id: string, mode: Mode) {
    const [p] = await this.q('SELECT status FROM public.business_payouts WHERE id = $1', [id]);
    if (mode === 'manual') {
      if (['pending', 'held'].includes(p.status) && await this.approve(id, 'manual_bank') !== 200) return;
      await this.confirm(id);
    } else {
      if (['pending', 'held'].includes(p.status) && await this.approve(id, 'paystack_transfer') !== 200) return;
      const [q2] = await this.q('SELECT status FROM public.business_payouts WHERE id = $1', [id]);
      if (q2.status === 'processing') await this.transfer(id, 'transfer.success');
    }
  }
  /** The week's run, then every open payout settled (held ones approved by an admin). */
  async week(k: number, mode: Mode) { await this.run(k, mode); for (const p of await this.open()) await this.settle(p.id, mode); }
  async carryOn(mode: Mode, to = 4, from = 2, amount = 100000) {
    for (let k = from; k <= to; k++) { await this.pay({ label: 'S' + k, at: wk(k), amount }); await this.week(k, mode); }
  }
  /** Paid + still open + owed now must equal what the merchant should get; nothing left open. */
  async outcome() {
    const pays = await this.q(`SELECT p.id, p.refund_amount, COALESCE(bool_or(f.waived), false) AS waived FROM public.payments p
      LEFT JOIN public.platform_fees f ON f.payment_id = p.id WHERE p.business_id = $1 GROUP BY p.id, p.refund_amount`, [this.biz]);
    let should = 0;
    for (const p of this.payments) {
      const row = pays.find(x => x.id === p.id);
      const refunded = Number(row?.refund_amount || 0);
      // A waived Waaiio fee is neither charged nor given back (F9).
      should += row?.waived ? round(p.amount - refunded - p.gw) : this.rule(p, refunded);
    }
    const [r] = await this.q(`SELECT COALESCE(sum(net_amount) FILTER (WHERE status = 'paid'), 0) AS paid,
      count(*) FILTER (WHERE status IN ('pending', 'held', 'approved', 'processing', 'review_required')) AS open FROM public.business_payouts WHERE business_id = $1`, [this.biz]);
    const currency = this.opt.country === 'US' ? 'USD' : 'NGN';
    const [f] = await this.q('SELECT public.svc_payout_figures($1, $2) AS f', [this.biz, currency]);
    return { should: round(should), paid: Number(r.paid), open: Number(r.open), owed: Number(f.f.owed_now) };
  }
}

/**
 * Shop refunds that wait for approval in the AT-30b cases, by case number (refund
 * fix PR 5): every shop refund after a payout whose money left or is leaving (a
 * debt of refund money, B34); none before a payout, none while only an unsent
 * payout is open (20, 21: it is stopped and rebuilt), none by an admin (70 to 80).
 */
const PAYOUT_CASE_WAITS: Record<string, number> = {
  '5': 1, '6': 2, '7': 2, '8': 1, '9': 1, '10': 1, '12': 1, '13': 1,
  '22': 1, '23': 1, '24': 1, '25': 1,
  '42': 1, '43': 1, '44': 1, '45': 1,
  '50': 1,
};

async function payoutCase(name: string, fn: (w: PayoutWorld) => Promise<void>, o: { country?: string; owedAtEnd?: 'zero' | 'debt' } = {}) {
  const w = await new PayoutWorld(pool, { approveWaiting: true, ...(o.country ? { country: o.country } : {}) }).setup(name);
  await fn(w);
  expectApprovals(w, PAYOUT_CASE_WAITS[name.split(' ')[0]] ?? 0);
  const r = await w.outcome();
  expect({ open: r.open, balance: round(r.paid + r.owed) }, w.log.join('\n')).toEqual({ open: 0, balance: r.should });
  // Everything owed is paid out; only a debt (refund money after payout) or money under the minimum may remain.
  if (o.owedAtEnd === 'debt') expect(r.owed).toBeLessThan(0); else expect(r.owed).toBeLessThanOrEqual(0);
  return r;
}

describe('AT-30b cases 1 to 13, NG, four weeks, manual and auto, untaxed and taxed', () => {
  for (const mode of ['manual', 'auto'] as Mode[]) for (const taxed of [false, true]) {
    const T = taxed ? 'taxed' : 'untaxed';
    const A = (w: PayoutWorld, amount?: number) => w.pay({ label: 'A', at: wk(1, 2), taxed, amount });
    const c = (n: string, fn: (w: PayoutWorld) => Promise<void>) => it(`${n} | ${mode} | ${T}`, () => payoutCase(`${n} ${mode} ${T}`, fn), 120_000);
    c('1 partial 40k before payout', async w => { const p = await A(w); await w.refund(p, 40000); await w.week(1, mode); await w.carryOn(mode); });
    c('2 two partials 30k+30k before payout', async w => { const p = await A(w); await w.refund(p, 30000); await w.refund(p, 30000); await w.week(1, mode); await w.carryOn(mode); });
    c('3 partial 40k then rest before payout', async w => { const p = await A(w); await w.refund(p, 40000); await w.refund(p, 60000); await w.week(1, mode); await w.carryOn(mode); });
    c('4 full before payout', async w => { const p = await A(w); await w.refund(p, 100000); await w.week(1, mode); await w.carryOn(mode); });
    c('5 partial 40k after paid', async w => { const p = await A(w); await w.week(1, mode); await w.refund(p, 40000); await w.carryOn(mode); });
    c('6 two partials after paid', async w => { const p = await A(w); await w.week(1, mode); await w.refund(p, 30000); await w.refund(p, 30000); await w.carryOn(mode); });
    c('7 partial then rest after paid', async w => { const p = await A(w); await w.week(1, mode); await w.refund(p, 40000); await w.refund(p, 60000); await w.carryOn(mode); });
    c('8 full after paid, then a 300,000 sale', async w => { const p = await A(w); await w.week(1, mode); await w.refund(p, 100000); await w.pay({ label: 'S2', at: wk(2, 2), amount: 300000 }); await w.week(2, mode); await w.carryOn(mode, 4, 3); });
    c('9 partial before payout, rest after paid', async w => { const p = await A(w); await w.refund(p, 40000); await w.week(1, mode); await w.refund(p, 60000); await w.carryOn(mode); });
    c('10 full after paid, two sales in the payout', async w => { const p = await A(w); await w.pay({ label: 'B', at: wk(1, 3) }); await w.week(1, mode); await w.refund(p, 100000); await w.carryOn(mode); });
    c('11 partial before payout, two sales in the payout', async w => { const p = await A(w); await w.pay({ label: 'B', at: wk(1, 3) }); await w.refund(p, 40000); await w.week(1, mode); await w.carryOn(mode); });
    c('12 full after paid, rolled-forward week', async w => { const p = await A(w, 5000); await w.week(1, mode); await w.pay({ label: 'S2', at: wk(2, 2) }); await w.week(2, mode); await w.refund(p, 5000); await w.carryOn(mode, 4, 3); });
    c('13 partial after paid, rolled-forward week', async w => { const p = await A(w, 5000); await w.week(1, mode); await w.pay({ label: 'S2', at: wk(2, 2) }); await w.week(2, mode); await w.refund(p, 2000); await w.carryOn(mode, 4, 3); });
  }
});

describe('AT-30b cases 20 to 27: a refund meets a payout in each state', () => {
  for (const taxed of [false, true]) for (const full of [false, true]) {
    const T = taxed ? 'taxed' : 'untaxed', F = full ? 'full' : 'partial 40k', amt = full ? 100000 : 40000;
    const two = async (w: PayoutWorld) => { const p = await w.pay({ label: 'A', at: wk(1, 2), taxed }); await w.pay({ label: 'B', at: wk(1, 3) }); return p; };
    const first = async (w: PayoutWorld, mode: Mode) => { await w.run(1, mode); return (await w.open())[0].id as string; };
    const c = (n: string, fn: (w: PayoutWorld) => Promise<void>) => it(`${n} | ${T}`, () => payoutCase(`${n} ${T}`, fn), 120_000);
    c(`20 ${F} while payout open, then approve and confirm | manual`, async w => { const p = await two(w); const o = await first(w, 'manual'); await w.refund(p, amt); for (const x of await w.open()) await w.settle(x.id, 'manual'); void o; await w.carryOn('manual'); });
    c(`21 ${F} while payout open, then reject | manual`, async w => { const p = await two(w); await first(w, 'manual'); await w.refund(p, amt); for (const x of await w.open()) await w.reject(x.id); await w.run(1, 'manual'); await w.carryOn('manual'); });
    c(`22 ${F} while approved by bank, then confirm (or "not sent" when refused) | manual`, async w => {
      const p = await two(w); const o = await first(w, 'manual'); await w.approve(o, 'manual_bank'); await w.refund(p, amt);
      if (await w.confirm(o) !== 200) {
        // The B9 question: the admin has not sent it (record sent / cancel unsent, M572), so it is stopped and rebuilt.
        const [su] = await w.q(`INSERT INTO public.admin_step_up_authorizations (admin_user_id, session_id, action_type, target_id, params_hash, verified_at, expires_at)
          VALUES ($1, 's', 'payout_cancel_unsent', $2, encode(sha256(convert_to('{"attestation":true,"reason":"Not sent"}', 'UTF8')), 'hex'), now(), now() + interval '5 minutes') RETURNING id`, [ADMIN, o]);
        await w.q(`SELECT public.svc_cancel_unsent_payout($1, $2, 's', $3, 'Not sent', true)`, [o, ADMIN, su.id]);
        const { rebuildStoppedPayouts } = await import('@/lib/payouts/rebuild');
        for (const r of await w.q(`SELECT stopped_by_refund_id FROM public.business_payouts WHERE id = $1`, [o])) if (r.stopped_by_refund_id) await rebuildStoppedPayouts(h.service, { refundId: r.stopped_by_refund_id });
        for (const x of await w.open()) await w.settle(x.id, 'manual');
      }
      await w.carryOn('manual');
    });
    c(`23 ${F} while processing (Paystack), then success | auto`, async w => { const p = await two(w); const o = await first(w, 'auto'); await w.approve(o, 'paystack_transfer'); await w.refund(p, amt); await w.transfer(o, 'transfer.success'); for (const x of await w.open()) await w.settle(x.id, 'auto'); await w.carryOn('auto'); });
    c(`24 ${F} while processing, then transfer failed | auto`, async w => { const p = await two(w); const o = await first(w, 'auto'); await w.approve(o, 'paystack_transfer'); await w.refund(p, amt); await w.transfer(o, 'transfer.failed'); await w.carryOn('auto'); });
    c(`25 ${F} after paid, then transfer reversed | auto`, async w => { const p = await two(w); const o = await first(w, 'auto'); await w.approve(o, 'paystack_transfer'); await w.transfer(o, 'transfer.success'); await w.refund(p, amt); await w.transfer(o, 'transfer.reversed'); await w.carryOn('auto'); });
  }
  it('26 control: payout rejected, no refund | manual', () => payoutCase('26', async w => { await w.pay({ label: 'A', at: wk(1, 2) }); await w.run(1, 'manual'); for (const x of await w.open()) await w.reject(x.id); await w.run(1, 'manual'); await w.carryOn('manual'); }), 120_000);
  it('27 control: transfer failed, no refund | auto', () => payoutCase('27', async w => { await w.pay({ label: 'A', at: wk(1, 2) }); await w.run(1, 'auto'); const [o] = await w.open(); await w.approve(o.id, 'paystack_transfer'); await w.transfer(o.id, 'transfer.failed'); await w.carryOn('auto'); }), 120_000);
});

describe('AT-30b cases 40 to 45, US, Waaiio-held Stripe, paid by bank', () => {
  for (const gw of [0, 290.3]) {
    const G = gw ? 'fee recorded' : 'fee 0';
    const pay = (w: PayoutWorld, k = 1, o: Record<string, unknown> = {}) => w.pay({ label: k === 1 ? 'A' : 'S' + k, at: wk(k, 2, '15:00:00'), amount: 10000, gw, ...o });
    const go = async (w: PayoutWorld) => { for (const k of [2, 3, 4]) { await pay(w, k); await w.week(k, 'manual'); } };
    const c = (n: string, fn: (w: PayoutWorld) => Promise<void>) => it(`${n} | ${G}`, () => payoutCase(`${n} ${G}`, fn, { country: 'US' }), 120_000);
    c('40 partial 4,000 before payout', async w => { const p = await pay(w); await w.refund(p, 4000); await w.week(1, 'manual'); await go(w); });
    c('41 full before payout', async w => { const p = await pay(w); await w.refund(p, 10000); await w.week(1, 'manual'); await go(w); });
    c('42 full after paid', async w => { const p = await pay(w); await w.week(1, 'manual'); await w.refund(p, 10000); await go(w); });
    c('43 partial after paid', async w => { const p = await pay(w); await w.week(1, 'manual'); await w.refund(p, 4000); await go(w); });
    c('44 taxed full after paid', async w => { const p = await pay(w, 1, { taxed: true }); await w.week(1, 'manual'); await w.refund(p, 10000); await go(w); });
    c('45 small sale under the $25 minimum rolls forward, full refund after paid', async w => { const p = await pay(w, 1, { amount: 20, gw: gw ? 0.88 : 0 }); await w.week(1, 'manual'); await pay(w, 2); await w.week(2, 'manual'); await w.refund(p, 20); for (const k of [3, 4]) { await pay(w, k); await w.week(k, 'manual'); } });
  }
});

describe('AT-30b cases 50, 51, 70 to 80', () => {
  const c = (n: string, fn: (w: PayoutWorld) => Promise<void>, o: { owedAtEnd?: 'zero' | 'debt' } = {}) => it(n, () => payoutCase(n, fn, o), 180_000);
  c('50 full after paid, sale in the first local hour of Monday | auto', async w => { const p = await w.pay({ label: 'A', at: new Date(BASE - 30 * 60000).toISOString() }); await w.week(1, 'auto'); await w.refund(p, 100000); await w.carryOn('auto'); });
  c('51 full refund before its own payout, sale in the first local hour of week 2, week 1 already paid | auto', async w => { await w.pay({ label: 'W1', at: wk(1, 2) }); await w.week(1, 'auto'); const p = await w.pay({ label: 'A', at: new Date(BASE + 7 * 86400000 - 30 * 60000).toISOString() }); await w.refund(p, 100000); await w.carryOn('auto'); });
  for (const full of [false, true]) c(`70 ${full ? 'full' : 'partial'} refund while on accounting hold, then hold lifted | manual`, async w => {
    const p = await w.pay({ label: 'A', at: wk(1, 2) }); await w.pay({ label: 'B', at: wk(1, 3) });
    await w.q('SELECT accounting_private.enroll_merchant_accounting_hold($1, $2, $3)', [w.biz, 'a'.repeat(64), ADMIN]);
    await w.refund(p, full ? 100000 : 40000, 'admin'); await w.run(1, 'manual');
    expect(await w.open()).toEqual([]); // no payout while the hold is on
    await w.q('UPDATE public.merchant_accounting_holds SET active = false WHERE business_id = $1', [w.biz]);
    await w.q('DELETE FROM public.legacy_refund_accounting_membership WHERE business_id = $1', [w.biz]);
    await w.week(1, 'manual'); await w.carryOn('manual');
  });
  c('71 full after paid, no more sales | auto', async w => { const p = await w.pay({ label: 'A', at: wk(1, 2) }); await w.week(1, 'auto'); await w.refund(p, 100000, 'admin'); await w.week(2, 'auto'); }, { owedAtEnd: 'debt' });
  c('72 full after paid, small sales only (20k a week) | auto', async w => { const p = await w.pay({ label: 'A', at: wk(1, 2) }); await w.week(1, 'auto'); await w.refund(p, 100000, 'admin'); await w.carryOn('auto', 4, 2, 20000); }, { owedAtEnd: 'debt' });
  c('73 untaxed full after paid, plus a small taxed refund by the same merchant | auto', async w => { const p = await w.pay({ label: 'A', at: wk(1, 2) }); const t = await w.pay({ label: 'T', at: wk(1, 3), amount: 10000, taxed: true }); await w.week(1, 'auto'); await w.refund(p, 100000, 'admin'); await w.refund(t, 1000, 'admin'); await w.carryOn('auto', 4, 2, 200000); });
  c('74 two refunds of 60k at once | auto', async w => { const p = await w.pay({ label: 'A', at: wk(1, 2) }); await Promise.all([w.refund(p, 60000), w.refund(p, 60000)]); await w.week(1, 'auto'); await w.carryOn('auto'); });
  c('75 two full refunds at once | auto', async w => { const p = await w.pay({ label: 'A', at: wk(1, 2) }); await Promise.all([w.refund(p, 100000), w.refund(p, 100000)]); await w.week(1, 'auto'); await w.carryOn('auto'); });
  c('76 waived fee, partial before payout | auto', async w => { const p = await w.pay({ label: 'A', at: wk(1, 2) }); await w.q('UPDATE public.platform_fees SET waived = true WHERE payment_id = $1', [p.id]); await w.refund(p, 40000); await w.week(1, 'auto'); await w.carryOn('auto'); });
  c('77 the nudge names owed now after a partial refund (no bank account)', async w => {
    await w.q('UPDATE public.payout_accounts SET is_active = false WHERE business_id = $1', [w.biz]);
    const p = await w.pay({ label: 'A', at: wk(1, 2) }); await w.refund(p, 40000);
    const { GET } = await import('@/app/api/cron/payout-nudge/route'); await GET(new NextRequest('http://localhost/api/cron/payout-nudge'));
    const mails = ((globalThis as Record<string, unknown>).__mails ?? []) as { to: string; subject: string }[];
    expect(mails.filter(m => m.to === w.owner + '@test.local').map(m => m.subject)).toEqual([expect.stringContaining('56,600')]);
    await w.q('UPDATE public.payout_accounts SET is_active = true WHERE business_id = $1', [w.biz]);
    await w.week(1, 'manual'); await w.carryOn('manual');
  });
  for (const payoutFirst of [true, false]) c(`${payoutFirst ? 78 : 79} confirm and the refund at the same time, ${payoutFirst ? 'payout' : 'refund'} first | manual`, async w => {
    const p = await w.pay({ label: 'A', at: wk(1, 2) }); await w.run(1, 'manual'); const [o] = await w.open(); await w.approve(o.id, 'manual_bank');
    const [r] = await w.q(`INSERT INTO public.refunds (payment_id, business_id, amount, status, gateway, refund_type, initiated_by, dispatched_at) VALUES ($1, $2, 40000, 'provider_success_unfinalized', 'paystack', 'partial', $3, now()) RETURNING id`, [p.id, w.biz, ADMIN]);
    // Two sessions: one confirms the bank payout, the other finishes the refund; whoever takes the shop lock first wins.
    const CONFIRM: [string, unknown[]] = [`SELECT * FROM public.confirm_manual_settlement($1, 'x', true, $2)`, [o.id, ADMIN]];
    const FINISH: [string, unknown[]] = ['SELECT public.finalize_refund_execution($1)', [r.id]];
    const [first, second] = payoutFirst ? [CONFIRM, FINISH] : [FINISH, CONFIRM];
    const c1 = await pool.connect(), c2 = await pool.connect();
    try {
      await c1.query('BEGIN');
      const a1 = await c1.query(...first).then(() => 'ok', (e: Error) => e.message);
      const pending = c2.query(...second).then(() => 'ok', (e: Error) => e.message);
      await new Promise(res => setTimeout(res, 300));
      await c1.query(a1 === 'ok' ? 'COMMIT' : 'ROLLBACK');
      w.log.push(`race first ${a1}, second ${await pending}`);
    } finally { c1.release(); c2.release(); }
    if ((await w.q(`SELECT status FROM public.refunds WHERE id = $1`, [r.id]))[0].status !== 'success') {
      await w.q('SELECT public.finalize_refund_execution($1)', [r.id]);
    }
    // A bank payout whose confirmation is refused because the refund changed what the shop is owed:
    // the admin answers "I already sent it" (record sent, M572); later payouts are lower.
    for (const x of await w.open()) {
      const [st] = await w.q('SELECT status FROM public.business_payouts WHERE id = $1', [x.id]);
      if (st.status === 'approved' && await w.confirm(x.id) !== 200) {
        const [su] = await w.q(`INSERT INTO public.admin_step_up_authorizations (admin_user_id, session_id, action_type, target_id, params_hash, verified_at, expires_at)
          VALUES ($1, 's', 'payout_record_sent', $2, encode(sha256(convert_to('{"attestation":true,"reference":"BANK-SENT"}', 'UTF8')), 'hex'), now(), now() + interval '5 minutes') RETURNING id`, [ADMIN, x.id]);
        await w.q(`SELECT public.svc_record_payout_sent($1, $2, 's', $3, 'BANK-SENT', true)`, [x.id, ADMIN, su.id]);
      }
    }
    for (const x of await w.open()) await w.settle(x.id, 'manual');
    await w.carryOn('manual');
  });
  c('80 full after paid, seven more weeks, admin approves every open payout | manual', async w => { const p = await w.pay({ label: 'A', at: wk(1, 2) }); await w.week(1, 'manual'); await w.refund(p, 100000, 'admin'); for (let k = 2; k <= 8; k++) { await w.pay({ label: 'S' + k, at: wk(k, 2) }); await w.week(k, 'manual'); } });
  c('80c same without a refund (control) | manual', async w => { await w.pay({ label: 'A', at: wk(1, 2) }); await w.week(1, 'manual'); for (let k = 2; k <= 8; k++) { await w.pay({ label: 'S' + k, at: wk(k, 2) }); await w.week(k, 'manual'); } });
});
