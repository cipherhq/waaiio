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
 * Payout outcomes of these cases follow in later PRs (AT-30b).
 *
 * Fails, never skips, without a database.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';

vi.hoisted(() => {
  const placeholder = ['not', 'a', 'real', 'key'].join('-'); // synthetic providers only
  process.env.PAYSTACK_SECRET_KEY = placeholder; process.env.STRIPE_SECRET_KEY = placeholder;
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://localhost:1'; process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'x';
});
vi.mock('@/lib/supabase/service', async () => { const { h } = await import('./fixtures/refund-fix-world'); return { createServiceClient: () => h.service }; });
vi.mock('@/lib/supabase/client', async () => { const { h } = await import('./fixtures/refund-fix-world'); return { createClient: () => h.service }; });
vi.mock('@/lib/supabase/server', async () => { const { h } = await import('./fixtures/refund-fix-world'); return { createClient: async () => h.auth }; });
vi.mock('@supabase/supabase-js', async (orig) => { const { h } = await import('./fixtures/refund-fix-world'); return { ...(await orig() as object), createClient: () => h.service }; });
vi.mock('@/lib/capabilities/api-guard', () => ({ requireCapability: async () => ({ allowed: true }) }));
vi.mock('@/lib/admin-auth', () => ({ requirePlatformAdmin: async () => ({ id: '00000000-0000-0000-0000-000000000001', userId: 'x', role: 'admin', aal: 'aal2' }) }));
vi.mock('@/lib/admin-step-up', () => ({ consumeStepUp: async () => true, consumeStepUpOrPasskeyWaiver: async () => true, StepUpError: class extends Error {} }));
vi.mock('@/lib/admin-audit', () => ({ logAdminAudit: async () => undefined }));
vi.mock('@/lib/email/client', () => ({ sendEmail: async () => ({ success: true }) }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));

import { World, fetchStub, hostedGrants, day, WEEK, type Sale } from './fixtures/refund-fix-world';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the refund fix cases');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

let pool: pg.Pool;
beforeAll(async () => { pool = new pg.Pool({ connectionString: url, max: 8 }); await hostedGrants(pool); vi.stubGlobal('fetch', fetchStub()); });
afterAll(async () => { vi.unstubAllGlobals(); await pool.end(); });

type Step = { refund: number } | { paid: true };
/**
 * One case: a sale A (and, for some, a sale B), then refunds and payouts in
 * order. Checks every refund succeeded, A's settlement equals the rule, B is
 * untouched, and each refund of a Waaiio-held untaxed sale wrote one line.
 */
async function runCase(name: string, o: { taxed?: boolean; amount?: number; two?: boolean; steps: Step[]; expect?: number; us?: boolean; gw?: number }) {
  const w = new World(pool, o.us ? { country: 'US' } : {});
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

const R = (refund: number): Step => ({ refund });
const PAID: Step = { paid: true };
// Cases 1 to 13 of the refund check. NG sale 100,000: Waaiio 3% = 3,000, Paystack 1,600.
// 12 and 13: a 5,000 sale (Waaiio 150, Paystack 175).
const NG_CASES: [string, { amount?: number; two?: boolean; steps: Step[]; untaxed: number }][] = [
  ['1 partial 40k before payout', { steps: [R(40000)], untaxed: 56600 }],
  ['2 two partials 30k+30k before payout', { steps: [R(30000), R(30000)], untaxed: 37200 }],
  ['3 partial 40k then rest before payout', { steps: [R(40000), R(60000)], untaxed: -1600 }],
  ['4 full before payout', { steps: [R(100000)], untaxed: -1600 }],
  ['5 partial 40k after paid', { steps: [PAID, R(40000)], untaxed: 56600 }],
  ['6 two partials after paid', { steps: [PAID, R(30000), R(30000)], untaxed: 37200 }],
  ['7 partial then rest after paid', { steps: [PAID, R(40000), R(60000)], untaxed: -1600 }],
  ['8 full after paid', { steps: [PAID, R(100000)], untaxed: -1600 }],
  ['9 partial before payout, rest after paid', { steps: [R(40000), PAID, R(60000)], untaxed: -1600 }],
  ['10 full after paid, two sales in the payout', { two: true, steps: [PAID, R(100000)], untaxed: -1600 }],
  ['11 partial before payout, two sales in the payout', { two: true, steps: [R(40000), PAID], untaxed: 56600 }],
  ['12 full after paid, small sale', { amount: 5000, steps: [PAID, R(5000)], untaxed: -175 }],
  ['13 partial after paid, small sale', { amount: 5000, steps: [PAID, R(2000)], untaxed: 2735 }],
];

describe('AT-30a cases 1 to 13, NG, untaxed: one refund line each, merchant pays the provider fee', () => {
  for (const [name, c] of NG_CASES) it(name, () => runCase(name + ' | untaxed', { ...c, expect: c.untaxed }), 60_000);
});

describe('AT-30a (=) cases 1 to 13, NG, taxed: settled as before (tax lines only)', () => {
  for (const [name, c] of NG_CASES) it(name, () => runCase(name + ' | taxed', { ...c, taxed: true }), 60_000);
});

// Cases 40 to 45: US sale $10,000 (Waaiio $300), Stripe fee recorded 0 or $290.30.
describe('AT-30a cases 40 to 45, US, Waaiio-held Stripe', () => {
  for (const gw of [0, 290.3]) {
    const G = `fee recorded ${gw}`;
    const base = { us: true, amount: 10000, gw };
    it(`40 partial 4,000 before payout | ${G}`, () => runCase('40', { ...base, steps: [R(4000)], expect: gw ? 5529.7 : 5820 }), 60_000);
    it(`41 full before payout | ${G}`, () => runCase('41', { ...base, steps: [R(10000)], expect: gw ? -gw : 0 }), 60_000);
    it(`42 full after paid | ${G}`, () => runCase('42', { ...base, steps: [PAID, R(10000)], expect: gw ? -gw : 0 }), 60_000);
    it(`43 partial after paid | ${G}`, () => runCase('43', { ...base, steps: [PAID, R(4000)], expect: gw ? 5529.7 : 5820 }), 60_000);
    it(`44 taxed full after paid | ${G}`, () => runCase('44', { ...base, taxed: true, steps: [PAID, R(10000)], expect: gw ? -gw : 0 }), 60_000);
    it(`45 small $1,000 sale, full refund after paid | ${G}`, () => runCase('45', { us: true, amount: 1000, gw: gw ? 29.3 : 0, steps: [PAID, R(1000)], expect: gw ? -29.3 : 0 }), 60_000);
  }
});
