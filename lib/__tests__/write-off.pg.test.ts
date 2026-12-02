/**
 * M573: debt write-offs (real PostgreSQL, every migration replayed with
 * production default privileges: a clone of the catalog oracle's database).
 * Functions are called as service_role through their public.svc_* wrappers,
 * as the app will call them.
 *
 * AT-37a, AT-38a: an admin prepares a write-off up to the shop's debt; only an
 * admin on the Owner approver list approves or declines it; the preparer or
 * an approver may cancel it before a decision. Each step consumes its own
 * step-up inside the function (admin, session, action, target and the
 * decision's own parameters), once, and stores its id; a step-up prepared to
 * decline cannot approve. Approval re-checks the debt under the shop lock and
 * writes one line, never linked to a payout. The Owner may prepare and
 * approve the same write-off; both are recorded (r7 B21). Direct writes of
 * approver rows, write-off rows and free or repeated lines are refused.
 *
 * NG: a paid-out sale of 100,000 (95,400) refunded in full: debt 97,000.
 * Fails, never skips, without a disposable local database.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => ({}) }));
vi.mock('@/lib/admin-audit', () => ({ logAdminAudit: async () => undefined }));
vi.mock('@/lib/admin-mfa-transport', () => ({ verifyTotpOnSingleConnection: async () => { throw new Error('not used'); } }));
import { hashOperationParams } from '@/lib/admin-step-up';
import { hostedGrants } from './fixtures/refund-fix-world';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the write-off tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

pg.types.setTypeParser(1700, Number);
let pool: pg.Pool;
const SESSION = 'session-write-off';
const staff = randomUUID(), ownerAdmin = randomUUID(), other = randomUUID();
const q = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows;

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: url, max: 6 });
  await hostedGrants(pool);
  await q(`ALTER TABLE auth.users DISABLE TRIGGER ALL;
    INSERT INTO auth.users (id) VALUES ('${staff}'), ('${ownerAdmin}'), ('${other}') ON CONFLICT DO NOTHING;
    ALTER TABLE auth.users ENABLE TRIGGER ALL;
    INSERT INTO public.profiles (id, first_name, last_name, email) VALUES ('${staff}', 'Staff', 'Admin', 'wo-${staff}@test.local'),
      ('${ownerAdmin}', 'Owner', 'Admin', 'wo-${ownerAdmin}@test.local'), ('${other}', 'Other', 'Admin', 'wo-${other}@test.local') ON CONFLICT DO NOTHING;`);
});
// The reviewed owner step (not the app) adds the Owner to the approver list (in the tests, so they fail, not skip, before M573).
let approverAdded: Promise<unknown> | null = null;
const addApprover = () => (approverAdded ??= q(`INSERT INTO public.platform_owner_approvers (admin_user_id, added_by) VALUES ($1, 'test owner step')`, [ownerAdmin]));
afterAll(async () => { await pool.end(); });

async function asService<T = Record<string, unknown>>(text: string, values: unknown[] = []): Promise<T[]> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN'); await c.query('SET LOCAL ROLE service_role');
    const { rows } = await c.query(text, values); await c.query('COMMIT'); return rows as T[];
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
const fails = (p: Promise<unknown>) => p.then(() => 'ok', (e: Error) => e.message);

/** A shop that owes 97,000: a paid-out sale refunded in full by an admin. */
async function owingShop(): Promise<string> {
  await addApprover();
  const sh = randomUUID(), pay = randomUUID(), refund = randomUUID();
  await q(`INSERT INTO public.businesses (id, owner_id, name, slug, address, city, phone, status, subscription_tier, country_code, payout_mode)
    VALUES ($1::uuid, $2, 'Write-off shop', 'wo-' || $1::text, '1 St', 'Lagos', '+2348000000573', 'active', 'free', 'NG', 'platform_managed')`, [sh, staff]);
  await sale(sh, pay, '2026-11-03T10:00:00Z');
  await q(`INSERT INTO public.business_payouts (business_id, period_start, period_end, covered_from, covered_to, gross_amount, platform_fee, net_amount, status, currency)
    VALUES ($1, '2026-11-02', '2026-11-08', '2026-11-02T00:00:00Z', '2026-11-09T00:00:00Z', 95400, 0, 95400, 'paid', 'NGN')`, [sh]);
  await q(`INSERT INTO public.refunds (id, payment_id, business_id, amount, status, gateway, refund_type, initiated_by, initiated_by_role, dispatched_at, gateway_refund_reference)
    VALUES ($1::uuid, $2, $3, 100000, 'provider_success_unfinalized', 'paystack', 'full', $4, 'admin', now(), 'rf-' || $1::text)`, [refund, pay, sh, staff]);
  await asService('SELECT public.finalize_refund_execution($1)', [refund]);
  expect(await owed(sh)).toBe(-97000);
  return sh;
}
async function sale(sh: string, id = randomUUID(), at = '2026-11-10T10:00:00Z') {
  await q(`INSERT INTO public.payments (id, business_id, amount, currency, gateway, gateway_reference, status, paid_at, created_at, gateway_fee)
    VALUES ($1::uuid, $2, 100000, 'NGN', 'paystack', 'wo-' || $1::text, 'success', $3, $3, 1600)`, [id, sh, at]);
  await q(`INSERT INTO public.platform_fees (business_id, payment_id, is_direct_transfer, transaction_amount, fee_percentage, fee_flat, fee_total, gateway_fee, waived, tier, created_at)
    VALUES ($1, $2, false, 100000, 3, 0, 3000, 1600, false, 'free', $3)`, [sh, id, at]);
}
const owed = async (sh: string) => (await asService<{ r: Record<string, number> }>(`SELECT public.svc_payout_figures($1, 'NGN') AS r`, [sh]))[0].r.owed_now;

async function stepUp(who: string, action: string, target: string, params: Record<string, unknown>): Promise<string> {
  const [s] = await q(`INSERT INTO public.admin_step_up_authorizations (admin_user_id, session_id, action_type, target_id, params_hash, verified_at, expires_at)
    VALUES ($1, $2, $3, $4, $5, now(), now() + interval '5 minutes') RETURNING id`, [who, SESSION, action, target, hashOperationParams(params)]);
  return s.id;
}
const amt = (n: number) => n.toFixed(2);
async function prepare(sh: string, amount: number, who = staff, reason = 'Shop closed; no later sales expected', su?: string) {
  su ??= await stepUp(who, 'debt_writeoff_prepare', sh, { amount: amt(amount), currency: 'NGN', decision: 'prepare', reason });
  return (await asService<{ r: Record<string, unknown> }>('SELECT public.svc_prepare_debt_write_off($1, $2, $3, $4, $5, $6, $7) AS r',
    [sh, 'NGN', amount, reason, who, SESSION, su]))[0].r;
}
const decideCall = (id: string, decision: string, who: string, su: string, reason: string | null = null) =>
  asService<{ r: Record<string, unknown> }>('SELECT public.svc_decide_debt_write_off($1, $2, $3, $4, $5, $6) AS r', [id, decision, who, SESSION, su, reason]).then(r => r[0].r);
async function approve(id: string, who = ownerAdmin) {
  const [w] = await q('SELECT amount FROM public.debt_write_offs WHERE id = $1', [id]);
  return decideCall(id, 'approve', who, await stepUp(who, 'debt_writeoff_approve', id, { amount: amt(Number(w.amount)), decision: 'approve' }));
}
const writeOff = async (id: string) => (await q(`SELECT state, prepared_by, decided_by, prepare_step_up_id, decision_step_up_id, decision_reason
  FROM public.debt_write_offs WHERE id = $1`, [id]))[0];
const lines = async (id: string) => (await q('SELECT amount, applied_to_payout_id, payment_id FROM public.payout_adjustments WHERE write_off_id = $1', [id]));

describe('AT-37a prepare and approve', () => {
  it('prepare up to the debt, approved by an Owner approver: one line raises owed now; the next sale is paid in full', async () => {
    const sh = await owingShop();
    const p = await prepare(sh, 97000);
    expect(p).toMatchObject({ state: 'prepared', debt: 97000 });
    const id = p.write_off_id as string;
    expect(await owed(sh)).toBe(-97000); // nothing happens until approval
    expect(await approve(id)).toEqual({ write_off_id: id, state: 'approved' });
    expect(await lines(id)).toEqual([{ amount: 97000, applied_to_payout_id: null, payment_id: null }]);
    expect(await owed(sh)).toBe(0);
    await sale(sh, randomUUID(), '2026-11-17T10:00:00Z');
    expect(await owed(sh)).toBe(95400);
    expect(await writeOff(id)).toMatchObject({ state: 'approved', prepared_by: staff, decided_by: ownerAdmin });
    expect((await q(`SELECT count(*)::int AS n FROM public.admin_audit_logs WHERE entity_id = $1
      AND action IN ('debt_write_off_prepared', 'debt_write_off_approved')`, [id]))[0].n).toBe(2);
  });

  it('prepare is refused above the debt, at zero, with more than two decimals, or without a reason', async () => {
    const sh = await owingShop();
    expect(await fails(prepare(sh, 97000.01))).toMatch(/more_than_debt/);
    expect(await fails(prepare(sh, 0))).toMatch(/invalid_amount/);
    expect(await fails(prepare(sh, 1.005))).toMatch(/invalid_amount/);
    expect(await fails(prepare(sh, 100, staff, '  '))).toMatch(/reason_required/);
  });

  it('only realized debt can be written off: a refund still unfinished or waiting, or withheld money, is left out', async () => {
    const sh = await owingShop();
    // A second paid-out sale with a refund still pending at the provider: the debt view says 194,000, realized is 97,000.
    const pay = randomUUID();
    await sale(sh, pay, '2026-11-10T10:00:00Z');
    await q(`INSERT INTO public.business_payouts (business_id, period_start, period_end, covered_from, covered_to, gross_amount, platform_fee, net_amount, status, currency)
      VALUES ($1, '2026-11-09', '2026-11-15', '2026-11-09T00:00:00Z', '2026-11-16T00:00:00Z', 95400, 0, 95400, 'paid', 'NGN')`, [sh]);
    await q(`INSERT INTO public.refunds (payment_id, business_id, amount, status, gateway, refund_type, initiated_by, initiated_by_role, dispatched_at)
      VALUES ($1, $2, 100000, 'provider_pending', 'paystack', 'full', $3, 'admin', now())`, [pay, sh, staff]);
    const f = (await asService<{ r: Record<string, number> }>(`SELECT public.svc_payout_figures($1, 'NGN') AS r`, [sh]))[0].r;
    expect({ owed: f.owed_now, debt_view: f.debt_view }).toEqual({ owed: -197000, debt_view: -194000 });
    expect(await fails(prepare(sh, 97000.01))).toMatch(/more_than_debt/);
    const id = (await prepare(sh, 97000)).write_off_id as string;
    // Withheld money is not debt either: withholding a later payout does not let more be written off.
    const sh2 = await owingShop();
    await sale(sh2, randomUUID(), '2026-11-24T10:00:00Z');
    const [p] = await q(`INSERT INTO public.business_payouts (business_id, period_start, period_end, covered_from, covered_to, gross_amount, platform_fee, net_amount, status, currency)
      VALUES ($1, '2026-11-23', '2026-11-29', '2026-11-23T00:00:00Z', '2026-11-30T00:00:00Z', 95400, 0, 95400, 'pending', 'NGN') RETURNING id`, [sh2]);
    await asService('SELECT public.svc_reject_payout_choice($1, $2, true, $3)', [p.id, 'Fraud check', staff]);
    expect(await owed(sh2)).toBe(-97000); // 95,400 of it is withheld money, not debt
    expect(await fails(prepare(sh2, 1600.01))).toMatch(/more_than_debt/);
    expect((await prepare(sh2, 1600)).state).toBe('prepared');
    void id;
  });

  it('refused while the shop has an open payout (pending, held or approved with no method), at prepare and at approval', async () => {
    const sh = await owingShop();
    const open = async (from: string) => (await q(`INSERT INTO public.business_payouts (business_id, period_start, period_end, covered_from, covered_to, gross_amount, platform_fee, net_amount, status, currency)
      VALUES ($1, $2::date, $2::date + 6, $2::timestamptz, ($2::date + 7)::timestamptz, 1, 0, 1, 'held', 'NGN') RETURNING id`, [sh, from]))[0].id as string;
    const p = await open('2026-11-16');
    expect(await fails(prepare(sh, 1000))).toMatch(/open_payout/);
    await q(`UPDATE public.business_payouts SET status = 'rejected' WHERE id = $1`, [p]);
    const id = (await prepare(sh, 1000)).write_off_id as string;
    await open('2026-11-23');
    expect(await fails(approve(id))).toMatch(/open_payout/);
    expect(await lines(id)).toEqual([]);
  });

  it('only an admin on the Owner approver list approves or declines', async () => {
    const sh = await owingShop();
    const id = (await prepare(sh, 1000)).write_off_id as string;
    expect(await fails(approve(id, staff))).toMatch(/not_an_approver/);
    expect(await fails(decideCall(id, 'decline', other, await stepUp(other, 'debt_writeoff_approve', id, { decision: 'decline', reason: 'No' }), 'No')))
      .toMatch(/not_an_approver/);
    expect(await writeOff(id)).toMatchObject({ state: 'prepared' });
  });

  it('approval re-checks the debt: smaller now, refused and its step-up not used', async () => {
    const sh = await owingShop();
    const id = (await prepare(sh, 97000)).write_off_id as string;
    await sale(sh); // debt now 1,600
    const su = await stepUp(ownerAdmin, 'debt_writeoff_approve', id, { amount: '97000.00', decision: 'approve' });
    expect(await fails(decideCall(id, 'approve', ownerAdmin, su))).toMatch(/debt_smaller/);
    expect((await q('SELECT consumed_at FROM public.admin_step_up_authorizations WHERE id = $1', [su]))[0].consumed_at).toBeNull();
    expect(await lines(id)).toEqual([]);
  });

  it('the Owner may prepare and approve the same write-off; both are recorded', async () => {
    const sh = await owingShop();
    const id = (await prepare(sh, 500, ownerAdmin)).write_off_id as string;
    expect((await approve(id, ownerAdmin)).state).toBe('approved');
    const w = await writeOff(id);
    expect(w).toMatchObject({ prepared_by: ownerAdmin, decided_by: ownerAdmin });
    expect(w.prepare_step_up_id).not.toBe(w.decision_step_up_id);
  });
});

describe('AT-37a decline, cancel and step-ups', () => {
  it('decline: no line; a step-up prepared to decline cannot approve', async () => {
    const sh = await owingShop();
    const id = (await prepare(sh, 1000)).write_off_id as string;
    const declineSu = await stepUp(ownerAdmin, 'debt_writeoff_approve', id, { decision: 'decline', reason: 'Shop is still trading' });
    expect(await fails(decideCall(id, 'approve', ownerAdmin, declineSu))).toMatch(/step_up_invalid/);
    expect(await decideCall(id, 'decline', ownerAdmin, declineSu, 'Shop is still trading')).toMatchObject({ state: 'declined' });
    expect(await writeOff(id)).toMatchObject({ state: 'declined', decision_reason: 'Shop is still trading', decision_step_up_id: declineSu });
    expect(await lines(id)).toEqual([]);
    expect(await fails(approve(id))).toMatch(/already_decided/);
  });

  it('cancel: by the preparer or an approver, not by another admin; a decided write-off cannot be cancelled', async () => {
    const sh = await owingShop();
    const a = (await prepare(sh, 1000)).write_off_id as string;
    expect(await fails(decideCall(a, 'cancel', other, await stepUp(other, 'debt_writeoff_prepare', a, { decision: 'cancel' })))).toMatch(/not_preparer/);
    expect(await decideCall(a, 'cancel', staff, await stepUp(staff, 'debt_writeoff_prepare', a, { decision: 'cancel' }))).toMatchObject({ state: 'cancelled' });
    const b = (await prepare(sh, 1000)).write_off_id as string;
    expect(await decideCall(b, 'cancel', ownerAdmin, await stepUp(ownerAdmin, 'debt_writeoff_prepare', b, { decision: 'cancel' }))).toMatchObject({ state: 'cancelled' });
    expect(await fails(decideCall(b, 'cancel', staff, await stepUp(staff, 'debt_writeoff_prepare', b, { decision: 'cancel' })))).toMatch(/already_decided/);
  });

  it('each step-up is used once, bound to its target and parameters', async () => {
    const sh = await owingShop();
    const reason = 'Shop closed';
    const su = await stepUp(staff, 'debt_writeoff_prepare', sh, { amount: '1000.00', currency: 'NGN', decision: 'prepare', reason });
    await prepare(sh, 1000, staff, reason, su);
    expect(await fails(prepare(sh, 1000, staff, reason, su))).toMatch(/step_up_consumed/);
    const otherAmount = await stepUp(staff, 'debt_writeoff_prepare', sh, { amount: '999.00', currency: 'NGN', decision: 'prepare', reason });
    expect(await fails(prepare(sh, 1000, staff, reason, otherAmount))).toMatch(/step_up_invalid/);
    const approveSu = await stepUp(staff, 'debt_writeoff_approve', sh, { amount: '1000.00', currency: 'NGN', decision: 'prepare', reason });
    expect(await fails(prepare(sh, 1000, staff, reason, approveSu))).toMatch(/step_up_invalid/);
  });
});

describe('AT-38a no write outside the functions', () => {
  it('service_role cannot write approvers, write-offs, email marks or lines directly', async () => {
    const sh = await owingShop();
    const id = (await prepare(sh, 1000)).write_off_id as string;
    expect(await fails(asService(`INSERT INTO public.platform_owner_approvers (admin_user_id, added_by) VALUES ($1, 'app')`, [staff]))).toMatch(/permission denied/);
    expect(await fails(asService(`UPDATE public.debt_write_offs SET state = 'approved' WHERE id = $1`, [id]))).toMatch(/permission denied/);
    expect(await fails(asService(`INSERT INTO public.debt_write_offs (business_id, currency, amount, reason, state, prepared_by, prepare_step_up_id)
      VALUES ($1, 'NGN', 1, 'x', 'approved', $2, gen_random_uuid())`, [sh, staff]))).toMatch(/permission denied/);
    expect(await fails(asService(`INSERT INTO public.payout_email_marks (kind, business_id, currency) VALUES ('switch_on', $1, 'NGN')`, [sh]))).toMatch(/permission denied/);
    expect(await fails(asService(`INSERT INTO public.payout_adjustments (business_id, amount, reason, currency, write_off_id) VALUES ($1, 1000, 'x', 'NGN', $2)`, [sh, id])))
      .toMatch(/permission denied/);
  });

  it('even as the database owner: a line for a write-off not approved, of another amount, a second line, a linked line or a changed line is refused', async () => {
    const sh = await owingShop();
    const id = (await prepare(sh, 1000)).write_off_id as string;
    const insert = (amount: number, extra = '') => q(`INSERT INTO public.payout_adjustments (business_id, amount, reason, currency, write_off_id${extra ? ', payment_id' : ''})
      VALUES ($1, $2, 'x', 'NGN', $3${extra ? ', ' + extra : ''})`, [sh, amount, id]);
    expect(await fails(insert(1000))).toMatch(/write_off_line_mismatch/);
    await approve(id);
    expect(await fails(insert(1000))).toMatch(/duplicate key|write_off_id_key/);
    const id2 = (await prepare(sh, 500)).write_off_id as string;
    await q(`UPDATE public.debt_write_offs SET state = 'approved', decided_by = $2, decided_at = now(), decision_step_up_id = gen_random_uuid() WHERE id = $1`, [id2, ownerAdmin]);
    expect(await fails(q(`INSERT INTO public.payout_adjustments (business_id, amount, reason, currency, write_off_id) VALUES ($1, 499, 'x', 'NGN', $2)`, [sh, id2])))
      .toMatch(/write_off_line_mismatch/);
    expect(await fails(q(`INSERT INTO public.payout_adjustments (business_id, amount, reason, currency, write_off_id, payout_id)
      VALUES ($1, 500, 'x', 'NGN', $2, (SELECT id FROM public.business_payouts WHERE business_id = $1 LIMIT 1))`, [sh, id2]))).toMatch(/one_source_573/);
    const [line] = await q('SELECT id FROM public.payout_adjustments WHERE write_off_id = $1', [id]);
    expect(await fails(q('UPDATE public.payout_adjustments SET amount = 2000 WHERE id = $1', [line.id]))).toMatch(/identity/);
    const [p] = await q(`SELECT id FROM public.business_payouts WHERE business_id = $1 LIMIT 1`, [sh]);
    expect(await fails(q('UPDATE public.payout_adjustments SET applied_to_payout_id = $2 WHERE id = $1', [line.id, p.id]))).toMatch(/write_off_adjustment_unlinked_573/);
  });
});
