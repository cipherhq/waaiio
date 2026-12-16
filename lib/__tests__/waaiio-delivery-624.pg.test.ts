/**
 * M624: Waaiio Delivery PR-6 — instant rider payouts, the payout float and the daily cap for all riders (requirements
 * r3.1 WD-F54, WD-F55, WD-F57, WD-M11, WD-M12, WD-M13; AT-26, AT-26b, AT-27, AT-27b, AT-27d; Owner 2026-12-14 cap).
 *
 * Real PostgreSQL, every migration replayed (a clone of the catalog oracle's database). M624 is applied again in
 * beforeAll: a re-run changes nothing. Riders, pool members and bank accounts are written as stored rows (their sign-up
 * is tested in the M605 suite); a pool job is a stored delivery_jobs row. Earnings are inserted into rider_earnings as
 * wdj_earn does, so the payout trigger runs as in production. Every payout and float action goes through the
 * public.svc_wdp_* wrappers as service_role. Nothing is mocked; the Paystack answers are the values the worker passes.
 *
 *   catalog     tables deny-all, service_role reads only, wrappers service_role only, append-only guards
 *   earning     one payout per earning, in the earning's transaction; a positive correction waits for a check
 *   float       float empty / short / balance short / no balance reading (fail closed); two-person top-ups
 *   races       parallel sends of one payout, parallel webhooks, parallel notices: one transfer, paid once
 *   cap         the ₦1,000,000 daily cap for all riders: exactly at the cap goes, 1 kobo over waits, parallel boundary
 *   checks      first jobs, the rider's daily limit, the two-person hold, bank hold, no account, largest transfer
 *   results     retries 5 min / 30 min then failed_final, unknown → verify by reference, reversal credits the float
 *   switch      payouts follow the main switch only, never the rider sign-up switch
 *   isolation   MY PAY shows only the sender's own pay
 *   rollback    refused while payout records exist (the exact rollback is proven by the CI step)
 * Fails, never skips, without its disposable local database.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stableStringify } from '@/lib/admin-step-up';
import { payoutStepUpParams, topUpDecideStepUpParams, topUpRecordStepUpParams } from '@/lib/waaiio-delivery/payouts/step-up';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the M624 tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const read = (f: string) => readFileSync(join(process.cwd(), f), 'utf8');
const MIGRATION = read('supabase/migrations/624_waaiio_delivery_rider_payouts.sql');
const ROLLBACK = read('docs/ops/624-waaiio-delivery-rider-payouts-rollback.sql');
pg.types.setTypeParser(1700, Number);
pg.types.setTypeParser(20, Number);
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

const ADMIN = randomUUID(), ADMIN2 = randomUUID();
const SESSION = 'sess-624';
const BIG = 10_000_000_000; // a Paystack balance reading well above the ledger
let LAGOS = '';
const phone = () => `23481${String(10_000_000 + Math.floor(Math.random() * 89_999_999)).slice(0, 8)}`;
const alnum = () => randomUUID().replace(/-/g, '').slice(0, 12);

async function stepUp(action: string, target: string, params: Record<string, unknown>, admin = ADMIN): Promise<string> {
  const id = randomUUID();
  await q(`INSERT INTO admin_step_up_authorizations (id, admin_user_id, session_id, action_type, target_id, params_hash, verified_at)
    VALUES ($1, $2, $3, $4, $5, $6, now())`,
  [id, admin, SESSION, action, target, createHash('sha256').update(stableStringify(params), 'utf8').digest('hex')]);
  return id;
}
const setting = (key: string, value: unknown) =>
  q(`UPDATE public.delivery_operational_settings SET value = $2::jsonb WHERE key = $1`, [key, JSON.stringify(value)]);
async function withSetting<T>(key: string, value: unknown, fn: () => Promise<T>): Promise<T> {
  const before = (await one(`SELECT value FROM public.delivery_operational_settings WHERE key = $1`, [key])).value;
  await setting(key, value);
  try { return await fn(); } finally { await setting(key, before); }
}

/** An approved pool rider in Lagos, with a bank account in force (or on its 48-hour hold, or none). */
async function rider(o: { account?: 'active' | 'on_hold' | 'none' } = {}) {
  const id = randomUUID(), app = randomUUID(), p = phone(), account = randomUUID();
  await replica(`INSERT INTO public.riders (id, phone) VALUES ($1, $2)`, [id, p]);
  await replica(`INSERT INTO public.rider_applications (id, rider_id, channel, status, full_name, city_id)
    VALUES ($1, $2, 'whatsapp', 'approved', 'Ada Obi', $3)`, [app, id, LAGOS]);
  await replica(`INSERT INTO public.rider_pool_members (rider_id, status, city_id, approved_application_id) VALUES ($1, 'approved', $2, $3)`,
    [id, LAGOS, app]);
  const kind = o.account ?? 'active';
  if (kind !== 'none') {
    const hold = kind === 'on_hold';
    await replica(`INSERT INTO public.rider_payout_accounts (id, rider_id, application_id, purpose, bank_code, bank_name, account_last4,
        account_hmac, resolved_name, name_match, recipient_code, status, rider_confirmed_at, approved_by, approved_at, hold_until)
      VALUES ($1, $2, $3, $4, '058', 'GTBank', $5, $6, 'Ada Obi', 'pass', $7, $8, $9, $10, $9, $11)`,
    [account, id, hold ? null : app, hold ? 'change' : 'signup', String(1000 + Math.floor(Math.random() * 8999)),
      createHash('sha256').update(account).digest('hex'), `RCP_${alnum()}`, hold ? 'on_hold' : 'active',
      hold ? new Date() : null, hold ? ADMIN : null, hold ? new Date(Date.now() + 48 * 3600_000) : null]);
  }
  return { id, phone: p, account };
}

/** A delivered pool job for the rider and its earning, inserted as wdj_earn does; returns the payout the trigger made. */
async function earn(r: { id: string }, amount = 116000, o: { involved?: string[] } = {}) {
  const jobId = randomUUID();
  await replica(`INSERT INTO public.delivery_jobs (id, business_id, order_id, source, status) VALUES ($1, $2, $3, 'pool_order', 'delivered')`,
    [jobId, randomUUID(), randomUUID()]);
  if (o.involved) {
    await replica(`INSERT INTO public.waaiio_delivery_jobs (job_id, order_id, business_id, city_id, fee_minor, rider_pay_minor, paid_at,
      prep_minutes, involved_admins) VALUES ($1, $2, $3, $4, 145000, $5, now(), 20, $6)`,
    [jobId, randomUUID(), randomUUID(), LAGOS, amount, o.involved]);
  }
  const e = await one(`INSERT INTO public.rider_earnings (rider_id, job_id, amount_minor, currency, kind) VALUES ($1, $2, $3, 'NGN', 'job')
    RETURNING id`, [r.id, jobId, amount]);
  const p = await one(`SELECT id FROM public.rider_payouts WHERE earning_id = $1`, [e.id]);
  return { jobId, earningId: e.id as string, payoutId: p.id as string };
}

const payout = (id: string) => one(`SELECT * FROM public.rider_payouts WHERE id = $1`, [id]);
const attempts = (id: string) => q(`SELECT * FROM public.rider_payout_attempts WHERE payout_id = $1 ORDER BY attempt_no`, [id]);
const available = async () => (await one(`SELECT COALESCE(sum(amount_minor), 0)::bigint AS n FROM public.delivery_float_ledger`)).n as number;
const today = async () => (await svc('svc_wdp_summary', [])).platform_today_minor as number;
const evaluate = (id: string, balance: number | null = BIG) => svc('svc_wdp_evaluate', [id, balance]);
const success = (ref: string, amount: number, eventId = `evt_${randomUUID()}`, source = 'webhook', code = `TRF_${alnum()}`) =>
  svc('svc_wdp_apply_result', [ref, code, 'success', amount, eventId, source, null]);
const failed = (ref: string, amount: number, reason = 'Account unavailable') =>
  svc('svc_wdp_apply_result', [ref, null, 'failed', amount, `evt_${randomUUID()}`, 'webhook', reason]);
/** Move a retry's time back (the guard keeps money facts; next_attempt_at may move). */
const due = (id: string) => q(`UPDATE public.rider_payouts SET next_attempt_at = now() - interval '1 second' WHERE id = $1`, [id]);

async function topUp(amount: number, recorder = ADMIN, approver = ADMIN2) {
  const ref = `BANK-${alnum()}`;
  const rec = await svc('svc_wdp_top_up', [recorder, SESSION, await stepUp('delivery_desk_action', 'float',
    topUpRecordStepUpParams(amount, ref, 'Moved to the rider payout account'), recorder), 'record', null, amount, ref,
  'Moved to the rider payout account']);
  expect(rec.ok).toBe(true);
  const dec = await svc('svc_wdp_top_up', [approver, SESSION, await stepUp('delivery_desk_action', rec.top_up_id,
    topUpDecideStepUpParams('approve', rec.top_up_id, 'Seen in the bank'), approver), 'approve', rec.top_up_id, null, null,
  'Seen in the bank']);
  return { rec, dec, ref };
}
async function admin(payoutId: string, action: 'check' | 'reopen' | 'release_cap', who = ADMIN2, note = 'Checked the delivery proof') {
  return svc('svc_wdp_admin', [who, SESSION, await stepUp('delivery_desk_action', payoutId, payoutStepUpParams(action, payoutId, note), who),
    payoutId, action, note]);
}
/** A rider whose first jobs are past (the first-jobs check is tested on its own). */
const seasoned = () => rider();

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: url, max: 12 });
  await q(MIGRATION);
  await q(MIGRATION); // a re-run changes nothing
  await q(`INSERT INTO auth.users (id, email, raw_app_meta_data) VALUES ($1, 'a624@test.example', '{"role":"admin"}'),
    ($2, 'b624@test.example', '{"role":"finance"}') ON CONFLICT (id) DO NOTHING`, [ADMIN, ADMIN2]);
  await q(`INSERT INTO public.profiles (id, email) VALUES ($1, 'a624@test.example'), ($2, 'b624@test.example') ON CONFLICT (id) DO NOTHING`,
    [ADMIN, ADMIN2]);
  LAGOS = (await one(`UPDATE public.delivery_cities SET active = true, centre_lat = 6.5244, centre_lng = 3.3792, radius_km = 40,
    timezone = 'Africa/Lagos' WHERE slug = 'lagos' RETURNING id`)).id;
  await setting('waaiio_delivery_enabled', true);
  await setting('payout_first_jobs_checked', 0);
});
afterAll(async () => { await pool?.end(); });

const TABLES = ['rider_payouts', 'rider_payout_attempts', 'rider_payout_events', 'rider_payout_log', 'rider_payout_notices',
  'delivery_float_top_ups', 'delivery_float_ledger'];

describe('catalog', () => {
  it('the seven tables: RLS on, no policy, anon and authenticated nothing, service_role reads only', async () => {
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

  it('only service_role runs the wrappers; private functions are SECURITY DEFINER with an empty search_path', async () => {
    const fns = await q(`SELECT p.oid::regprocedure::text AS sig FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
      AND p.proname LIKE 'svc\\_wdp\\_%'`);
    expect(fns.length).toBe(11);
    for (const f of fns) {
      const r = await one(`SELECT has_function_privilege('anon', $1, 'EXECUTE') AS anon,
        has_function_privilege('authenticated', $1, 'EXECUTE') AS auth, has_function_privilege('service_role', $1, 'EXECUTE') AS svc`, [f.sig]);
      expect([f.sig, r]).toEqual([f.sig, { anon: false, auth: false, svc: true }]);
    }
    const definers = await q(`SELECT proname, proconfig::text AS cfg FROM pg_proc WHERE pronamespace = 'private'::regnamespace
      AND proname LIKE 'wdp\\_%' AND prosecdef`);
    expect(definers.length).toBe(11);
    for (const d of definers) expect(d.cfg).toBe('{"search_path=\\"\\""}');
    await expect(asRole('authenticated', `SELECT public.svc_wdp_summary()`)).rejects.toThrow(/permission denied/);
  });

  it('events, the log and the float ledger are append-only; money facts of a payout never change; nothing is deleted', async () => {
    await topUp(1_000_000);
    const r = await seasoned();
    const p = await earn(r);
    await expect(q(`UPDATE public.delivery_float_ledger SET amount_minor = 1`)).rejects.toThrow(/never changed/);
    await expect(q(`DELETE FROM public.rider_payout_log WHERE payout_id = $1`, [p.payoutId])).rejects.toThrow(/never changed/);
    await expect(q(`UPDATE public.rider_payouts SET amount_minor = 999999 WHERE id = $1`, [p.payoutId])).rejects.toThrow(/money facts/);
    await expect(q(`DELETE FROM public.rider_payouts WHERE id = $1`, [p.payoutId])).rejects.toThrow(/never deleted/);
  });
});

describe('float (WD-M12): fail closed, two-person top-ups', () => {
  it('a payout waits when the float cannot cover amount + fee; balance short or unknown never sends', async () => {
    const r = await seasoned();
    const p = await earn(r, 200000);
    const need = 200000 + 1000;
    const have = await available();
    if (have >= need) {
      // The float covers it: a balance reading below the ledger still stops it (balance_short).
      expect(await evaluate(p.payoutId, have - 1)).toEqual({ ok: true, parked: 'balance_short' });
      expect((await payout(p.payoutId)).status).toBe('waiting_float');
    } else {
      expect(await evaluate(p.payoutId)).toEqual({ ok: true, parked: 'float_short' });
    }
    await topUp(need * 2);
    // No balance reading: nothing is sent and the payout stays where it is.
    const before = await payout(p.payoutId);
    expect(await evaluate(p.payoutId, null)).toEqual({ ok: false, reason: 'balance_unknown' });
    expect((await payout(p.payoutId)).status).toBe(before.status);
    expect(await attempts(p.payoutId)).toHaveLength(0);
    // Below the ledger: waits.
    expect(await evaluate(p.payoutId, (await available()) - 1)).toEqual({ ok: true, parked: 'balance_short' });
    const r2 = await evaluate(p.payoutId);
    expect(r2.ok).toBe(true);
    expect(r2.send).toMatchObject({ amount_minor: 200000, reference: `rdrpay_${p.payoutId}_1` });
  });

  it('a top-up counts only after a different admin approves it; a bank reference is recorded once', async () => {
    const before = await available();
    const ref = `BANK-${alnum()}`;
    const note = 'Moved 50k for the evening';
    const rec = await svc('svc_wdp_top_up', [ADMIN, SESSION, await stepUp('delivery_desk_action', 'float', topUpRecordStepUpParams(5000000, ref, note)),
      'record', null, 5000000, ref, note]);
    expect(rec.ok).toBe(true);
    expect(await available()).toBe(before);
    const same = await svc('svc_wdp_top_up', [ADMIN, SESSION, await stepUp('delivery_desk_action', rec.top_up_id,
      topUpDecideStepUpParams('approve', rec.top_up_id, 'Seen in the bank')), 'approve', rec.top_up_id, null, null, 'Seen in the bank']);
    expect(same).toEqual({ ok: false, reason: 'same_admin' });
    const ok = await svc('svc_wdp_top_up', [ADMIN2, SESSION, await stepUp('delivery_desk_action', rec.top_up_id,
      topUpDecideStepUpParams('approve', rec.top_up_id, 'Seen in the bank'), ADMIN2), 'approve', rec.top_up_id, null, null, 'Seen in the bank']);
    expect(ok).toMatchObject({ ok: true, status: 'approved', float_available_minor: before + 5000000 });
    const again = await svc('svc_wdp_top_up', [ADMIN2, SESSION, await stepUp('delivery_desk_action', rec.top_up_id,
      topUpDecideStepUpParams('reject', rec.top_up_id, 'Changed my mind'), ADMIN2), 'reject', rec.top_up_id, null, null, 'Changed my mind']);
    expect(again).toEqual({ ok: false, reason: 'already_decided' });
    const dup = await svc('svc_wdp_top_up', [ADMIN, SESSION, await stepUp('delivery_desk_action', 'float', topUpRecordStepUpParams(100, ref, note)),
      'record', null, 100, ref, note]);
    expect(dup).toEqual({ ok: false, reason: 'duplicate_reference' });
    // A step-up bound to other values is refused.
    const wrong = await stepUp('delivery_desk_action', 'float', topUpRecordStepUpParams(100, `BANK-${alnum()}`, note));
    await expect(svc('svc_wdp_top_up', [ADMIN, SESSION, wrong, 'record', null, 999, `BANK-${alnum()}`, note])).rejects.toThrow(/step_up/);
    expect((await q(`SELECT 1 FROM public.admin_audit_logs WHERE entity_id = $1 AND action LIKE 'waaiio_delivery_float_top_up_%'`, [rec.top_up_id])).length).toBe(2);
  });
});

describe('one transfer per earning (WD-M11, AT-26)', () => {
  it('each earning makes exactly one payout in the same transaction; a positive correction waits for a check', async () => {
    const r = await seasoned();
    const p = await earn(r);
    expect(await payout(p.payoutId)).toMatchObject({ status: 'queued', amount_minor: 116000, kind: 'job', rider_id: r.id });
    expect((await q(`SELECT count(*)::int AS n FROM public.rider_payouts WHERE earning_id = $1`, [p.earningId]))[0].n).toBe(1);
    const adj = await one(`INSERT INTO public.rider_earnings (rider_id, job_id, amount_minor, currency, kind, corrects_earning_id,
      idempotency_key, reason, created_by, step_up_id) VALUES ($1, $2, 20000, 'NGN', 'adjustment', $3, $4, 'Wrong zone was used for this job', $5, $6)
      RETURNING id`, [r.id, p.jobId, p.earningId, `adj-${alnum()}`, ADMIN, randomUUID()]);
    const ap = await one(`SELECT * FROM public.rider_payouts WHERE earning_id = $1`, [adj.id]);
    expect(ap).toMatchObject({ status: 'waiting_check', wait_reason: 'adjustment', amount_minor: 20000 });
    expect(await evaluate(ap.id)).toMatchObject({ ok: false, reason: 'not_due' });
    // The admin who made the correction cannot pass it; another admin can.
    expect(await admin(ap.id, 'check', ADMIN)).toEqual({ ok: false, reason: 'same_admin' });
    expect(await admin(ap.id, 'check', ADMIN2)).toEqual({ ok: true, status: 'queued' });
  });

  it('a negative correction never claws back: an unsent payout waits for a person and cannot be passed by a check', async () => {
    const r = await seasoned();
    const p = await earn(r);
    await q(`INSERT INTO public.rider_earnings (rider_id, job_id, amount_minor, currency, kind, corrects_earning_id,
      idempotency_key, reason, created_by, step_up_id) VALUES ($1, $2, -16000, 'NGN', 'adjustment', $3, $4, 'Shorter trip than quoted', $5, $6)`,
    [r.id, p.jobId, p.earningId, `adj-${alnum()}`, ADMIN, randomUUID()]);
    expect(await payout(p.payoutId)).toMatchObject({ status: 'waiting_check', wait_reason: 'adjusted_down', amount_minor: 116000 });
    expect(await admin(p.payoutId, 'check')).toMatchObject({ ok: false, reason: 'not_checkable' });
  });

  it('a negative correction (or cancel_pay) while a transfer is open: the payout is never re-sent when that transfer fails', async () => {
    await topUp(1_000_000);
    const r = await seasoned();
    const correct = (p: { jobId: string; earningId: string }) => q(`INSERT INTO public.rider_earnings (rider_id, job_id, amount_minor,
      currency, kind, corrects_earning_id, idempotency_key, reason, created_by, step_up_id)
      VALUES ($1, $2, -116000, 'NGN', 'adjustment', $3, $4, 'Not delivered: pay cancelled', $5, $6)`,
    [r.id, p.jobId, p.earningId, `adj-${alnum()}`, ADMIN, randomUUID()]);

    // unknown → cancel_pay → verify says failed: parked for a person, no new attempt.
    const a = await earn(r);
    const sa = (await evaluate(a.payoutId)).send;
    expect(await svc('svc_wdp_record_initiate', [sa.attempt_id, 'unknown', null, 'timeout'])).toEqual({ ok: true, status: 'unknown' });
    await correct(a);
    expect((await payout(a.payoutId)).status).toBe('unknown'); // the correction never moves an open payout
    expect((await svc('svc_wdp_apply_result', [sa.reference, null, 'failed', 116000, `verify:failed:${sa.reference}`, 'verify',
      'Transfer failed'])).outcome).toBe('applied');
    expect(await payout(a.payoutId)).toMatchObject({ status: 'waiting_check', wait_reason: 'adjusted_down' });
    expect(await evaluate(a.payoutId)).toMatchObject({ ok: false, reason: 'not_due' });
    expect(await attempts(a.payoutId)).toHaveLength(1);

    // sending → negative correction → the transfer fails: parked, no retry.
    const b = await earn(r);
    const sb = (await evaluate(b.payoutId)).send;
    await correct(b);
    expect((await payout(b.payoutId)).status).toBe('sending');
    expect((await failed(sb.reference, 116000)).outcome).toBe('applied');
    expect(await payout(b.payoutId)).toMatchObject({ status: 'waiting_check', wait_reason: 'adjusted_down', next_attempt_at: null });
    expect(await evaluate(b.payoutId)).toMatchObject({ ok: false, reason: 'not_due' });
    expect(await attempts(b.payoutId)).toHaveLength(1);
    const dueNow = (await asRole('service_role', `SELECT * FROM public.svc_wdp_due(500)`)).map(x => Object.values(x)[0]);
    expect(dueNow).not.toContain(a.payoutId);
    expect(dueNow).not.toContain(b.payoutId);

    // A reversed payout whose earning was corrected down: a desk check puts it back in the queue, and it still waits.
    const c = await earn(r);
    const sc = (await evaluate(c.payoutId)).send;
    await success(sc.reference, 116000);
    await correct(c);
    await svc('svc_wdp_apply_result', [sc.reference, null, 'reversed', 116000, `evt_${randomUUID()}`, 'webhook', 'Bank returned it']);
    expect(await admin(c.payoutId, 'check')).toEqual({ ok: true, status: 'queued' });
    expect(await evaluate(c.payoutId)).toEqual({ ok: true, parked: 'adjusted_down' });
  });

  it('cancel_pay on a job also stops its earlier positive corrections: none is checked or sent, even mid-transfer', async () => {
    await topUp(1_000_000);
    const r = await seasoned();
    const adjust = (p: { jobId: string; earningId: string }, amount: number) => one(`INSERT INTO public.rider_earnings (rider_id, job_id,
      amount_minor, currency, kind, corrects_earning_id, idempotency_key, reason, created_by, step_up_id)
      VALUES ($1, $2, $3, 'NGN', 'adjustment', $4, $5, 'Desk correction for this job', $6, $7) RETURNING id`,
    [r.id, p.jobId, amount, p.earningId, `adj-${alnum()}`, ADMIN, randomUUID()]);
    const payoutOf = async (earningId: string) => (await one(`SELECT id FROM public.rider_payouts WHERE earning_id = $1`, [earningId])).id as string;

    // A +₦500 correction still waiting for its check, then cancel_pay brings the job's net pay to ₦0.
    const a = await earn(r);
    const xa = await payoutOf((await adjust(a, 50000)).id);
    await adjust(a, -166000);
    expect(await payout(xa)).toMatchObject({ status: 'waiting_check', wait_reason: 'adjusted_down' });
    expect(await admin(xa, 'check', ADMIN2)).toMatchObject({ ok: false, reason: 'not_checkable' });
    expect(await payout(a.payoutId)).toMatchObject({ status: 'waiting_check', wait_reason: 'adjusted_down' });

    // The +₦500 is already checked and sending when cancel_pay comes; its transfer fails: parked, no retry, no W-D68.
    const b = await earn(r);
    const xb = await payoutOf((await adjust(b, 50000)).id);
    expect(await admin(xb, 'check', ADMIN2)).toEqual({ ok: true, status: 'queued' });
    const sb = (await evaluate(xb)).send;
    expect(sb).toBeTruthy();
    await adjust(b, -166000);
    expect((await payout(xb)).status).toBe('sending');
    expect((await failed(sb.reference, 50000)).outcome).toBe('applied');
    expect(await payout(xb)).toMatchObject({ status: 'waiting_check', wait_reason: 'adjusted_down' });
    expect(await svc('svc_wdp_claim_notice', [xb, 'failed'])).toBeNull();
    expect(await attempts(xb)).toHaveLength(1);

    // Corrected down first and up afterwards: the later +₦200 is a new decision and is paid after its check.
    const c = await earn(r);
    await adjust(c, -16000);
    const xc = await payoutOf((await adjust(c, 20000)).id);
    expect(await admin(xc, 'check', ADMIN2)).toEqual({ ok: true, status: 'queued' });
    expect((await evaluate(xc)).send).toMatchObject({ amount_minor: 20000 });
  });

  it('a missing payout setting stops every send (fails closed)', async () => {
    await topUp(1_000_000);
    const p = await earn(await seasoned());
    const row = await one(`SELECT * FROM public.delivery_operational_settings WHERE key = 'payout_max_transfer_minor'`);
    await replica(`DELETE FROM public.delivery_operational_settings WHERE key = 'payout_max_transfer_minor'`);
    try {
      expect(await evaluate(p.payoutId)).toEqual({ ok: false, reason: 'settings_missing' });
      expect(await attempts(p.payoutId)).toHaveLength(0);
    } finally {
      await replica(`INSERT INTO public.delivery_operational_settings (key, value, rule, description) VALUES ($1, $2, $3, $4)`,
        [row.key, row.value, row.rule, row.description]);
    }
    expect((await evaluate(p.payoutId)).send).toBeTruthy();
  });

  it('five parallel sends of one payout open exactly one transfer and reserve the float once', async () => {
    await topUp(2_000_000);
    const r = await seasoned();
    const p = await earn(r);
    const res = await Promise.all(Array.from({ length: 5 }, () => evaluate(p.payoutId)));
    expect(res.filter(x => x.send).length).toBe(1);
    expect(res.filter(x => !x.send).every(x => x.reason === 'not_due')).toBe(true);
    expect(await attempts(p.payoutId)).toHaveLength(1);
    const reserves = await q(`SELECT l.amount_minor FROM public.delivery_float_ledger l JOIN public.rider_payout_attempts a ON a.id = l.attempt_id
      WHERE a.payout_id = $1`, [p.payoutId]);
    expect(reserves).toEqual([{ amount_minor: -117000 }]);
  });

  it('five parallel success webhooks pay once; a replayed event id changes nothing; the paid notice is claimed once', async () => {
    await topUp(2_000_000);
    const r = await seasoned();
    const p = await earn(r);
    const s = (await evaluate(p.payoutId)).send;
    // Paystack's retries of one transfer carry the same transfer code.
    const code = `TRF_${alnum()}`;
    const results = await Promise.all(Array.from({ length: 5 }, () => success(s.reference, 116000, undefined, 'webhook', code)));
    expect(results.filter(x => x.outcome === 'applied').length).toBe(1);
    expect(results.filter(x => x.outcome === 'already').length).toBe(4);
    expect(await payout(p.payoutId)).toMatchObject({ status: 'paid' });
    expect((await q(`SELECT count(*)::int AS n FROM public.rider_payout_attempts WHERE payout_id = $1 AND status = 'success'`, [p.payoutId]))[0].n).toBe(1);
    const evt = `evt_${randomUUID()}`;
    expect((await success(s.reference, 116000, evt, 'webhook', code)).outcome).toBe('already');
    expect(await success(s.reference, 116000, evt, 'webhook', code)).toEqual({ ok: true, outcome: 'already' });
    // A different transfer code for the same reference is never taken as paid: a person looks.
    expect((await success(s.reference, 116000, undefined, 'webhook', `TRF_${alnum()}`)).outcome).toBe('conflict');
    const notices = await Promise.all(Array.from({ length: 4 }, () => svc('svc_wdp_claim_notice', [p.payoutId, 'paid'])));
    const sent = notices.filter(Boolean);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ phone: r.phone, amount_minor: 116000, bank_name: 'GTBank', reference: s.reference });
    // A paid payout is never sent again.
    expect(await evaluate(p.payoutId)).toMatchObject({ ok: false, reason: 'not_due' });
  });

  it('a result for an unknown reference or with a different amount changes no payout', async () => {
    await topUp(1_000_000);
    const r = await seasoned();
    const p = await earn(r);
    const s = (await evaluate(p.payoutId)).send;
    expect((await success(`rdrpay_${randomUUID()}_1`, 116000)).outcome).toBe('unknown_reference');
    expect((await success(s.reference, 116001)).outcome).toBe('amount_mismatch');
    expect((await payout(p.payoutId)).status).toBe('sending');
  });
});

describe('daily cap for all riders (Owner 2026-12-14)', () => {
  it('exactly at the cap goes; 1 kobo over waits for a second admin, who may send it over the cap (Owner Q1 = B)', async () => {
    await topUp(2_000_000);
    const r = await seasoned();
    const a = await earn(r, 200000);
    const b = await earn(r, 1);
    const cap = (await today()) + 200000;
    await withSetting('payout_platform_daily_cap_minor', cap, async () => {
      expect((await evaluate(a.payoutId)).send).toBeTruthy();
      expect(await evaluate(b.payoutId)).toEqual({ ok: true, parked: 'platform_daily_cap' });
      expect(await payout(b.payoutId)).toMatchObject({ status: 'waiting_cap', wait_reason: 'platform_daily_cap', cap_released_by: null });
      // No "by 9am" notice: a release has no time.
      expect(await svc('svc_wdp_claim_notice', [b.payoutId, 'waiting'])).toBeNull();
      // A failed transfer gives its amount back to the day, but a capped payout never goes by itself.
      const ref = (await attempts(a.payoutId))[0].reference;
      expect((await failed(ref, 200000)).outcome).toBe('applied');
      expect(await today()).toBe(cap - 200000);
      expect(await evaluate(b.payoutId)).toMatchObject({ ok: false, reason: 'not_due' });
      expect((await asRole('service_role', `SELECT * FROM public.svc_wdp_due(500)`)).map(x => Object.values(x)[0])).not.toContain(b.payoutId);
      // Only a payout at the cap is released; never by an admin who adjusted the earning.
      expect(await admin(a.payoutId, 'release_cap')).toMatchObject({ ok: false, reason: 'not_capped' });
      await q(`INSERT INTO public.rider_earnings (rider_id, job_id, amount_minor, currency, kind, corrects_earning_id, idempotency_key, reason,
        created_by, step_up_id) VALUES ($1, $2, 100, 'NGN', 'adjustment', $3, $4, 'Extra stop on the way back', $5, $6)`,
      [r.id, b.jobId, b.earningId, `adj-${alnum()}`, ADMIN, randomUUID()]);
      expect(await admin(b.payoutId, 'release_cap', ADMIN)).toEqual({ ok: false, reason: 'same_admin' });
      // No room left at all: the release still sends it, over the cap.
      await withSetting('payout_platform_daily_cap_minor', await today(), async () => {
        const before = await today();
        expect(await admin(b.payoutId, 'release_cap', ADMIN2)).toEqual({ ok: true, status: 'queued' });
        expect((await evaluate(b.payoutId)).send).toMatchObject({ amount_minor: 1 });
        expect(await today()).toBe(before + 1);
        const audit = await one(`SELECT action, details FROM public.admin_audit_logs WHERE entity_id = $1`, [b.payoutId]);
        expect(audit).toMatchObject({ action: 'waaiio_delivery_payout_release_cap',
          details: { admin_id: ADMIN2, amount_minor: 1, platform_today_minor: before, platform_daily_cap_minor: before } });
      });
    });
  });

  it('a failure or a reversal clears the release: the payout passes the cap again', async () => {
    await topUp(1_000_000);
    const r = await seasoned();
    const p = await earn(r, 5000);
    await withSetting('payout_platform_daily_cap_minor', await today(), async () => {
      expect(await evaluate(p.payoutId)).toEqual({ ok: true, parked: 'platform_daily_cap' });
      expect(await admin(p.payoutId, 'release_cap')).toEqual({ ok: true, status: 'queued' });
      const s = (await evaluate(p.payoutId)).send;
      await success(s.reference, 5000);
      await svc('svc_wdp_apply_result', [s.reference, null, 'reversed', 5000, `evt_${randomUUID()}`, 'webhook', 'Bank returned it']);
      expect(await payout(p.payoutId)).toMatchObject({ status: 'waiting_check', wait_reason: 'reversed', cap_released_by: null });
      expect(await admin(p.payoutId, 'check')).toEqual({ ok: true, status: 'queued' });
      expect(await evaluate(p.payoutId)).toEqual({ ok: true, parked: 'platform_daily_cap' });
      // A release is for one send: after a failed transfer the retry meets the cap again (P3-2).
      const f = await earn(r, 5000);
      expect(await evaluate(f.payoutId)).toEqual({ ok: true, parked: 'platform_daily_cap' });
      expect(await admin(f.payoutId, 'release_cap')).toEqual({ ok: true, status: 'queued' });
      const sf = (await evaluate(f.payoutId)).send;
      expect(await svc('svc_wdp_record_initiate', [sf.attempt_id, 'rejected', null, 'Invalid recipient'])).toEqual({ ok: true, status: 'retry_wait' });
      expect(await payout(f.payoutId)).toMatchObject({ status: 'retry_wait', cap_released_by: null, cap_released_at: null });
      await due(f.payoutId);
      expect(await evaluate(f.payoutId)).toEqual({ ok: true, parked: 'platform_daily_cap' });
    });
  });

  it('two payouts racing for the last room under the cap: exactly one goes', async () => {
    await topUp(2_000_000);
    const r1 = await seasoned(), r2 = await seasoned();
    const a = await earn(r1, 200000), b = await earn(r2, 200000);
    const cap = (await today()) + 300000;
    await withSetting('payout_platform_daily_cap_minor', cap, async () => {
      const res = await Promise.all([evaluate(a.payoutId), evaluate(b.payoutId)]);
      expect(res.filter(x => x.send).length).toBe(1);
      expect(res.filter(x => x.parked === 'platform_daily_cap').length).toBe(1);
      expect(await today()).toBeLessThanOrEqual(cap);
    });
  });
});

describe('desk checks (WD-F54)', () => {
  it("a new rider's first 3 jobs wait for a check by a different admin; the 4th goes on its own", async () => {
    await topUp(2_000_000);
    await withSetting('payout_first_jobs_checked', 3, async () => {
      const r = await rider();
      const jobs = [];
      for (let i = 0; i < 4; i++) jobs.push(await earn(r, 116000, { involved: [ADMIN] }));
      for (const j of jobs.slice(0, 3)) expect(await evaluate(j.payoutId)).toEqual({ ok: true, parked: 'first_jobs' });
      expect((await evaluate(jobs[3].payoutId)).send).toBeTruthy();
      // The admin who handled the job cannot check it (AT-27b).
      expect(await admin(jobs[0].payoutId, 'check', ADMIN)).toEqual({ ok: false, reason: 'same_admin' });
      expect(await admin(jobs[0].payoutId, 'check', ADMIN2)).toEqual({ ok: true, status: 'queued' });
      expect((await evaluate(jobs[0].payoutId)).send).toBeTruthy();
      expect(await q(`SELECT action FROM public.admin_audit_logs WHERE entity_id = $1`, [jobs[0].payoutId])).toEqual([{ action: 'waaiio_delivery_payout_check' }]);
    });
  });

  it("a rider's automatic payouts over the rider's daily limit wait for a check", async () => {
    await topUp(2_000_000);
    await withSetting('payout_daily_auto_cap_minor', 500000, async () => {
      const r = await seasoned();
      const a = await earn(r, 300000), b = await earn(r, 300000);
      expect((await evaluate(a.payoutId)).send).toBeTruthy();
      expect(await evaluate(b.payoutId)).toEqual({ ok: true, parked: 'rider_daily_cap' });
      expect(await admin(b.payoutId, 'check')).toEqual({ ok: true, status: 'queued' });
      expect((await evaluate(b.payoutId)).send).toBeTruthy();
    });
  });

  it('pay from a phone-confirmed job waits for the two-person hold to clear', async () => {
    await topUp(1_000_000);
    const r = await seasoned();
    const p = await earn(r);
    await replica(`INSERT INTO public.waaiio_delivery_holds (job_id, kind, earning_id, reason, involved_admins)
      VALUES ($1, 'rider_pay', $2, 'confirmed_by_phone', $3)`, [p.jobId, p.earningId, [ADMIN]]);
    expect(await evaluate(p.payoutId)).toEqual({ ok: true, parked: 'two_person' });
    expect(await svc('svc_wdp_claim_notice', [p.payoutId, 'waiting'])).toMatchObject({ phone: r.phone, amount_minor: 116000 });
    expect(await svc('svc_wdp_claim_notice', [p.payoutId, 'waiting'])).toBeNull();
    await replica(`UPDATE public.waaiio_delivery_holds SET cleared_by = $2, cleared_at = now(), clear_step_up_id = $3, outcome = 'released' WHERE earning_id = $1`,
      [p.earningId, ADMIN2, randomUUID()]);
    expect((await asRole('service_role', `SELECT * FROM public.svc_wdp_due(500)`)).map(x => Object.values(x)[0])).toContain(p.payoutId);
    expect((await evaluate(p.payoutId)).send).toBeTruthy();
  });

  it('parked payouts never fill the batch: 25 waiting for a bank hold or an account do not hide a new payout', async () => {
    await topUp(1_000_000);
    const held = await rider({ account: 'on_hold' });
    const none = await rider({ account: 'none' });
    const parked: string[] = [];
    for (let i = 0; i < 25; i++) {
      const p = await earn(i % 2 ? held : none);
      expect((await evaluate(p.payoutId)).parked).toBe(i % 2 ? 'bank_hold' : 'no_account');
      parked.push(p.payoutId);
    }
    const fresh = await earn(await seasoned());
    const listed = async (n: number) => (await asRole('service_role', `SELECT * FROM public.svc_wdp_due(${n})`)).map(x => Object.values(x)[0]);
    let ids = await listed(500);
    expect(ids).toContain(fresh.payoutId);
    expect(ids.filter(id => parked.includes(id as string))).toEqual([]);
    // They come back once what parked them changed: the hold is over, an account exists.
    await replica(`UPDATE public.rider_payout_accounts SET hold_until = now() - interval '1 minute' WHERE id = $1`, [held.account]);
    ids = await listed(500);
    expect(parked.filter((_, i) => i % 2).every(id => ids.includes(id))).toBe(true);
    expect(parked.filter((_, i) => !(i % 2)).some(id => ids.includes(id))).toBe(false);
  });

  it('no account, a new account in its 48-hour hold, and a transfer over the largest job pay all wait', async () => {
    await topUp(1_000_000);
    const none = await rider({ account: 'none' });
    expect(await evaluate((await earn(none)).payoutId)).toEqual({ ok: true, parked: 'no_account' });
    const held = await rider({ account: 'on_hold' });
    const h = await earn(held);
    expect(await evaluate(h.payoutId)).toEqual({ ok: true, parked: 'bank_hold' });
    await replica(`UPDATE public.rider_payout_accounts SET hold_until = now() - interval '1 minute' WHERE id = $1`, [held.account]);
    expect((await evaluate(h.payoutId)).send).toBeTruthy();
    expect((await one(`SELECT status FROM public.rider_payout_accounts WHERE id = $1`, [held.account])).status).toBe('active');
    const big = await seasoned();
    expect(await evaluate((await earn(big, 364001)).payoutId)).toEqual({ ok: true, parked: 'over_max' });
  });
});

describe('results (WD-F55)', () => {
  it('retried after 5 then 30 minutes with a new reference; the desk takes over after the 3rd failure; one reopen', async () => {
    await topUp(2_000_000);
    const r = await seasoned();
    const p = await earn(r);
    const start = await available();
    let s = (await evaluate(p.payoutId)).send;
    expect(await svc('svc_wdp_record_initiate', [s.attempt_id, 'rejected', null, 'Invalid recipient'])).toEqual({ ok: true, status: 'retry_wait' });
    let row = await payout(p.payoutId);
    expect(Math.round((new Date(row.next_attempt_at).getTime() - Date.now()) / 60000)).toBe(5);
    expect(await available()).toBe(start);
    expect(await evaluate(p.payoutId)).toMatchObject({ ok: false, reason: 'not_due' });
    await due(p.payoutId);
    s = (await evaluate(p.payoutId)).send;
    expect(s.reference).toBe(`rdrpay_${p.payoutId}_2`);
    expect((await failed(s.reference, 116000)).outcome).toBe('applied');
    row = await payout(p.payoutId);
    expect(Math.round((new Date(row.next_attempt_at).getTime() - Date.now()) / 60000)).toBe(30);
    expect(await svc('svc_wdp_claim_notice', [p.payoutId, 'failed'])).toMatchObject({ phone: r.phone, amount_minor: 116000 });
    await due(p.payoutId);
    s = (await evaluate(p.payoutId)).send;
    expect((await failed(s.reference, 116000)).outcome).toBe('applied');
    expect(await payout(p.payoutId)).toMatchObject({ status: 'failed_final', failed_attempts: 3 });
    expect(await evaluate(p.payoutId)).toMatchObject({ ok: false, reason: 'not_due' });
    expect(await available()).toBe(start);
    expect(await admin(p.payoutId, 'reopen')).toEqual({ ok: true, status: 'queued' });
    expect((await evaluate(p.payoutId)).send.reference).toBe(`rdrpay_${p.payoutId}_4`);
  });

  it('an unknown result is never re-sent blindly: verified by reference, then paid', async () => {
    await topUp(1_000_000);
    const r = await seasoned();
    const p = await earn(r);
    const s = (await evaluate(p.payoutId)).send;
    expect(await svc('svc_wdp_record_initiate', [s.attempt_id, 'unknown', null, 'timeout'])).toEqual({ ok: true, status: 'unknown' });
    expect(await evaluate(p.payoutId)).toMatchObject({ ok: false, reason: 'not_due' });
    const stale = await asRole('service_role', `SELECT * FROM public.svc_wdp_stale(500)`);
    expect(stale.map(x => x.reference)).toContain(s.reference);
    // Rotation: handed out once, it waits 5 minutes before it is handed out again.
    expect((await asRole('service_role', `SELECT * FROM public.svc_wdp_stale(500)`)).map(x => x.reference)).not.toContain(s.reference);
    expect((await success(s.reference, 116000, `verify:${s.reference}:success`, 'verify')).outcome).toBe('applied');
    expect((await payout(p.payoutId)).status).toBe('paid');
    // A send with no answer for 10 minutes becomes unknown.
    const p2 = await earn(r);
    const s2 = (await evaluate(p2.payoutId)).send;
    await replica(`UPDATE public.rider_payout_attempts SET sent_at = now() - interval '11 minutes' WHERE id = $1`, [s2.attempt_id]);
    await asRole('service_role', `SELECT * FROM public.svc_wdp_stale(500)`);
    expect((await payout(p2.payoutId)).status).toBe('unknown');
  });

  it('a reversal credits the float and sends the payout back to a desk check, never re-sent on its own', async () => {
    await topUp(1_000_000);
    const r = await seasoned();
    const p = await earn(r);
    const s = (await evaluate(p.payoutId)).send;
    await success(s.reference, 116000);
    const before = await available();
    const rev = await svc('svc_wdp_apply_result', [s.reference, null, 'reversed', 116000, `evt_${randomUUID()}`, 'webhook', 'Bank returned it']);
    expect(rev.outcome).toBe('applied');
    expect(await available()).toBe(before + 117000);
    expect(await payout(p.payoutId)).toMatchObject({ status: 'waiting_check', wait_reason: 'reversed', paid_at: null });
    expect(await evaluate(p.payoutId)).toMatchObject({ ok: false, reason: 'not_due' });
    expect(await admin(p.payoutId, 'check')).toEqual({ ok: true, status: 'queued' });
    expect((await evaluate(p.payoutId)).send.reference).toBe(`rdrpay_${p.payoutId}_2`);
  });
});

describe('switch and isolation', () => {
  it('payouts follow the main switch only: off sends nothing, and the rider sign-up switch never turns them on', async () => {
    await topUp(1_000_000);
    const r = await seasoned();
    const p = await earn(r);
    const signup = await one(`SELECT 1 AS x FROM public.delivery_operational_settings WHERE key = 'waaiio_delivery_rider_signup_enabled'`);
    await withSetting('waaiio_delivery_enabled', false, async () => {
      const go = async () => {
        expect(await evaluate(p.payoutId)).toEqual({ ok: false, reason: 'platform_off' });
        expect(await asRole('service_role', `SELECT * FROM public.svc_wdp_due(500)`)).toEqual([]);
      };
      if (signup) await withSetting('waaiio_delivery_rider_signup_enabled', true, go); else await go();
    });
    expect((await evaluate(p.payoutId)).send).toBeTruthy();
  });

  it('MY PAY shows only the sender’s own pay and bank (last 4 only); anyone else gets nothing', async () => {
    const a = await seasoned(), b = await seasoned();
    await earn(a, 116000);
    await earn(b, 50000);
    const sa = await svc('svc_wdp_statement', [a.phone]);
    expect(sa.payouts.map((x: Row) => x.amount_minor)).toEqual([116000]);
    expect(sa.account).toMatchObject({ bank_name: 'GTBank', status: 'active' });
    expect(sa.account.last4).toMatch(/^\d{4}$/);
    expect(JSON.stringify(sa)).not.toContain('RCP_');
    expect((await svc('svc_wdp_statement', [b.phone])).payouts.map((x: Row) => x.amount_minor)).toEqual([50000]);
    expect(await svc('svc_wdp_statement', [phone()])).toBeNull();
  });
});

describe('rollback', () => {
  it('is refused while payout records exist', async () => {
    const c = await pool.connect();
    try {
      await expect(c.query(ROLLBACK)).rejects.toThrow(/payout or float records exist/);
      await c.query('ROLLBACK');
    } finally { c.release(); }
    expect((await one(`SELECT to_regclass('public.rider_payouts') IS NOT NULL AS ok`)).ok).toBe(true);
  });
});
