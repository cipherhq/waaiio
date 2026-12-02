/**
 * M573: money withheld at rejection (real PostgreSQL, every migration
 * replayed with production default privileges: a clone of the catalog
 * oracle's database). Functions are called as service_role through their
 * public.svc_* wrappers, as the app will call them.
 *
 * AT-35a: a payout rejected with "withhold" is left out of what the shop is
 * owed (now and at week end) until an admin releases it; a withheld rejection
 * on its own does not mark the next payout, while released money goes into
 * the next payout, created held ("did not go through"), as money rejected to
 * pay later already does; release consumes its step-up once, bound to the
 * amount, and is refused for a payout that is not withheld; the withheld and
 * released columns are written only by these functions.
 *
 * NG sale 100,000: Waaiio 3% = 3,000, Paystack 1,600, merchant 95,400.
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
if (!url) throw new Error('TEST_DATABASE_URL is required for the withheld payout tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

pg.types.setTypeParser(1700, Number);
let pool: pg.Pool;
const SESSION = 'session-withheld';
const admin = randomUUID();
const q = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows;

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: url, max: 6 });
  await hostedGrants(pool);
  await q(`ALTER TABLE auth.users DISABLE TRIGGER ALL;
    INSERT INTO auth.users (id) VALUES ('${admin}') ON CONFLICT DO NOTHING;
    ALTER TABLE auth.users ENABLE TRIGGER ALL;
    INSERT INTO public.profiles (id, first_name, last_name, email) VALUES ('${admin}', 'Withheld', 'Admin', 'withheld-${admin}@test.local') ON CONFLICT DO NOTHING;`);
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
const WEEK = { 1: '2026-11-02', 2: '2026-11-09', 3: '2026-11-16', 4: '2026-11-23' } as const;
type W = keyof typeof WEEK;
const start = (w: W) => WEEK[w] + 'T00:00:00Z';
const end = (w: W) => new Date(Date.parse(start(w)) + 7 * 86400000).toISOString();

async function shop(): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO public.businesses (id, owner_id, name, slug, address, city, phone, status, subscription_tier, country_code, payout_mode)
    VALUES ($1::uuid, $2, 'Withheld shop', 'withheld-' || $1::text, '1 St', 'Lagos', '+2348000000573', 'active', 'free', 'NG', 'platform_managed')`, [id, admin]);
  return id;
}
async function sale(sh: string, week: W) {
  const id = randomUUID(), at = WEEK[week] + 'T10:00:00Z';
  await q(`INSERT INTO public.payments (id, business_id, amount, currency, gateway, gateway_reference, status, paid_at, created_at, gateway_fee)
    VALUES ($1::uuid, $2, 100000, 'NGN', 'paystack', 'wh-' || $1::text, 'success', $3, $3, 1600)`, [id, sh, at]);
  await q(`INSERT INTO public.platform_fees (business_id, payment_id, is_direct_transfer, transaction_amount, fee_percentage, fee_flat, fee_total, gateway_fee, waived, tier, created_at)
    VALUES ($1, $2, false, 100000, 3, 0, 3000, 1600, false, 'free', $3)`, [sh, id, at]);
}
const create = async (sh: string, week: W) =>
  (await asService<{ r: Record<string, unknown> }>('SELECT public.svc_create_payout($1) AS r', [JSON.stringify({
    business_id: sh, currency: 'NGN', period_start: WEEK[week], period_end: end(week).slice(0, 10),
    covered_from: start(week), covered_to: end(week), status: 'pending', flags: [] })]))[0].r;
const figures = async (sh: string) => (await asService<{ r: Record<string, number> }>(`SELECT public.svc_payout_figures($1, 'NGN') AS r`, [sh]))[0].r;
const reject = (payout: string, withhold: boolean, who: string | null = admin) =>
  asService<{ r: Record<string, unknown> }>('SELECT public.svc_reject_payout_choice($1, $2, $3, $4) AS r', [payout, 'Checking a fraud report', withhold, who]).then(r => r[0].r);
async function stepUp(target: string, params: Record<string, unknown>): Promise<string> {
  const [s] = await q(`INSERT INTO public.admin_step_up_authorizations (admin_user_id, session_id, action_type, target_id, params_hash, verified_at, expires_at)
    VALUES ($1, $2, 'payout_release_withheld', $3, $4, now(), now() + interval '5 minutes') RETURNING id`, [admin, SESSION, target, hashOperationParams(params)]);
  return s.id;
}
const release = (payout: string, su: string) =>
  asService<{ r: Record<string, unknown> }>('SELECT public.svc_release_withheld_payout($1, $2, $3, $4) AS r', [payout, admin, SESSION, su]).then(r => r[0].r);
const row = async (id: string) => (await q(`SELECT status, net_amount, hold_reason, withheld_by, withheld_at IS NOT NULL AS withheld,
  released_at IS NOT NULL AS released FROM public.business_payouts WHERE id = $1`, [id]))[0];

describe('AT-35a withheld money', () => {
  it('withheld is left out until released; the next payout is not marked; released money goes into the next payout, held', async () => {
    const sh = await shop();
    await sale(sh, 1);
    const first = await create(sh, 1);
    expect(first).toMatchObject({ status: 'held', hold_reason: 'first_payout_new_sum', net_amount: 95400 });
    expect(await reject(first.payout_id as string, true)).toMatchObject({ withheld: true });
    expect(await row(first.payout_id as string)).toMatchObject({ status: 'rejected', withheld: true, withheld_by: admin, released: false });
    expect(await figures(sh)).toMatchObject({ owed_now: 0, withheld: 95400 });

    await sale(sh, 2);
    const second = await create(sh, 2);
    expect(second).toMatchObject({ status: 'pending', hold_reason: null, net_amount: 95400 });

    const su = await stepUp(first.payout_id as string, { amount: '95400.00' });
    expect(await release(first.payout_id as string, su)).toEqual({ status: 'released', amount: 95400 });
    expect(await figures(sh)).toMatchObject({ owed_now: 95400, withheld: 0 });
    await sale(sh, 3);
    expect(await create(sh, 3)).toMatchObject({ status: 'held', hold_reason: 'payout_did_not_go_through', net_amount: 190800 });
    expect((await q(`SELECT count(*)::int AS n FROM public.admin_audit_logs WHERE entity_id = $1 AND action IN ('payout_withheld', 'payout_withheld_released')`,
      [first.payout_id]))[0].n).toBe(2);
  });

  it('withheld money is left out of owed at week end for a later payout too', async () => {
    const sh = await shop();
    await sale(sh, 1);
    const first = await create(sh, 1);
    await reject(first.payout_id as string, true);
    await sale(sh, 2);
    const second = await create(sh, 2);
    const f = (await asService<{ r: Record<string, number> }>(`SELECT public.svc_payout_figures($1, 'NGN', $2) AS r`, [sh, second.payout_id]))[0].r;
    expect(f).toMatchObject({ owed_at_week_end: 95400, payable: 95400 });
  });

  it('pay later (as today): not withheld, the money is owed again and the next payout is held', async () => {
    const sh = await shop();
    await sale(sh, 1);
    const first = await create(sh, 1);
    expect(await reject(first.payout_id as string, false, null)).toMatchObject({ withheld: false });
    expect(await row(first.payout_id as string)).toMatchObject({ status: 'rejected', withheld: false });
    expect(await figures(sh)).toMatchObject({ owed_now: 95400, withheld: 0 });
    await sale(sh, 2);
    expect(await create(sh, 2)).toMatchObject({ status: 'held', hold_reason: 'payout_did_not_go_through', net_amount: 190800 });
  });

  it('the choice and the admin are required; the 2-argument reject still only pays later', async () => {
    const sh = await shop();
    await sale(sh, 1);
    const p = (await create(sh, 1)).payout_id as string;
    expect(await fails(asService('SELECT public.svc_reject_payout_choice($1, $2, NULL, $3)', [p, 'x', admin]))).toMatch(/reject_choice_required/);
    expect(await fails(reject(p, true, null))).toMatch(/reject_admin_required/);
    await asService('SELECT * FROM public.reject_payout_and_release_adjustments($1, $2)', [p, 'Wrong account']);
    expect(await row(p)).toMatchObject({ status: 'rejected', withheld: false });
  });

  it('release: one step-up bound to the amount, used once; refused when not withheld or already released', async () => {
    const sh = await shop();
    await sale(sh, 1);
    const p = (await create(sh, 1)).payout_id as string;
    const early = await stepUp(p, { amount: '95400.00' });
    expect(await fails(release(p, early))).toMatch(/not_withheld/);
    await reject(p, true);
    const wrong = await stepUp(p, { amount: '95000.00' });
    expect(await fails(release(p, wrong))).toMatch(/step_up_invalid/);
    expect((await q('SELECT consumed_at FROM public.admin_step_up_authorizations WHERE id = $1', [early]))[0].consumed_at).toBeNull();
    expect((await release(p, early)).status).toBe('released');
    expect(await fails(release(p, early))).toMatch(/not_withheld/);
    await q('UPDATE public.business_payouts SET released_at = NULL, released_by = NULL WHERE id = $1', [p]);
    expect(await fails(release(p, early))).toMatch(/step_up_consumed/);
  });

  it('the withheld and released columns are written only by these functions; withheld only on a rejected payout', async () => {
    const sh = await shop();
    await sale(sh, 1);
    const p = (await create(sh, 1)).payout_id as string;
    for (const set of ['withheld_at = now()', `withheld_by = '${admin}'`, 'released_at = now()', `released_by = '${admin}'`]) {
      expect(await fails(asService(`UPDATE public.business_payouts SET ${set} WHERE id = $1`, [p]))).toMatch(/permission denied/);
    }
    await reject(p, true);
    expect(await fails(q(`UPDATE public.business_payouts SET status = 'pending' WHERE id = $1`, [p]))).toMatch(/payout_withheld_573/);
  });
});
