/**
 * M631: Waaiio Delivery — rider payments made by hand (bank transfer outside Waaiio), recorded by one staff member and
 * confirmed by a different one with a step-up (Owner 2026-12-15).
 *
 * Real PostgreSQL, every migration replayed (a clone of the catalog oracle's database). M631 is applied again in
 * beforeAll: a re-run changes nothing. Riders, bank accounts and pool jobs are stored rows (as in the M624 suite);
 * earnings are inserted into rider_earnings as wdj_earn does, so M624's payout trigger runs as in production. Every
 * manual-payment action goes through the public.svc_wdmp_* wrappers as service_role with a real step-up row.
 *
 *   catalog      tables deny-all, service_role reads only, wrappers service_role only, facts frozen
 *   record       exact amount (no over/under), own rider only, open transfer / hold / already paid refused
 *   confirm      a different person, re-checked under the lock, closes M624 payouts as paid_manually
 *   automatic    a closed payout is never sent, due, checked or reopened by M624
 *   reversal     recorded and confirmed by two people; payouts owed again but never sent automatically
 *   races        parallel records of one earning, parallel confirms: one wins
 *   MY PAY       only the rider's own confirmed, not reversed payments
 *   rollback     refused while manual payment records exist
 * Fails, never skips, without its disposable local database.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stableStringify } from '@/lib/admin-step-up';
import { payoutStepUpParams, topUpDecideStepUpParams, topUpRecordStepUpParams } from '@/lib/waaiio-delivery/payouts/step-up';
import {
  manualPayDecideStepUpParams, manualPayRecordStepUpParams, manualPayReverseStepUpParams,
} from '@/lib/waaiio-delivery/payouts/manual-step-up';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the M631 tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const read = (f: string) => readFileSync(join(process.cwd(), f), 'utf8');
const MIGRATION = read('supabase/migrations/631_waaiio_delivery_manual_rider_payments.sql');
const ROLLBACK = read('docs/ops/631-waaiio-delivery-manual-rider-payments-rollback.sql');
pg.types.setTypeParser(1700, Number);
pg.types.setTypeParser(20, Number);
pg.types.setTypeParser(1082, (v: string) => v); // dates stay YYYY-MM-DD
let pool: pg.Pool;
type Row = Record<string, any>;
const q = async <T = Row>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];
const one = async (sql: string, args: unknown[] = []) => (await q(sql, args))[0];

async function asRole<T = Row>(role: 'service_role' | 'authenticated' | 'anon', sql: string, args: unknown[] = []): Promise<T[]> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SET LOCAL ROLE ${role}`);
    const { rows } = await c.query(sql, args);
    await c.query('COMMIT');
    return rows as T[];
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
const svc = async (fn: string, args: unknown[]) =>
  (await asRole<{ r: any }>('service_role', `SELECT public.${fn}(${args.map((_, i) => `$${i + 1}`).join(', ')}) AS r`, args))[0].r;
async function replica(sql: string, args: unknown[] = []) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SET LOCAL session_replication_role = replica`);
    const { rows } = await c.query(sql, args);
    await c.query('COMMIT');
    return rows;
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}

const ADMIN = randomUUID(), FINANCE = randomUUID(), THIRD = randomUUID();
const SESSION = 'sess-631';
const BIG = 10_000_000_000;
let LAGOS = '';
const phone = () => `23482${String(10_000_000 + Math.floor(Math.random() * 89_999_999)).slice(0, 8)}`;
const alnum = () => randomUUID().replace(/-/g, '').slice(0, 12);
const bankRef = () => `TRF-${alnum()}`;
const lagosToday = () => new Date(Date.now() + 3600_000).toISOString().slice(0, 10);

async function stepUp(action: string, target: string, params: Record<string, unknown>, admin: string): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO admin_step_up_authorizations (id, admin_user_id, session_id, action_type, target_id, params_hash, verified_at)
    VALUES ($1, $2, $3, $4, $5, $6, now())`,
  [id, admin, SESSION, action, target, createHash('sha256').update(stableStringify(params), 'utf8').digest('hex')]);
  return id;
}
const setting = (key: string, value: unknown) =>
  q(`UPDATE public.delivery_operational_settings SET value = $2::jsonb WHERE key = $1`, [key, JSON.stringify(value)]);

async function rider() {
  const id = randomUUID(), app = randomUUID(), p = phone(), account = randomUUID();
  await replica(`INSERT INTO public.riders (id, phone) VALUES ($1, $2)`, [id, p]);
  await replica(`INSERT INTO public.rider_applications (id, rider_id, channel, status, full_name, city_id)
    VALUES ($1, $2, 'whatsapp', 'approved', 'Ada Obi', $3)`, [app, id, LAGOS]);
  await replica(`INSERT INTO public.rider_pool_members (rider_id, status, city_id, approved_application_id) VALUES ($1, 'approved', $2, $3)`,
    [id, LAGOS, app]);
  await replica(`INSERT INTO public.rider_payout_accounts (id, rider_id, application_id, purpose, bank_code, bank_name, account_last4,
      account_hmac, resolved_name, name_match, recipient_code, status)
    VALUES ($1, $2, $3, 'signup', '058', 'GTBank', $4, $5, 'Ada Obi', 'pass', $6, 'active')`,
  [account, id, app, String(1000 + Math.floor(Math.random() * 8999)), createHash('sha256').update(account).digest('hex'), `RCP_${alnum()}`]);
  return { id, phone: p };
}

/** A delivered pool job and its earning, inserted as wdj_earn does; M624's trigger makes the payout. */
async function earn(r: { id: string }, amount = 350000) {
  const jobId = randomUUID();
  await replica(`INSERT INTO public.delivery_jobs (id, business_id, order_id, source, status) VALUES ($1, $2, $3, 'pool_order', 'delivered')`,
    [jobId, randomUUID(), randomUUID()]);
  const e = await one(`INSERT INTO public.rider_earnings (rider_id, job_id, amount_minor, currency, kind) VALUES ($1, $2, $3, 'NGN', 'job')
    RETURNING id`, [r.id, jobId, amount]);
  const p = await one(`SELECT id FROM public.rider_payouts WHERE earning_id = $1`, [e.id]);
  return { jobId, earningId: e.id as string, payoutId: p.id as string };
}
async function correct(r: { id: string }, e: { jobId: string; earningId: string }, amount: number) {
  const row = await one(`INSERT INTO public.rider_earnings (rider_id, job_id, amount_minor, currency, kind, corrects_earning_id,
    idempotency_key, reason, created_by, step_up_id) VALUES ($1, $2, $3, 'NGN', 'adjustment', $4, $5, 'Correction for this delivery job', $6, $7)
    RETURNING id`, [r.id, e.jobId, amount, e.earningId, `adj-${alnum()}`, THIRD, randomUUID()]);
  return row.id as string;
}

const payout = (id: string) => one(`SELECT * FROM public.rider_payouts WHERE id = $1`, [id]);
const payment = (id: string) => one(`SELECT * FROM public.rider_manual_payments WHERE id = $1`, [id]);
const unpaid = async (riderId: string) => (await svc('svc_wdmp_rider', [riderId])).earnings as Row[];
const unpaidOf = async (riderId: string, earningId: string) => (await unpaid(riderId)).find(x => x.earning_id === earningId)!;

async function record(riderId: string, earningIds: string[], amountMinor: number,
  o: { who?: string; ref?: string; paidOn?: string; note?: string; overReason?: string } = {}) {
  const who = o.who ?? ADMIN, ref = o.ref ?? bankRef(), paidOn = o.paidOn ?? lagosToday(), note = o.note ?? '', overReason = o.overReason ?? '';
  const params = manualPayRecordStepUpParams({ riderId, earningIds, amountMinor, bankReference: ref, paidOn, note, overReason });
  return svc('svc_wdmp_record', [who, SESSION, await stepUp('delivery_desk_action', riderId, params, who), riderId, earningIds,
    amountMinor, ref, paidOn, note, overReason]);
}
/** The step-up carries the extra amount the deciding staff member was shown; by default the one stored. */
async function decide(paymentId: string, action: 'confirm' | 'cancel', who = FINANCE, note = action === 'cancel' ? 'Typed the wrong amount' : '',
  shownOverMinor?: number) {
  const over = shownOverMinor ?? Number((await one(`SELECT over_minor FROM public.rider_manual_payments WHERE id = $1`, [paymentId]))?.over_minor ?? 0);
  return svc('svc_wdmp_decide', [who, SESSION, await stepUp('delivery_desk_action', paymentId,
    manualPayDecideStepUpParams(action, paymentId, note, over), who), paymentId, action, note]);
}
async function reverse(paymentId: string, who = ADMIN, note = 'Recorded against the wrong rider') {
  return svc('svc_wdmp_reverse', [who, SESSION, await stepUp('delivery_desk_action', paymentId,
    manualPayReverseStepUpParams(paymentId, note), who), paymentId, note]);
}
async function topUp(amount: number) {
  const ref = `BANK-${alnum()}`;
  const rec = await svc('svc_wdp_top_up', [ADMIN, SESSION, await stepUp('delivery_desk_action', 'float',
    topUpRecordStepUpParams(amount, ref, 'Moved to the rider payout account'), ADMIN), 'record', null, amount, ref, 'Moved to the rider payout account']);
  await svc('svc_wdp_top_up', [FINANCE, SESSION, await stepUp('delivery_desk_action', rec.top_up_id,
    topUpDecideStepUpParams('approve', rec.top_up_id, 'Seen in the bank'), FINANCE), 'approve', rec.top_up_id, null, null, 'Seen in the bank']);
}
const evaluate = (id: string) => svc('svc_wdp_evaluate', [id, BIG]);
const due = async () => (await asRole('service_role', `SELECT * FROM public.svc_wdp_due(1000)`)).map(x => Object.values(x)[0]);

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: url, max: 12 });
  await q(MIGRATION);
  await q(MIGRATION); // a re-run changes nothing
  await q(`INSERT INTO auth.users (id, email, raw_app_meta_data) VALUES ($1, 'a631@test.example', '{"role":"admin"}'),
    ($2, 'b631@test.example', '{"role":"finance"}'), ($3, 'c631@test.example', '{"role":"admin"}') ON CONFLICT (id) DO NOTHING`,
  [ADMIN, FINANCE, THIRD]);
  await q(`INSERT INTO public.profiles (id, email) VALUES ($1, 'a631@test.example'), ($2, 'b631@test.example'), ($3, 'c631@test.example')
    ON CONFLICT (id) DO NOTHING`, [ADMIN, FINANCE, THIRD]);
  LAGOS = (await one(`UPDATE public.delivery_cities SET active = true, centre_lat = 6.5244, centre_lng = 3.3792, radius_km = 40,
    timezone = 'Africa/Lagos' WHERE slug = 'lagos' RETURNING id`)).id;
  await setting('payout_first_jobs_checked', 0);
});
afterAll(async () => { await pool?.end(); });

const TABLES = ['rider_manual_payments', 'rider_manual_payment_items', 'rider_manual_payment_closures'];

describe('catalog', () => {
  it('the three tables: RLS on, no policy, anon and authenticated nothing, service_role reads only', async () => {
    for (const t of TABLES) {
      const r = await one(`SELECT c.relrowsecurity AS rls,
        (SELECT count(*)::int FROM pg_policies WHERE schemaname = 'public' AND tablename = $1) AS policies,
        has_table_privilege('anon', $2, 'SELECT') AS anon, has_table_privilege('authenticated', $2, 'SELECT') AS auth,
        has_table_privilege('service_role', $2, 'SELECT') AS svc_read,
        has_table_privilege('service_role', $2, 'INSERT,UPDATE,DELETE') AS svc_write
        FROM pg_class c WHERE c.oid = $2::regclass`, [t, `public.${t}`]);
      expect(r).toEqual({ rls: true, policies: 0, anon: false, auth: false, svc_read: true, svc_write: false });
    }
  });

  it('only service_role runs the 5 wrappers; 5 definers with an empty search_path; helpers have no app-role EXECUTE', async () => {
    const fns = await q(`SELECT p.oid::regprocedure::text AS sig, p.prosecdef FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname LIKE 'svc\\_wdmp\\_%'`);
    expect(fns.length).toBe(5);
    for (const f of fns) {
      const r = await one(`SELECT has_function_privilege('anon', $1, 'EXECUTE') AS anon,
        has_function_privilege('authenticated', $1, 'EXECUTE') AS auth, has_function_privilege('service_role', $1, 'EXECUTE') AS svc`, [f.sig]);
      expect([f.sig, f.prosecdef, r]).toEqual([f.sig, false, { anon: false, auth: false, svc: true }]);
    }
    const priv = await q(`SELECT p.oid::regprocedure::text AS sig, p.prosecdef, p.proconfig::text AS cfg,
      has_function_privilege('service_role', p.oid, 'EXECUTE') AS svc FROM pg_proc p
      WHERE p.pronamespace = 'private'::regnamespace AND p.proname LIKE 'wdmp\\_%'`);
    expect(priv.filter(p => p.prosecdef).length).toBe(5);
    for (const p of priv) {
      expect(p.cfg).toBe('{"search_path=\\"\\""}');
      expect([p.sig, p.svc]).toEqual([p.sig, p.prosecdef]);
    }
    await expect(asRole('authenticated', `SELECT public.svc_wdmp_rider($1)`, [randomUUID()])).rejects.toThrow(/permission denied/);
    await expect(asRole('anon', `SELECT public.svc_wdmp_statement('x')`)).rejects.toThrow(/permission denied/);
  });

  it('a recorded payment never changes and is never deleted; items and closures are append-only', async () => {
    const r = await rider();
    const e = await earn(r);
    const rec = await record(r.id, [e.earningId], 350000);
    expect(rec.ok).toBe(true);
    await expect(q(`UPDATE public.rider_manual_payments SET amount_minor = 1 WHERE id = $1`, [rec.payment_id])).rejects.toThrow(/never changed/);
    await expect(q(`UPDATE public.rider_manual_payments SET bank_reference = 'OTHER-REF' WHERE id = $1`, [rec.payment_id])).rejects.toThrow(/never changed/);
    await expect(q(`DELETE FROM public.rider_manual_payments WHERE id = $1`, [rec.payment_id])).rejects.toThrow(/never deleted/);
    await expect(q(`UPDATE public.rider_manual_payment_items SET amount_minor = 1 WHERE payment_id = $1`, [rec.payment_id])).rejects.toThrow(/never changed/);
    expect((await decide(rec.payment_id, 'confirm')).ok).toBe(true);
    // Once confirmed, even the status never moves again.
    await expect(q(`UPDATE public.rider_manual_payments SET status = 'cancelled' WHERE id = $1`, [rec.payment_id])).rejects.toThrow(/never changed/);
    await expect(q(`DELETE FROM public.rider_manual_payment_closures WHERE payment_id = $1`, [rec.payment_id])).rejects.toThrow(/never changed/);
  });
});

describe('record', () => {
  it('shows what is unpaid; a recorded payment waits for confirmation and only then counts as paid', async () => {
    const r = await rider();
    const a = await earn(r, 350000), b = await earn(r, 200000);
    expect(await unpaidOf(r.id, a.earningId)).toMatchObject({ net_minor: 350000, unpaid_minor: 350000, pending_minor: 0, confirmed_minor: 0, blocked: null });
    const rec = await record(r.id, [a.earningId, b.earningId], 550000, { note: 'Paid both jobs in one transfer' });
    expect(rec).toMatchObject({ ok: true, status: 'awaiting_confirmation' });
    expect(await payment(rec.payment_id)).toMatchObject({ status: 'awaiting_confirmation', amount_minor: 550000, recorded_by: ADMIN,
      decided_by: null, note: 'Paid both jobs in one transfer' });
    expect(await unpaidOf(r.id, a.earningId)).toMatchObject({ unpaid_minor: 0, pending_minor: 350000, confirmed_minor: 0 });
    // Not paid yet: the M624 payouts are untouched and MY PAY shows nothing.
    expect((await payout(a.payoutId)).status).toBe('queued');
    expect(await svc('svc_wdmp_statement', [r.phone])).toEqual([]);
    const items = await q(`SELECT earning_id, amount_minor FROM public.rider_manual_payment_items WHERE payment_id = $1 ORDER BY amount_minor`, [rec.payment_id]);
    expect(items).toEqual([{ earning_id: b.earningId, amount_minor: 200000 }, { earning_id: a.earningId, amount_minor: 350000 }]);
    const audit = await one(`SELECT actor_id, details FROM public.admin_audit_logs WHERE action = 'waaiio_delivery_manual_pay_record' AND entity_id = $1`, [rec.payment_id]);
    expect(audit).toMatchObject({ actor_id: ADMIN, details: { admin_id: ADMIN, amount_minor: 550000, rider_id: r.id } });
  });

  it('less than the ticked earnings owe is refused; more needs a reason (3 to 300); a reason with no extra is refused; nothing is written', async () => {
    const r = await rider();
    const e = await earn(r, 350000);
    expect(await record(r.id, [e.earningId], 349999, { overReason: 'Rounded down' })).toEqual({ ok: false, reason: 'under_unpaid', unpaid_minor: 350000 });
    expect(await record(r.id, [e.earningId], 350001)).toEqual({ ok: false, reason: 'over_reason_required', unpaid_minor: 350000 });
    expect(await record(r.id, [e.earningId], 350001, { overReason: '  ok  ' })).toEqual({ ok: false, reason: 'over_reason_required', unpaid_minor: 350000 });
    expect(await record(r.id, [e.earningId], 350001, { overReason: 'x'.repeat(301) })).toEqual({ ok: false, reason: 'invalid' });
    expect(await record(r.id, [e.earningId], 350000, { overReason: 'Nothing extra' })).toEqual({ ok: false, reason: 'invalid' });
    expect((await one(`SELECT count(*)::int AS n FROM public.rider_manual_payments WHERE rider_id = $1`, [r.id])).n).toBe(0);
  });

  it('more than owed, with a reason: the extra is stored on its own, bound into the confirmer’s step-up, and a reversal undoes all of it', async () => {
    const r = await rider();
    const e = await earn(r, 350000);
    const rec = await record(r.id, [e.earningId], 3850000, { overReason: '  Advance for next week, agreed with ops  ' });
    expect(rec).toEqual({ ok: true, payment_id: rec.payment_id, status: 'awaiting_confirmation', over_minor: 3500000 });
    expect(await payment(rec.payment_id)).toMatchObject({ amount_minor: 3850000, over_minor: 3500000,
      over_reason: 'Advance for next week, agreed with ops' });
    // The ticked earning is paid in full and no more: the extra has no earning behind it.
    expect(await q(`SELECT earning_id, amount_minor FROM public.rider_manual_payment_items WHERE payment_id = $1`, [rec.payment_id]))
      .toEqual([{ earning_id: e.earningId, amount_minor: 350000 }]);
    const audit = await one(`SELECT details FROM public.admin_audit_logs WHERE action = 'waaiio_delivery_manual_pay_record' AND entity_id = $1`, [rec.payment_id]);
    expect(audit.details).toMatchObject({ amount_minor: 3850000, earned_minor: 350000, over_minor: 3500000, over_reason: 'Advance for next week, agreed with ops' });
    // The confirmer sees the extra: the rider view carries it.
    const view = await svc('svc_wdmp_rider', [r.id]);
    expect(view.payments[0]).toMatchObject({ id: rec.payment_id, over_minor: 3500000, over_reason: 'Advance for next week, agreed with ops' });
    // A step-up for a confirmation that did not show the extra (0) is refused; the one that showed it confirms.
    await expect(decide(rec.payment_id, 'confirm', FINANCE, '', 0)).rejects.toThrow(/step_up_invalid/);
    expect(await decide(rec.payment_id, 'confirm', FINANCE)).toMatchObject({ ok: true, status: 'confirmed', closed_payouts: 1 });
    expect((await payout(e.payoutId)).status).toBe('paid_manually');
    expect(await svc('svc_wdmp_statement', [r.phone])).toMatchObject([{ amount_minor: 3850000 }]);
    // The reversal is for the whole amount, extra included; afterwards only the earning is owed again.
    const rev = await reverse(rec.payment_id, ADMIN);
    expect(await payment(rev.payment_id)).toMatchObject({ kind: 'reversal', amount_minor: 3850000, over_minor: 0, over_reason: null });
    expect(await decide(rev.payment_id, 'confirm', FINANCE)).toMatchObject({ ok: true, reopened_payouts: 1 });
    expect(await unpaidOf(r.id, e.earningId)).toMatchObject({ confirmed_minor: 0, unpaid_minor: 350000 });
    expect(await svc('svc_wdmp_statement', [r.phone])).toEqual([]);
    // The extra is a recorded fact: never changed afterwards.
    await expect(q(`UPDATE public.rider_manual_payments SET over_minor = 1 WHERE id = $1`, [rec.payment_id])).rejects.toThrow(/never changed/);
  });

  it('refuses another rider’s earning, an earning already recorded, a duplicate bank reference and bad input', async () => {
    const r = await rider(), other = await rider();
    const e = await earn(r), x = await earn(other);
    expect(await record(r.id, [x.earningId], 350000)).toEqual({ ok: false, reason: 'not_this_rider', earning_id: x.earningId });
    const ref = bankRef();
    expect((await record(r.id, [e.earningId], 350000, { ref })).ok).toBe(true);
    expect(await record(r.id, [e.earningId], 350000)).toEqual({ ok: false, reason: 'nothing_unpaid', earning_id: e.earningId });
    const e2 = await earn(r, 100000);
    expect(await record(r.id, [e2.earningId], 100000, { ref })).toEqual({ ok: false, reason: 'duplicate_reference' });
    const tomorrow = new Date(Date.now() + 2 * 86400_000).toISOString().slice(0, 10);
    expect(await record(r.id, [e2.earningId], 100000, { paidOn: tomorrow })).toEqual({ ok: false, reason: 'invalid' });
    expect(await record(r.id, [e2.earningId], 100000, { ref: 'a b' })).toEqual({ ok: false, reason: 'invalid' });
    expect(await record(r.id, [e2.earningId, e2.earningId], 200000)).toEqual({ ok: false, reason: 'invalid' });
  });

  it('refuses an earning whose automatic payout is sending or unknown, or that was already paid automatically', async () => {
    await setting('waaiio_delivery_enabled', true);
    try {
      await topUp(2_000_000);
      const r = await rider();
      const e = await earn(r, 300000);
      const sent = await evaluate(e.payoutId);
      expect(sent.send).toBeTruthy();
      expect(await record(r.id, [e.earningId], 300000)).toEqual({ ok: false, reason: 'auto_payout_open', earning_id: e.earningId });
      await svc('svc_wdp_record_initiate', [sent.send.attempt_id, 'unknown', null, 'timeout']);
      expect((await payout(e.payoutId)).status).toBe('unknown');
      expect(await record(r.id, [e.earningId], 300000)).toEqual({ ok: false, reason: 'auto_payout_open', earning_id: e.earningId });
      await svc('svc_wdp_apply_result', [sent.send.reference, `TRF_${alnum()}`, 'success', 300000, `evt_${randomUUID()}`, 'verify', null]);
      expect((await payout(e.payoutId)).status).toBe('paid');
      expect(await unpaidOf(r.id, e.earningId)).toMatchObject({ auto_paid_minor: 300000, unpaid_minor: 0, blocked: null });
      expect(await record(r.id, [e.earningId], 300000)).toEqual({ ok: false, reason: 'nothing_unpaid', earning_id: e.earningId });
    } finally { await setting('waaiio_delivery_enabled', false); }
  });

  it('refuses pay under an uncleared two-person hold until a different admin clears it', async () => {
    const r = await rider();
    const e = await earn(r);
    await replica(`INSERT INTO public.waaiio_delivery_holds (job_id, kind, earning_id, reason, involved_admins)
      VALUES ($1, 'rider_pay', $2, 'confirmed_by_phone', $3)`, [e.jobId, e.earningId, [THIRD]]);
    expect(await record(r.id, [e.earningId], 350000)).toEqual({ ok: false, reason: 'on_hold', earning_id: e.earningId });
    await replica(`UPDATE public.waaiio_delivery_holds SET cleared_by = $2, cleared_at = now(), clear_step_up_id = $3, outcome = 'released'
      WHERE earning_id = $1`, [e.earningId, ADMIN, randomUUID()]);
    expect((await record(r.id, [e.earningId], 350000)).ok).toBe(true);
  });

  it('a step-up is bound to exactly the values sent and used once', async () => {
    const r = await rider();
    const e = await earn(r);
    const ref = bankRef(), paidOn = lagosToday();
    const params = manualPayRecordStepUpParams({ riderId: r.id, earningIds: [e.earningId], amountMinor: 350000, bankReference: ref, paidOn, note: '' });
    const id = await stepUp('delivery_desk_action', r.id, params, ADMIN);
    await expect(svc('svc_wdmp_record', [ADMIN, SESSION, id, r.id, [e.earningId], 350100, ref, paidOn, '', ''])).rejects.toThrow(/step_up_invalid/);
    await expect(svc('svc_wdmp_record', [ADMIN, SESSION, id, r.id, [e.earningId], 350000, ref, paidOn, '', 'Some reason'])).rejects.toThrow(/step_up_invalid/);
    await expect(svc('svc_wdmp_record', [FINANCE, SESSION, id, r.id, [e.earningId], 350000, ref, paidOn, '', ''])).rejects.toThrow(/step_up_invalid/);
    expect((await svc('svc_wdmp_record', [ADMIN, SESSION, id, r.id, [e.earningId], 350000, ref, paidOn, '', ''])).ok).toBe(true);
    await expect(svc('svc_wdmp_record', [ADMIN, SESSION, id, r.id, [e.earningId], 350000, ref, paidOn, '', ''])).rejects.toThrow(/step_up_consumed/);
  });
});

describe('confirm and cancel', () => {
  it('the recorder cannot confirm; a different person confirms; M624 payouts close as paid_manually; audited', async () => {
    const r = await rider();
    const e = await earn(r);
    const rec = await record(r.id, [e.earningId], 350000);
    expect(await decide(rec.payment_id, 'confirm', ADMIN)).toEqual({ ok: false, reason: 'same_admin' });
    expect(await decide(rec.payment_id, 'confirm', FINANCE)).toEqual({ ok: true, status: 'confirmed', closed_payouts: 1, reopened_payouts: 0 });
    expect(await payment(rec.payment_id)).toMatchObject({ status: 'confirmed', recorded_by: ADMIN, decided_by: FINANCE });
    expect(await payout(e.payoutId)).toMatchObject({ status: 'paid_manually', wait_reason: null, paid_at: null });
    expect(await unpaidOf(r.id, e.earningId)).toMatchObject({ confirmed_minor: 350000, pending_minor: 0, unpaid_minor: 0 });
    const log = await one(`SELECT actor_kind, actor_id, to_status, details FROM public.rider_payout_log WHERE payout_id = $1 AND action = 'paid_manually'`, [e.payoutId]);
    expect(log).toMatchObject({ actor_kind: 'admin', actor_id: FINANCE, to_status: 'paid_manually', details: { manual_payment_id: rec.payment_id } });
    const audit = await one(`SELECT actor_id, details FROM public.admin_audit_logs WHERE action = 'waaiio_delivery_manual_pay_confirm' AND entity_id = $1`, [rec.payment_id]);
    expect(audit).toMatchObject({ actor_id: FINANCE, details: { recorded_by: ADMIN, closed_payout_ids: [e.payoutId] } });
    expect(await decide(rec.payment_id, 'confirm', THIRD)).toMatchObject({ ok: false, reason: 'already_decided' });
  });

  it('either person cancels before confirmation, with a reason; a cancelled payment frees the earning and its reference', async () => {
    const r = await rider();
    const e = await earn(r);
    const ref = bankRef();
    const a = await record(r.id, [e.earningId], 350000, { ref });
    expect(await decide(a.payment_id, 'cancel', ADMIN, '')).toEqual({ ok: false, reason: 'note_required' });
    expect(await decide(a.payment_id, 'cancel', ADMIN)).toEqual({ ok: true, status: 'cancelled' });
    expect(await decide(a.payment_id, 'confirm', FINANCE)).toMatchObject({ ok: false, reason: 'already_decided' });
    const b = await record(r.id, [e.earningId], 350000, { ref });
    expect(await decide(b.payment_id, 'cancel', FINANCE)).toEqual({ ok: true, status: 'cancelled' });
    expect(await unpaidOf(r.id, e.earningId)).toMatchObject({ unpaid_minor: 350000, pending_minor: 0 });
    expect((await payout(e.payoutId)).status).toBe('queued');
  });

  it('confirmation is refused when the earning changed since it was recorded or an automatic payout started', async () => {
    const r = await rider();
    const e = await earn(r);
    const a = await record(r.id, [e.earningId], 350000);
    await correct(r, e, -50000);
    expect(await decide(a.payment_id, 'confirm')).toMatchObject({ ok: false, reason: 'changed_since_recorded', unpaid_minor: 300000, recorded_minor: 350000 });
    expect((await decide(a.payment_id, 'cancel')).ok).toBe(true);

    await setting('waaiio_delivery_enabled', true);
    try {
      await topUp(2_000_000);
      const e2 = await earn(r, 250000);
      const b = await record(r.id, [e2.earningId], 250000);
      // M635: a recorded payment holds the automatic payout, so a transfer can no longer start meanwhile. Confirm's
      // re-check still refuses one that is open (forced here).
      expect(await evaluate(e2.payoutId)).toMatchObject({ ok: false, reason: 'manual_pending' });
      await replica(`UPDATE public.rider_payouts SET status = 'sending' WHERE id = $1`, [e2.payoutId]);
      expect(await decide(b.payment_id, 'confirm')).toEqual({ ok: false, reason: 'auto_payout_open', earning_id: e2.earningId });
      expect((await payout(e2.payoutId)).status).toBe('sending');
    } finally { await setting('waaiio_delivery_enabled', false); }
  });
});

describe('automatic payouts never pay a manually paid earning', () => {
  it('paid_manually is never due, never sent, never checked, reopened or released, even with the switch on', async () => {
    const r = await rider();
    const e = await earn(r);
    const rec = await record(r.id, [e.earningId], 350000);
    await decide(rec.payment_id, 'confirm');
    await setting('waaiio_delivery_enabled', true);
    try {
      await topUp(2_000_000);
      expect(await due()).not.toContain(e.payoutId);
      expect(await evaluate(e.payoutId)).toMatchObject({ ok: false, reason: 'not_due', status: 'paid_manually' });
      for (const action of ['check', 'reopen', 'release_cap'] as const) {
        const note = 'Desk looked at this payout';
        const res = await svc('svc_wdp_admin', [THIRD, SESSION, await stepUp('delivery_desk_action', e.payoutId,
          payoutStepUpParams(action, e.payoutId, note), THIRD), e.payoutId, action, note]);
        expect(res.ok).toBe(false);
      }
      expect((await q(`SELECT 1 FROM public.rider_payout_attempts WHERE payout_id = $1`, [e.payoutId])).length).toBe(0);
    } finally { await setting('waaiio_delivery_enabled', false); }
    // A later negative correction never re-parks or re-sends it.
    await correct(r, e, -50000);
    expect((await payout(e.payoutId)).status).toBe('paid_manually');
  });

  it('the M624 stop probe (SC3, not paid 24 hours after it was earned) lists an unpaid payout but not one paid by bank transfer', async () => {
    const r = await rider();
    const paid = await earn(r);
    const unpaid = await earn(r);
    const rec = await record(r.id, [paid.earningId], 350000);
    expect(await decide(rec.payment_id, 'confirm', FINANCE)).toMatchObject({ ok: true, status: 'confirmed' });
    // Two days old (earned_at is frozen by M624's guard, so it is set with triggers off).
    await replica(`UPDATE public.rider_payouts SET earned_at = now() - interval '2 days' WHERE id = ANY($1::uuid[])`, [[paid.payoutId, unpaid.payoutId]]);
    const sc3: string[] = (await svc('svc_wdp_stop_probe', [])).sc3;
    expect(sc3).toContain(unpaid.payoutId);
    expect(sc3).not.toContain(paid.payoutId);
    const fn = await one(`SELECT prosecdef, proconfig FROM pg_proc WHERE oid = 'private.wdp_stop_probe()'::regprocedure`);
    expect(fn).toEqual({ prosecdef: true, proconfig: ['search_path=""'] });
  });

  it('a positive correction after a manual payment is owed on its own and can be paid by hand; only its payout closes', async () => {
    const r = await rider();
    const e = await earn(r);
    const rec = await record(r.id, [e.earningId], 350000);
    await decide(rec.payment_id, 'confirm');
    const adjId = await correct(r, e, 20000);
    const adjPayout = await one(`SELECT id, status FROM public.rider_payouts WHERE earning_id = $1`, [adjId]);
    expect(adjPayout.status).toBe('waiting_check');
    expect(await unpaidOf(r.id, e.earningId)).toMatchObject({ net_minor: 370000, confirmed_minor: 350000, unpaid_minor: 20000 });
    const extra = await record(r.id, [e.earningId], 20000);
    expect(await decide(extra.payment_id, 'confirm')).toMatchObject({ ok: true, closed_payouts: 1 });
    expect((await payout(adjPayout.id)).status).toBe('paid_manually');
    expect(await q(`SELECT payout_id FROM public.rider_manual_payment_closures WHERE payment_id = $1`, [extra.payment_id])).toEqual([{ payout_id: adjPayout.id }]);
  });

  it('records no float, attempt or provider row: Waaiio sends nothing', async () => {
    const before = await one(`SELECT (SELECT count(*) FROM public.delivery_float_ledger)::int AS f, (SELECT count(*) FROM public.rider_payout_attempts)::int AS a,
      (SELECT count(*) FROM public.rider_payout_events)::int AS ev`);
    const r = await rider();
    const e = await earn(r);
    const rec = await record(r.id, [e.earningId], 350000);
    await decide(rec.payment_id, 'confirm');
    const after = await one(`SELECT (SELECT count(*) FROM public.delivery_float_ledger)::int AS f, (SELECT count(*) FROM public.rider_payout_attempts)::int AS a,
      (SELECT count(*) FROM public.rider_payout_events)::int AS ev`);
    expect(after).toEqual(before);
  });
});

describe('reversal', () => {
  it('two people reverse a confirmed payment; the pay is owed again but never sent automatically; a new payment closes it', async () => {
    const r = await rider();
    const e = await earn(r);
    const rec = await record(r.id, [e.earningId], 350000);
    expect(await reverse(rec.payment_id)).toMatchObject({ ok: false, reason: 'not_reversible' });
    await decide(rec.payment_id, 'confirm');
    const rev = await reverse(rec.payment_id, FINANCE);
    expect(rev).toMatchObject({ ok: true, status: 'awaiting_confirmation' });
    expect(await reverse(rec.payment_id, THIRD)).toEqual({ ok: false, reason: 'already_reversed' });
    // Until the reversal is confirmed the payment still counts.
    expect((await payout(e.payoutId)).status).toBe('paid_manually');
    expect(await decide(rev.payment_id, 'confirm', FINANCE)).toEqual({ ok: false, reason: 'same_admin' });
    expect(await decide(rev.payment_id, 'confirm', ADMIN)).toEqual({ ok: true, status: 'confirmed', closed_payouts: 0, reopened_payouts: 1 });
    expect(await payout(e.payoutId)).toMatchObject({ status: 'waiting_check', wait_reason: 'manual_reversed' });
    expect(await payment(rec.payment_id)).toMatchObject({ status: 'confirmed', amount_minor: 350000 }); // the fact stays
    expect(await unpaidOf(r.id, e.earningId)).toMatchObject({ confirmed_minor: 0, unpaid_minor: 350000 });
    await setting('waaiio_delivery_enabled', true);
    try {
      expect(await due()).not.toContain(e.payoutId);
      expect(await evaluate(e.payoutId)).toMatchObject({ ok: false, reason: 'not_due' });
    } finally { await setting('waaiio_delivery_enabled', false); }
    const again = await record(r.id, [e.earningId], 350000);
    expect(await decide(again.payment_id, 'confirm', THIRD)).toMatchObject({ ok: true, closed_payouts: 1 });
    expect((await payout(e.payoutId)).status).toBe('paid_manually');
    const audit = await q(`SELECT action FROM public.admin_audit_logs WHERE entity_id = ANY($1) ORDER BY created_at`, [[rec.payment_id, rev.payment_id]]);
    expect(audit.map(a => a.action)).toEqual(['waaiio_delivery_manual_pay_record', 'waaiio_delivery_manual_pay_confirm',
      'waaiio_delivery_manual_pay_reverse_record', 'waaiio_delivery_manual_pay_reverse_confirm']);
  });

  it('a reversal reopens only the payouts its own payment closed', async () => {
    const r = await rider();
    const e = await earn(r);
    const first = await record(r.id, [e.earningId], 350000);
    await decide(first.payment_id, 'confirm');
    const adjId = await correct(r, e, 20000);
    const adjPayout = (await one(`SELECT id FROM public.rider_payouts WHERE earning_id = $1`, [adjId])).id;
    const second = await record(r.id, [e.earningId], 20000);
    await decide(second.payment_id, 'confirm');
    const rev = await reverse(first.payment_id);
    expect(await decide(rev.payment_id, 'confirm', FINANCE)).toMatchObject({ ok: true, reopened_payouts: 1 });
    expect((await payout(e.payoutId)).status).toBe('waiting_check');
    expect((await payout(adjPayout)).status).toBe('paid_manually');
    expect(await unpaidOf(r.id, e.earningId)).toMatchObject({ confirmed_minor: 20000, unpaid_minor: 350000 });
  });
});

describe('races', () => {
  it('five parallel records of one earning: exactly one is written', async () => {
    const r = await rider();
    const e = await earn(r);
    const results = await Promise.all(Array.from({ length: 5 }, () => record(r.id, [e.earningId], 350000)));
    expect(results.filter(x => x.ok).length).toBe(1);
    expect(results.filter(x => !x.ok).every(x => x.reason === 'nothing_unpaid')).toBe(true);
  });

  it('parallel confirms by two different people: confirmed once, each payout closed once', async () => {
    const r = await rider();
    const e = await earn(r);
    const rec = await record(r.id, [e.earningId], 350000);
    const results = await Promise.all([decide(rec.payment_id, 'confirm', FINANCE), decide(rec.payment_id, 'confirm', THIRD)]);
    expect(results.filter(x => x.ok).length).toBe(1);
    expect((await one(`SELECT count(*)::int AS n FROM public.rider_manual_payment_closures WHERE payment_id = $1`, [rec.payment_id])).n).toBe(1);
    expect((await one(`SELECT count(*)::int AS n FROM public.rider_payout_log WHERE payout_id = $1 AND action = 'paid_manually'`, [e.payoutId])).n).toBe(1);
  });

  it('a send racing a confirmation: either the transfer opens and the confirmation is refused, or the payout closes and is never sent', async () => {
    await setting('waaiio_delivery_enabled', true);
    try {
      await topUp(2_000_000);
      const r = await rider();
      const e = await earn(r);
      const rec = await record(r.id, [e.earningId], 350000);
      const [sent, conf] = await Promise.all([evaluate(e.payoutId), decide(rec.payment_id, 'confirm')]);
      const status = (await payout(e.payoutId)).status;
      if (conf.ok) {
        expect(status).toBe('paid_manually');
        expect(sent.send).toBeUndefined();
      } else {
        expect(conf.reason).toBe('auto_payout_open');
        expect(sent.send).toBeTruthy();
        expect(status).toBe('sending');
      }
    } finally { await setting('waaiio_delivery_enabled', false); }
  });
});

describe('MY PAY', () => {
  it('shows only the rider’s own confirmed, not reversed payments, newest first, at most 5', async () => {
    const a = await rider(), b = await rider();
    const ids: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const e = await earn(a, 100000 + i);
      const paidOn = new Date(Date.now() - (6 - i) * 86400_000).toISOString().slice(0, 10);
      const rec = await record(a.id, [e.earningId], 100000 + i, { paidOn, ref: `REF-A${i}-${alnum()}` });
      await decide(rec.payment_id, 'confirm');
      ids.push(rec.payment_id);
    }
    const pending = await earn(a, 999);
    await record(a.id, [pending.earningId], 999);
    const rev = await reverse(ids[5]);
    await decide(rev.payment_id, 'confirm', FINANCE);
    const eb = await earn(b, 77700);
    await decide((await record(b.id, [eb.earningId], 77700)).payment_id, 'confirm');
    const sa = await svc('svc_wdmp_statement', [a.phone]);
    expect(sa.map((x: Row) => x.amount_minor)).toEqual([100004, 100003, 100002, 100001, 100000]);
    expect(sa[0]).toEqual({ amount_minor: 100004, bank_reference: expect.stringMatching(/^REF-A4-/), paid_on: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
    expect((await svc('svc_wdmp_statement', [b.phone])).map((x: Row) => x.amount_minor)).toEqual([77700]);
    expect(await svc('svc_wdmp_statement', [phone()])).toBeNull();
  });
});

describe('rollback', () => {
  it('is refused while manual payment records exist', async () => {
    const c = await pool.connect();
    try {
      await expect(c.query(ROLLBACK)).rejects.toThrow(/manual payment records exist/);
      await c.query('ROLLBACK');
    } finally { c.release(); }
    expect((await one(`SELECT to_regclass('public.rider_manual_payments') IS NOT NULL AS ok`)).ok).toBe(true);
  });
});
