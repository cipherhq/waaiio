/**
 * M573: the refund approval gate (real PostgreSQL, every migration replayed
 * with production default privileges: a clone of the catalog oracle's
 * database). Functions are called as service_role, as the app will call them.
 *
 * AT-34a:
 *  - dormant in the 2-argument form (a 2-argument call still reaches the
 *    unchanged claim) and with the flag off; the role is read from the row;
 *    only the first sending is gated;
 *  - the Owner's fee rule (B34) with the payout boundary chosen by the CTO
 *    (2026-12-02): a full refund of a sale never paid out goes at once when
 *    everything the shop would owe is provider fees of such refunds made
 *    since money was last paid or withheld; each case of the decision table;
 *  - waiting refunds are held back (full amount in the figures, their
 *    settlement effect in the debt view) and re-check open payouts; approve
 *    (columns, gate skipped on the next claim, approved-unsent held back),
 *    decline (final); the owing figure is worked out again at approval;
 *    one step-up per decision, consumed inside the function, and every
 *    mismatch refused;
 *  - figures refused: not gated, the reason recorded;
 *  - taxed: a declined taxed refund does not block a later one;
 *    awaiting_approval is in flight in the tax reservation;
 *  - the settlement effect equals what finishing the refund really changes.
 *
 * NG sale 100,000: Waaiio 3% = 3,000, Paystack 1,600, merchant 95,400.
 * Fails, never skips, without a disposable local database.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

vi.hoisted(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://localhost:1'; process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'x';
});
vi.mock('@/lib/supabase/service', async () => { const { h } = await import('./fixtures/refund-fix-world'); return { createServiceClient: () => h.service }; });
vi.mock('@/lib/admin-audit', () => ({ logAdminAudit: async () => undefined }));
vi.mock('@/lib/admin-mfa-transport', () => ({ verifyTotpOnSingleConnection: async () => { throw new Error('not used'); } }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
import { World, hostedGrants, day } from './fixtures/refund-fix-world';
import { hashOperationParams } from '@/lib/admin-step-up';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the refund approval tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

pg.types.setTypeParser(1700, Number);
let pool: pg.Pool;
const SESSION = 'session-approval';
const admin = randomUUID(), admin2 = randomUUID();
const q = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows;

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: url, max: 8 });
  await hostedGrants(pool);
  await q(`ALTER TABLE auth.users DISABLE TRIGGER ALL;
    INSERT INTO auth.users (id) VALUES ('${admin}'), ('${admin2}') ON CONFLICT DO NOTHING;
    ALTER TABLE auth.users ENABLE TRIGGER ALL;
    INSERT INTO public.profiles (id, first_name, last_name, email) VALUES ('${admin}', 'Gate', 'Admin', 'gate-${admin}@test.local'),
      ('${admin2}', 'Other', 'Admin', 'gate-${admin2}@test.local') ON CONFLICT DO NOTHING;`);
});
afterAll(async () => { await pool.end(); });

async function asService<T = Record<string, unknown>>(text: string, values: unknown[] = []): Promise<T[]> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN'); await c.query('SET LOCAL ROLE service_role');
    const { rows } = await c.query(text, values); await c.query('COMMIT'); return rows as T[];
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
const fails = (p: Promise<unknown>) => p.then(() => 'ok', (e: Error) => e.message);

// ── World ──
const WEEK1 = { from: '2026-11-02T00:00:00Z', to: '2026-11-09T00:00:00Z' };
const WEEK2 = { from: '2026-11-09T00:00:00Z', to: '2026-11-16T00:00:00Z' };
type Sale = { id: string; shop: string; amount: number };
async function shop(): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO public.businesses (id, owner_id, name, slug, address, city, phone, status, subscription_tier, country_code, payout_mode)
    VALUES ($1::uuid, $2, 'Gate shop', 'gate-' || $1::text, '1 St', 'Lagos', '+2348000000573', 'active', 'free', 'NG', 'platform_managed')`, [id, admin]);
  return id;
}
async function sale(sh: string, o: { amount?: number; at?: string; gw?: number; waived?: boolean } = {}): Promise<Sale> {
  const id = randomUUID(), amount = o.amount ?? 100000, at = o.at ?? '2026-11-03T10:00:00Z', gw = o.gw ?? 1600;
  await q(`INSERT INTO public.payments (id, business_id, amount, currency, gateway, gateway_reference, status, paid_at, created_at, gateway_fee)
    VALUES ($1::uuid, $2, $3, 'NGN', 'paystack', 'gate-' || $1::text, 'success', $4, $4, $5)`, [id, sh, amount, at, gw]);
  await q(`INSERT INTO public.platform_fees (business_id, payment_id, is_direct_transfer, transaction_amount, fee_percentage, fee_flat, fee_total, gateway_fee, waived, tier, created_at)
    VALUES ($1, $2, false, $3, 3, 0, $4, $5, $6, 'free', $7)`, [sh, id, amount, amount * 0.03, gw, o.waived ?? false, at]);
  return { id, shop: sh, amount };
}
/** A refund row as the refund route writes it (pending, not sent). */
async function refund(s: Sale, amount: number, o: { role?: 'business' | 'admin'; status?: string; dispatched?: boolean } = {}): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO public.refunds (id, payment_id, business_id, amount, status, gateway, refund_type, initiated_by, initiated_by_role, dispatched_at)
    VALUES ($1::uuid, $2, $3, $4, $5, 'paystack', $6, $7, $8, CASE WHEN $9 THEN now() END)`,
  [id, s.id, s.shop, amount, o.status ?? 'pending', amount >= s.amount ? 'full' : 'partial', admin, o.role ?? 'business', o.dispatched ?? false]);
  return id;
}
/** Provider confirmed, then finished by the app's finalize. */
async function finish(id: string) {
  await q(`UPDATE public.refunds SET status = 'provider_success_unfinalized', gateway_refund_reference = 'rf-' || id::text,
    dispatched_at = COALESCE(dispatched_at, now()) WHERE id = $1`, [id]);
  const [r] = await asService<{ r: { finalized: boolean } }>('SELECT public.finalize_refund_execution($1) AS r', [id]);
  expect(r.r.finalized).toBe(true);
}
/** A refund sent the old way (2-argument claim) and left pending at the provider. */
async function sentPending(s: Sale, amount: number): Promise<string> {
  const id = await refund(s, amount);
  expect((await asService('SELECT claimed FROM public.claim_refund_dispatch($1)', [id]))[0]).toEqual({ claimed: true });
  await q(`UPDATE public.refunds SET status = 'provider_pending' WHERE id = $1`, [id]);
  return id;
}
async function payout(sh: string, status: string, net: number, week = WEEK1, method: string | null = null): Promise<string> {
  const [p] = await q(`INSERT INTO public.business_payouts (business_id, period_start, period_end, covered_from, covered_to, gross_amount, platform_fee, net_amount, status, currency, transfer_method, one_sum)
    VALUES ($1, ($2::timestamptz)::date, ($3::timestamptz)::date - 1, $2, $3, $4, 0, $4, $5, 'NGN', $6, true) RETURNING id`,
  [sh, week.from, week.to, net, status, method]);
  return p.id;
}
type Claim = { claimed: boolean; awaiting_approval: boolean };
const claim = async (id: string, gate = true, token: string | null = null) =>
  (await asService<Claim>('SELECT claimed, awaiting_approval FROM public.claim_refund_dispatch($1, $2, $3)', [id, token, gate]))[0];
const figures = async (sh: string) =>
  (await asService<{ r: Record<string, number> }>(`SELECT public.svc_payout_figures($1, 'NGN') AS r`, [sh]))[0].r;
const status = async (id: string) => (await q(`SELECT status, dispatched_at IS NOT NULL AS sent, approved_at IS NOT NULL AS approved FROM public.refunds WHERE id = $1`, [id]))[0];

async function stepUp(action: string, target: string, params: Record<string, unknown>, o: { who?: string; session?: string; verified?: string | null } = {}): Promise<string> {
  const [s] = await q(`INSERT INTO public.admin_step_up_authorizations (admin_user_id, session_id, action_type, target_id, params_hash, verified_at, expires_at)
    VALUES ($1, $2, $3, $4, $5, ${o.verified === undefined ? 'now()' : o.verified === null ? 'NULL' : `now() - interval '${o.verified}'`}, now() + interval '5 minutes') RETURNING id`,
  [o.who ?? admin, o.session ?? SESSION, action, target, hashOperationParams(params)]);
  return s.id;
}
const amountText = (n: number) => n.toFixed(2);
const decide = (id: string, decision: 'approve' | 'decline', su: string, reason = 'Checked with the shop', o: { who?: string; session?: string } = {}) =>
  asService<{ r: Record<string, unknown> }>('SELECT public.svc_decide_waiting_refund($1, $2, $3, $4, $5, $6) AS r',
    [id, o.who ?? admin, o.session ?? SESSION, su, decision, reason]).then(r => r[0].r);
async function approve(id: string, reason = 'Checked with the shop') {
  const [r] = await q('SELECT amount FROM public.refunds WHERE id = $1', [id]);
  const su = await stepUp('refund_debt_approve', id, { amount: amountText(Number(r.amount)), decision: 'approve', reason });
  return decide(id, 'approve', su, reason);
}

describe('AT-34a the gate is dormant unless asked for', () => {
  it('the 2-argument call reaches the unchanged claim: a refund that would leave a debt is sent; the 3-argument form has no default', async () => {
    const sh = await shop(); const s = await sale(sh);
    await payout(sh, 'paid', 95400);
    const id = await refund(s, 100000);
    const rows = await asService('SELECT * FROM public.claim_refund_dispatch($1, NULL)', [id]);
    expect(Object.keys(rows[0])).toEqual(['claimed', 'refund_id', 'payment_id', 'amount', 'gateway', 'gateway_reference', 'refund_type',
      'is_direct_split', 'connect_account_id', 'provider_connection_id']);
    expect(rows[0].claimed).toBe(true);
    expect(await status(id)).toEqual({ status: 'pending', sent: true, approved: false });
    const [d] = await q(`SELECT pronargdefaults FROM pg_proc WHERE oid = 'public.claim_refund_dispatch(uuid,uuid,boolean)'::regprocedure`);
    expect(d.pronargdefaults).toBe(0);
  });

  it('with the flag off the 3-argument form sends as before; a null flag is refused', async () => {
    const sh = await shop(); const s = await sale(sh);
    await payout(sh, 'paid', 95400);
    const id = await refund(s, 100000);
    expect(await fails(claim(id, null as unknown as boolean))).toMatch(/refund_gate_flag_required/);
    expect(await claim(id, false)).toEqual({ claimed: true, awaiting_approval: false });
    expect(await status(id)).toMatchObject({ status: 'pending', sent: true });
  });

  it('the role comes from the row: an admin-made refund is never held, the same refund made by the shop waits', async () => {
    const sh = await shop(); const a = await sale(sh); const b = await sale(sh);
    await payout(sh, 'paid', 190800);
    const byAdmin = await refund(a, 100000, { role: 'admin' });
    expect(await claim(byAdmin)).toEqual({ claimed: true, awaiting_approval: false });
    const byShop = await refund(b, 100000);
    expect(await claim(byShop)).toEqual({ claimed: false, awaiting_approval: true });
    expect(await status(byShop)).toEqual({ status: 'awaiting_approval', sent: false, approved: false });
  });

  it('only the first sending is gated: a refund already sent, or claimed with its recovery token, is left to the old claim', async () => {
    const sh = await shop(); const s = await sale(sh); const t = await sale(sh);
    await payout(sh, 'paid', 190800);
    const sent = await refund(s, 100000, { dispatched: true });
    expect(await claim(sent)).toEqual({ claimed: false, awaiting_approval: false });
    expect(await status(sent)).toMatchObject({ status: 'pending', sent: true });
    const token = randomUUID();
    const recovering = await refund(t, 100000, { dispatched: true });
    await q('UPDATE public.refunds SET recovery_token = $2, recovery_claimed_at = now() WHERE id = $1', [recovering, token]);
    expect(await claim(recovering, true, token)).toEqual({ claimed: true, awaiting_approval: false });
  });
});

describe('AT-34a the Owner fee rule (B34) and the payout boundary (CTO 2026-12-02)', () => {
  it('new shop, one unpaid sale refunded in full: owes 1,600, goes at once', async () => {
    const sh = await shop(); const s = await sale(sh);
    const id = await refund(s, 100000);
    expect(await claim(id)).toEqual({ claimed: true, awaiting_approval: false });
    await finish(id);
    expect(await figures(sh)).toMatchObject({ owed_now: -1600, debt_view: -1600 });
  });

  it('just paid, then 5,000 of last week refunded: 4,850 of refund money, waits; 1,000: 970, waits; 100,000: 97,000, waits', async () => {
    for (const [amount, owing] of [[5000, 4850], [1000, 970], [100000, 97000]]) {
      const sh = await shop(); const s = await sale(sh);
      await payout(sh, 'paid', 95400);
      const id = await refund(s, amount);
      expect({ amount, c: await claim(id) }).toEqual({ amount, c: { claimed: false, awaiting_approval: true } });
      const f = await figures(sh);
      expect({ amount, hold: f.hold_back, debt: f.debt_view }).toEqual({ amount, hold: amount, debt: -owing });
      const [audit] = await q(`SELECT details->>'owing_after' AS owing FROM public.admin_audit_logs WHERE entity_id = $1 AND action = 'refund_waiting_for_approval'`, [id]);
      expect(Number(audit.owing)).toBe(owing);
    }
  });

  it('a waived Waaiio fee: full refund of an unpaid sale owes 1,600 and goes; a provider fee recorded 0 leaves no debt and goes', async () => {
    const sh = await shop(); const s = await sale(sh, { waived: true });
    const id = await refund(s, 100000);
    expect(await claim(id)).toEqual({ claimed: true, awaiting_approval: false });
    await finish(id);
    expect((await figures(sh)).owed_now).toBe(-1600);
    const sh2 = await shop(); const s2 = await sale(sh2, { gw: 0 });
    const id2 = await refund(s2, 100000);
    expect(await claim(id2)).toEqual({ claimed: true, awaiting_approval: false });
    await finish(id2);
    expect((await figures(sh2)).owed_now).toBe(0);
  });

  it('two-sale case: A refunded in full and still pending at Paystack, then B in full: owes 3,200 (two fees), B goes at once', async () => {
    const sh = await shop(); const a = await sale(sh); const b = await sale(sh);
    await sentPending(a, 100000);
    expect((await figures(sh)).debt_view).toBe(93800);
    const idB = await refund(b, 100000);
    expect(await claim(idB)).toEqual({ claimed: true, awaiting_approval: false });
    expect(await figures(sh)).toMatchObject({ hold_back: 200000, debt_view: -3200 });
  });

  it('two-sale case with an open payout for both sales: the payout the refund stops is not money paid, B still goes', async () => {
    const sh = await shop(); const a = await sale(sh); const b = await sale(sh);
    await finish(await refund(a, 100000, { role: 'admin' }));
    const open = await payout(sh, 'held', 93800);
    const idB = await refund(b, 100000);
    expect(await claim(idB)).toEqual({ claimed: true, awaiting_approval: false });
    expect((await q('SELECT status, stopped_by_refund_id FROM public.business_payouts WHERE id = $1', [open]))[0])
      .toEqual({ status: 'rejected', stopped_by_refund_id: idB });
    expect((await figures(sh)).debt_view).toBe(-3200);
  });

  it('repaid, then new: a fee debt paid off and paid out, then a new unpaid sale refunded in full: only its 1,600 counts, goes', async () => {
    const sh = await shop(); const x = await sale(sh); const z = await sale(sh);
    await finish(await refund(x, 100000, { role: 'admin' }));
    await payout(sh, 'paid', 93800);
    expect((await figures(sh)).owed_now).toBe(0);
    const y = await sale(sh, { at: '2026-11-10T10:00:00Z' });
    const id = await refund(y, 100000);
    expect(await claim(id)).toEqual({ claimed: true, awaiting_approval: false });
    await finish(id);
    expect((await figures(sh)).owed_now).toBe(-1600);
    void z;
  });

  it('approved refund money: 97,000 approved, then a fee-only refund of a new unpaid sale waits', async () => {
    const sh = await shop(); const s = await sale(sh);
    await payout(sh, 'paid', 95400);
    const big = await refund(s, 100000);
    expect(await claim(big)).toEqual({ claimed: false, awaiting_approval: true });
    expect((await approve(big)).status).toBe('approved');
    expect(await claim(big)).toEqual({ claimed: true, awaiting_approval: false });
    await finish(big);
    expect((await figures(sh)).owed_now).toBe(-97000);
    const t = await sale(sh, { at: '2026-11-10T10:00:00Z' });
    const id = await refund(t, 100000);
    expect(await claim(id)).toEqual({ claimed: false, awaiting_approval: true });
  });

  it('a paid-out sale refunded in full while this week covers all but the fee (owes 1,600) waits', async () => {
    const sh = await shop(); const s = await sale(sh);
    await payout(sh, 'paid', 95400);
    await sale(sh, { at: '2026-11-10T10:00:00Z' });
    const id = await refund(s, 100000);
    expect(await claim(id)).toEqual({ claimed: false, awaiting_approval: true });
    expect((await figures(sh)).debt_view).toBe(-1600);
  });

  it('a fee absorbed before the boundary is not counted: 970 of refund money plus a new 1,600 fee (owes 2,570) waits', async () => {
    const sh = await shop(); const x = await sale(sh); const z = await sale(sh);
    await finish(await refund(x, 100000, { role: 'admin' }));
    await payout(sh, 'paid', 93800);
    const w = await sale(sh, { at: '2026-11-10T10:00:00Z' });
    const part = await refund(z, 1000);
    expect(await claim(part)).toEqual({ claimed: true, awaiting_approval: false });
    await finish(part);
    expect((await figures(sh)).owed_now).toBe(94430);
    const id = await refund(w, 100000);
    expect(await claim(id)).toEqual({ claimed: false, awaiting_approval: true });
    expect((await figures(sh)).debt_view).toBe(-2570);
  });

  it('a refund still pending when its debt was absorbed by a payout is not counted again later', async () => {
    const sh = await shop(); const x = await sale(sh); const v = await sale(sh);
    const pendingX = await sentPending(x, 100000);
    await payout(sh, 'paid', 93800);
    await finish(pendingX);
    expect((await figures(sh)).owed_now).toBe(0);
    await finish(await refund(v, 1000, { role: 'admin' }));
    expect((await figures(sh)).owed_now).toBe(-970);
    const y = await sale(sh, { at: '2026-11-10T10:00:00Z' });
    const id = await refund(y, 100000);
    // Counting X's fee again (1,600 + 1,600) would cover 2,570; only Y's counts.
    expect(await claim(id)).toEqual({ claimed: false, awaiting_approval: true });
    expect((await figures(sh)).debt_view).toBe(-2570);
  });

  it('a sale paid through money carried forward (its own week rejected to pay later, paid in a later payout) counts as paid out: waits', async () => {
    const sh = await shop(); const s = await sale(sh);
    await payout(sh, 'rejected', 95400);
    await sale(sh, { at: '2026-11-10T10:00:00Z' });
    await payout(sh, 'paid', 190800, WEEK2); // pays week 2 and the money carried from week 1
    await sale(sh, { at: '2026-11-17T10:00:00Z' });
    const id = await refund(s, 100000);
    expect(await claim(id)).toEqual({ claimed: false, awaiting_approval: true });
    expect((await figures(sh)).debt_view).toBe(-1600);
  });

  it('a payout created while a refund is pending and paid after it finishes is still the boundary: that fee is not counted again', async () => {
    const sh = await shop(); const x = await sale(sh); const v = await sale(sh);
    const pendingX = await sentPending(x, 100000);
    const p = await payout(sh, 'pending', 93800);
    await finish(pendingX);
    await q(`UPDATE public.business_payouts SET status = 'paid' WHERE id = $1`, [p]);
    expect((await figures(sh)).owed_now).toBe(0);
    await finish(await refund(v, 1000, { role: 'admin' }));
    const y = await sale(sh, { at: '2026-11-10T10:00:00Z' });
    const id = await refund(y, 100000);
    expect(await claim(id)).toEqual({ claimed: false, awaiting_approval: true });
    expect((await figures(sh)).debt_view).toBe(-2570);
  });

  it('a fee debt repaid by a later sale, with no payout, is not counted again (reviewer B trace): owes 2,569, waits', async () => {
    const sh = await shop(); const a = await sale(sh);
    const idA = await refund(a, 100000);
    expect(await claim(idA)).toEqual({ claimed: true, awaiting_approval: false });
    await finish(idA);
    const b = await sale(sh, { at: new Date().toISOString() }); // repays the 1,600
    expect((await figures(sh)).owed_now).toBe(93800);
    await finish(await refund(b, 97700, { role: 'admin' }));
    expect((await figures(sh)).owed_now).toBe(-969);
    const c = await sale(sh, { at: new Date().toISOString() });
    const id = await refund(c, 100000);
    // Counting A's fee again (1,600 + 1,600) would cover 2,569; only C's counts.
    expect(await claim(id)).toEqual({ claimed: false, awaiting_approval: true });
    expect((await figures(sh)).debt_view).toBe(-2569);
  });

  it('a fee debt cleared by a write-off, with no payout, is not counted again: owes 2,570, waits', async () => {
    const sh = await shop(); const s = await sale(sh); const s2 = await sale(sh);
    await payout(sh, 'paid', 190800);
    const x = await sale(sh, { at: '2026-11-10T10:00:00Z' });
    const idX = await refund(x, 100000);
    expect(await claim(idX)).toEqual({ claimed: true, awaiting_approval: false });
    await finish(idX);
    await finish(await refund(s, 100000, { role: 'admin' }));
    expect((await figures(sh)).owed_now).toBe(-98600);
    await q(`INSERT INTO public.platform_owner_approvers (admin_user_id, added_by) VALUES ($1, 'test owner step') ON CONFLICT DO NOTHING`, [admin]);
    const reason = 'Cleared with the Owner';
    const prep = await stepUp('debt_writeoff_prepare', sh, { amount: '98600.00', currency: 'NGN', decision: 'prepare', reason });
    const w = (await asService<{ r: Record<string, unknown> }>('SELECT public.svc_prepare_debt_write_off($1, $2, $3, $4, $5, $6, $7) AS r',
      [sh, 'NGN', 98600, reason, admin, SESSION, prep]))[0].r.write_off_id as string;
    const ok = await stepUp('debt_writeoff_approve', w, { amount: '98600.00', decision: 'approve' });
    await asService('SELECT public.svc_decide_debt_write_off($1, $2, $3, $4, $5, $6) AS r', [w, 'approve', admin, SESSION, ok, null]);
    expect((await figures(sh)).owed_now).toBe(0);
    const y = await sale(sh, { at: new Date().toISOString() });
    await finish(await refund(s2, 1000, { role: 'admin' }));
    const id = await refund(y, 100000);
    // Counting X's fee again (1,600 + 1,600) would cover 2,570; only Y's counts.
    expect(await claim(id)).toEqual({ claimed: false, awaiting_approval: true });
    expect((await figures(sh)).debt_view).toBe(-2570);
  });

  it('withheld money is a boundary: a fee absorbed before a withheld payout is not counted (owes 2,570, waits)', async () => {
    const sh = await shop(); const x = await sale(sh); const z = await sale(sh);
    await finish(await refund(x, 100000, { role: 'admin' }));
    const p = await payout(sh, 'pending', 93800);
    await asService('SELECT public.svc_reject_payout_choice($1, $2, true, $3)', [p, 'Fraud check', admin]);
    expect((await figures(sh)).owed_now).toBe(0);
    const w = await sale(sh, { at: '2026-11-10T10:00:00Z' });
    const part = await refund(z, 1000);
    expect(await claim(part)).toEqual({ claimed: true, awaiting_approval: false });
    await finish(part);
    const id = await refund(w, 100000);
    expect(await claim(id)).toEqual({ claimed: false, awaiting_approval: true });
    expect((await figures(sh)).debt_view).toBe(-2570);
  });
});

describe('AT-34a waiting, approve and decline', () => {
  it('a waiting refund is held back and stops an open payout it no longer fits', async () => {
    const sh = await shop(); const s = await sale(sh); const t = await sale(sh, { at: '2026-11-10T10:00:00Z' });
    await payout(sh, 'paid', 95400);
    const open = await payout(sh, 'pending', 95400, WEEK2);
    const id = await refund(s, 100000);
    expect(await claim(id)).toEqual({ claimed: false, awaiting_approval: true });
    expect((await q('SELECT status, stopped_by_refund_id FROM public.business_payouts WHERE id = $1', [open]))[0])
      .toEqual({ status: 'rejected', stopped_by_refund_id: id });
    expect(await figures(sh)).toMatchObject({ hold_back: 100000, debt_view: -1600 });
    void t;
  });

  it('Owner decision 2026-12-02 ("cut the payout"): a part refund of a paid-out sale that an unsent payout covers goes at once; the payout is stopped', async () => {
    const sh = await shop(); const s = await sale(sh);
    await payout(sh, 'paid', 95400);
    await sale(sh, { at: '2026-11-10T10:00:00Z' });
    const open = await payout(sh, 'pending', 95400, WEEK2);
    const id = await refund(s, 1000);
    // Refund money (970) with nothing left to cover it once the open payout is counted; that payout's money has not left Waaiio.
    expect(await claim(id)).toEqual({ claimed: true, awaiting_approval: false });
    expect(await status(id)).toMatchObject({ status: 'pending', sent: true });
    expect((await q('SELECT status, stopped_by_refund_id FROM public.business_payouts WHERE id = $1', [open]))[0])
      .toEqual({ status: 'rejected', stopped_by_refund_id: id });
    expect((await figures(sh)).debt_view).toBe(94430);
  });

  it('two waiting refunds are both held back and counted', async () => {
    const sh = await shop(); const a = await sale(sh); const b = await sale(sh);
    await payout(sh, 'paid', 190800);
    expect(await claim(await refund(a, 5000))).toEqual({ claimed: false, awaiting_approval: true });
    expect(await claim(await refund(b, 5000))).toEqual({ claimed: false, awaiting_approval: true });
    expect(await figures(sh)).toMatchObject({ hold_back: 10000, debt_view: -9700, owed_now: -10000 });
  });

  it('approve: approval columns and the step-up stored, held back until sent, the next claim sends it; the owing figure is worked out again', async () => {
    const sh = await shop(); const s = await sale(sh);
    await payout(sh, 'paid', 95400);
    const id = await refund(s, 5000);
    expect(await claim(id)).toEqual({ claimed: false, awaiting_approval: true });
    await sale(sh, { at: '2026-11-10T10:00:00Z' }); // a new sale arrives before the decision
    const su = await stepUp('refund_debt_approve', id, { amount: '5000.00', decision: 'approve', reason: 'Checked' });
    expect(await decide(id, 'approve', su, 'Checked')).toEqual({ status: 'approved', owing_now: 0 });
    expect((await q('SELECT status, approved_by, decision_step_up_id, dispatched_at FROM public.refunds WHERE id = $1', [id]))[0])
      .toEqual({ status: 'pending', approved_by: admin, decision_step_up_id: su, dispatched_at: null });
    expect((await figures(sh)).hold_back).toBe(5000);
    expect(await claim(id)).toEqual({ claimed: true, awaiting_approval: false });
    expect((await q(`SELECT consumed_at IS NOT NULL AS used FROM public.admin_step_up_authorizations WHERE id = $1`, [su]))[0].used).toBe(true);
    expect((await q(`SELECT count(*)::int AS n FROM public.admin_audit_logs WHERE entity_id = $1 AND action = 'refund_debt_approved'`, [id]))[0].n).toBe(1);
  });

  it('decline: final, nothing sent, the hold-back ends; a second decision is refused', async () => {
    const sh = await shop(); const s = await sale(sh);
    await payout(sh, 'paid', 95400);
    const id = await refund(s, 5000);
    await claim(id);
    const su = await stepUp('refund_debt_approve', id, { decision: 'decline', reason: 'Not agreed' });
    expect(await decide(id, 'decline', su, 'Not agreed')).toMatchObject({ status: 'declined' });
    expect(await status(id)).toEqual({ status: 'declined', sent: false, approved: false });
    expect(await claim(id)).toEqual({ claimed: false, awaiting_approval: false });
    expect((await figures(sh)).hold_back).toBe(0);
    const again = await stepUp('refund_debt_approve', id, { amount: '5000.00', decision: 'approve', reason: 'Changed mind' });
    expect(await fails(decide(id, 'approve', again, 'Changed mind'))).toMatch(/not_waiting/);
  });

  it('step-ups: a decline-prepared step-up cannot approve; wrong admin, session, target, expired or unverified refused; one use only', async () => {
    const sh = await shop(); const s = await sale(sh); const t = await sale(sh);
    await payout(sh, 'paid', 190800);
    const id = await refund(s, 5000); await claim(id);
    const other = await refund(t, 5000); await claim(other);
    const ok = { amount: '5000.00', decision: 'approve', reason: 'Checked' };
    const declineSu = await stepUp('refund_debt_approve', id, { decision: 'decline', reason: 'Checked' });
    expect(await fails(decide(id, 'approve', declineSu, 'Checked'))).toMatch(/step_up_invalid/);
    const wrongWho = await stepUp('refund_debt_approve', id, ok, { who: admin2 });
    expect(await fails(decide(id, 'approve', wrongWho, 'Checked'))).toMatch(/step_up_invalid/);
    const wrongSession = await stepUp('refund_debt_approve', id, ok, { session: 'another-session' });
    expect(await fails(decide(id, 'approve', wrongSession, 'Checked'))).toMatch(/step_up_invalid/);
    const otherTarget = await stepUp('refund_debt_approve', other, ok);
    expect(await fails(decide(id, 'approve', otherTarget, 'Checked'))).toMatch(/step_up_invalid/);
    const stale = await stepUp('refund_debt_approve', id, ok, { verified: '6 minutes' });
    expect(await fails(decide(id, 'approve', stale, 'Checked'))).toMatch(/step_up_stale/);
    const unverified = await stepUp('refund_debt_approve', id, ok, { verified: null });
    expect(await fails(decide(id, 'approve', unverified, 'Checked'))).toMatch(/step_up_stale/);
    const otherAmount = await stepUp('refund_debt_approve', id, { ...ok, amount: '5001.00' });
    expect(await fails(decide(id, 'approve', otherAmount, 'Checked'))).toMatch(/step_up_invalid/);
    expect(await status(id)).toMatchObject({ status: 'awaiting_approval' });
    const good = await stepUp('refund_debt_approve', id, ok);
    expect((await decide(id, 'approve', good, 'Checked')).status).toBe('approved');
    // The same step-up cannot authorize a second decision.
    await q(`UPDATE public.refunds SET status = 'awaiting_approval', approved_at = NULL, approved_by = NULL, decision_step_up_id = NULL WHERE id = $1`, [id]);
    expect(await fails(decide(id, 'approve', good, 'Checked'))).toMatch(/step_up_consumed/);
  });

  it('the approval columns are written only by the decision function: service_role cannot set them', async () => {
    const sh = await shop(); const s = await sale(sh);
    const id = await refund(s, 5000);
    expect(await fails(asService('UPDATE public.refunds SET approved_at = now(), approved_by = $2 WHERE id = $1', [id, admin]))).toMatch(/permission denied/);
    expect(await fails(asService(`INSERT INTO public.refunds (payment_id, business_id, amount, status, gateway, refund_type, initiated_by, approved_at, approved_by, decision_step_up_id)
      VALUES ($1, $2, 1, 'pending', 'paystack', 'partial', $3, now(), $3, gen_random_uuid())`, [s.id, sh, admin]))).toMatch(/permission denied/);
    // The app's own writes still work.
    await asService(`UPDATE public.refunds SET reason = 'x' WHERE id = $1`, [id]);
  });
});

describe('AT-34a figures refused, and taxed refunds', () => {
  it('figures refused (old records): the refund is not held, the reason is recorded', async () => {
    const sh = await shop(); const s = await sale(sh);
    await payout(sh, 'paid', 95400);
    await q(`INSERT INTO public.business_payouts (business_id, period_start, period_end, gross_amount, platform_fee, net_amount, status, currency)
      VALUES ($1, '2026-10-01', '2026-10-07', 1, 0, 1, 'rejected', NULL)`, [sh]);
    const id = await refund(s, 100000);
    expect(await claim(id)).toEqual({ claimed: true, awaiting_approval: false });
    const [a] = await q(`SELECT details->>'reason' AS reason FROM public.admin_audit_logs WHERE entity_id = $1 AND action = 'refund_gate_skipped'`, [id]);
    expect(a.reason).toBe('old_records');
  });

  it('taxed: awaiting_approval is in flight for the tax reservation; a declined taxed refund does not block a later one of the same items', async () => {
    const w = new World(pool); await w.init('gate-taxed');
    const s = await w.pay({ taxed: true, at: day(1, 1) });
    await w.paidPayout('2026-11-02', '2026-11-08', 95000);
    const reserve = (amount: number, selection: unknown) => asService<{ r: Record<string, unknown> }>(
      'SELECT public.reserve_merchant_tax_refund_980($1, $2, $3, $4, $5, $6, $7, $8) AS r',
      [s.id, w.biz, amount, JSON.stringify(selection), randomUUID(), 'test', w.owner, 'business']).then(r => r[0].r);
    const first = await reserve(s.amount, { mode: 'full' });
    const id = first.refund_id as string;
    expect(await claim(id)).toEqual({ claimed: false, awaiting_approval: true });
    expect(await fails(reserve(1000, { mode: 'lines', lines: [{ id: 'item', grossAmount: 100000 }] }))).toMatch(/tax_refund_unresolved/);
    const su = await stepUp('refund_debt_approve', id, { decision: 'decline', reason: 'Not agreed' });
    await decide(id, 'decline', su, 'Not agreed');
    const second = await reserve(s.amount, { mode: 'full' });
    expect(second.refund_id).not.toBe(id);
    expect(second).toMatchObject({ taxable: true, reused: false });
  });
});

describe('AT-34a the settlement effect equals what finishing the refund changes', () => {
  async function check(s: Sale | { id: string; shop: string }, id: string) {
    const [e] = await q('SELECT private.refund_owed_effect($1) AS e', [id]);
    const before = (await figures(s.shop)).owed_now;
    await finish(id);
    const after = (await figures(s.shop)).owed_now;
    return { effect: e.e, change: Math.round((after - before) * 100) / 100 };
  }
  it('part, several parts, the rest, full, waived, provider fee 0', async () => {
    const sh = await shop();
    const a = await sale(sh);
    expect(await check(a, await refund(a, 40000))).toEqual({ effect: -38800, change: -38800 });
    const b = await sale(sh);
    expect(await check(b, await refund(b, 30000))).toEqual({ effect: -29100, change: -29100 });
    expect(await check(b, await refund(b, 30000))).toEqual({ effect: -29100, change: -29100 });
    expect(await check(b, await refund(b, 40000))).toEqual({ effect: -38800, change: -38800 });
    const c = await sale(sh);
    expect(await check(c, await refund(c, 100000))).toEqual({ effect: -97000, change: -97000 });
    const d = await sale(sh, { waived: true });
    expect(await check(d, await refund(d, 40000))).toEqual({ effect: -40000, change: -40000 });
    const e = await sale(sh, { gw: 0 });
    expect(await check(e, await refund(e, 100000))).toEqual({ effect: -97000, change: -97000 });
    const f = await sale(sh, { amount: 3003 });
    for (const amount of [1001, 1001, 1001]) {
      const r = await check(f, await refund(f, amount));
      expect(r.effect).toBe(r.change);
    }
  });

  it('taxed: a part refund and the rest', async () => {
    const w = new World(pool); await w.init('effect-taxed');
    const s = await w.pay({ taxed: true, at: day(1, 1) });
    const reserve = (amount: number, selection: unknown) => asService<{ r: Record<string, unknown> }>(
      'SELECT public.reserve_merchant_tax_refund_980($1, $2, $3, $4, $5, $6, $7, $8) AS r',
      [s.id, w.biz, amount, JSON.stringify(selection), randomUUID(), 'test', w.owner, 'business']).then(r => r[0].r);
    const part = await reserve(40000, { mode: 'lines', lines: [{ id: 'item', grossAmount: 4000000 }] });
    const r1 = await check({ id: s.id, shop: w.biz }, part.refund_id as string);
    expect(r1.effect).toBe(r1.change);
    expect(r1.effect).toBeLessThan(0);
    const rest = await reserve(s.amount - 40000, { mode: 'full' });
    const r2 = await check({ id: s.id, shop: w.biz }, rest.refund_id as string);
    expect(r2.effect).toBe(r2.change);
    expect((await figures(w.biz)).owed_now).toBe(-s.gw);
  });
});

describe('S18 email marks (used by the emails of a later step)', () => {
  const claimMark = (kind: string, refundId: string | null, sh: string) =>
    asService<{ r: Record<string, unknown> }>(`SELECT public.svc_claim_email_mark($1, $2, $3, 'NGN') AS r`, [kind, refundId, sh]).then(r => r[0].r);
  const stamp = (id: string) => asService<{ r: boolean }>('SELECT public.svc_stamp_email_mark($1) AS r', [id]).then(r => r[0].r);

  it('one debt email per refund (W13 and N32 share it), one waiting email per refund, one switch-on email per shop and currency', async () => {
    const sh = await shop(); const s = await sale(sh);
    const id = await refund(s, 5000);
    const w13 = await claimMark('W13', id, sh);
    expect(w13).toMatchObject({ status: 'claimed', kind: 'W13' });
    expect(await claimMark('W13', id, sh)).toMatchObject({ status: 'in_progress', mark_id: w13.mark_id });
    expect(await claimMark('N32', id, sh)).toMatchObject({ status: 'in_progress', kind: 'W13' });
    expect(await stamp(w13.mark_id as string)).toBe(true);
    expect(await stamp(w13.mark_id as string)).toBe(false);
    expect(await claimMark('N32', id, sh)).toMatchObject({ status: 'already_sent', kind: 'W13' });
    expect(await claimMark('N24', id, sh)).toMatchObject({ status: 'claimed', kind: 'N24' });
    const on = await claimMark('switch_on', null, sh);
    expect(on).toMatchObject({ status: 'claimed' });
    expect(await claimMark('switch_on', null, sh)).toMatchObject({ status: 'in_progress', mark_id: on.mark_id });
    expect(await fails(claimMark('switch_on', id, sh))).toMatch(/email_mark_invalid/);
    expect(await fails(claimMark('W13', id, await shop()))).toMatch(/email_mark_invalid/);
  });

  it('two workers claim at once: one sends; a claim unsent for an hour is retried once', async () => {
    const sh = await shop(); const s = await sale(sh);
    const id = await refund(s, 5000);
    const both = await Promise.all([claimMark('N32', id, sh), claimMark('N32', id, sh)]);
    expect(both.map(b => b.status).sort()).toEqual(['claimed', 'in_progress']);
    const mark = both.find(b => b.status === 'claimed')!.mark_id as string;
    await q(`UPDATE public.payout_email_marks SET claimed_at = now() - interval '61 minutes' WHERE id = $1`, [mark]);
    expect(await claimMark('N32', id, sh)).toMatchObject({ status: 'claimed', retry: true, mark_id: mark });
    await q(`UPDATE public.payout_email_marks SET claimed_at = now() - interval '61 minutes' WHERE id = $1`, [mark]);
    expect(await claimMark('N32', id, sh)).toMatchObject({ status: 'in_progress' });
  });
});
