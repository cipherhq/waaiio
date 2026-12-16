/**
 * M635: Waaiio Delivery — manual rider payments (M631) follow-up (Owner "Fix it next", 2026-12-16).
 *
 * Real PostgreSQL, every migration replayed (a clone of the catalog oracle's database, which already has M635). M635
 * is applied again in beforeAll: a re-run changes nothing. Riders, accounts, jobs and earnings are stored rows as in
 * the M631 suite; every action goes through the public.svc_* wrappers as service_role with a real step-up row.
 *
 *   catalog    the four replaced functions keep their attributes and grants; the new helpers have no app-role
 *              EXECUTE; wdmp_lock_payouts is M631's; the bank reference index ignores letter case
 *   hold       a recorded, unconfirmed manual payment holds the earning's automatic payout (and its adjustment's);
 *              cancel lets it go on from where it was; confirm closes it
 *   reference  one bank reference whatever its letter case
 *   locks      confirm locks the earnings: a correction or a hold written meanwhile waits, and is then seen
 *   lock order the real correction paths (svc_wdr_adjust_earning, the desk's cancel_pay) racing confirm and record:
 *              one waits for the other, never a deadlock (both take the earning row before the payout lock)
 *   reopened   a retry_wait payout, and a failed_final one an admin reopens, stay held while a payment waits
 *   hold added between record and confirm: confirmation refused until a different admin clears it
 *   rollback   exact: the M624/M631 bodies come back (the pre-M635 checksums), and M635 re-applies
 * Fails, never skips, without its disposable local database.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stableStringify } from '@/lib/admin-step-up';
import { payoutStepUpParams, topUpDecideStepUpParams, topUpRecordStepUpParams } from '@/lib/waaiio-delivery/payouts/step-up';
import { manualPayDecideStepUpParams, manualPayRecordStepUpParams } from '@/lib/waaiio-delivery/payouts/manual-step-up';
import { adjustStepUpParams } from '@/lib/waaiio-delivery/riders/step-up-params';
import { deskStepUpParams } from '@/lib/waaiio-delivery/desk-step-up';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the M635 tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const read = (f: string) => readFileSync(join(process.cwd(), f), 'utf8');
const MIGRATION = read('supabase/migrations/635_waaiio_delivery_manual_pay_hold.sql');
const ROLLBACK = read('docs/ops/635-waaiio-delivery-manual-pay-hold-rollback.sql');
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
const SESSION = 'sess-635';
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
  await q(`INSERT INTO auth.users (id, email, raw_app_meta_data) VALUES ($1, 'a635@test.example', '{"role":"admin"}'),
    ($2, 'b635@test.example', '{"role":"finance"}'), ($3, 'c635@test.example', '{"role":"admin"}') ON CONFLICT (id) DO NOTHING`,
  [ADMIN, FINANCE, THIRD]);
  await q(`INSERT INTO public.profiles (id, email) VALUES ($1, 'a635@test.example'), ($2, 'b635@test.example'), ($3, 'c635@test.example')
    ON CONFLICT (id) DO NOTHING`, [ADMIN, FINANCE, THIRD]);
  LAGOS = (await one(`UPDATE public.delivery_cities SET active = true, centre_lat = 6.5244, centre_lng = 3.3792, radius_km = 40,
    timezone = 'Africa/Lagos' WHERE slug = 'lagos' RETURNING id`)).id;
  await setting('payout_first_jobs_checked', 0);
});
afterAll(async () => { await pool?.end(); });

/** Automatic payouts switched on, with float, for the body only. */
async function switchedOn(body: () => Promise<void>) {
  await setting('waaiio_delivery_enabled', true);
  try { await topUp(5_000_000); await body(); } finally { await setting('waaiio_delivery_enabled', false); }
}
/** A two-person hold written the normal way (its foreign key to the earning is checked, as in production). */
const holdOn = (c: pg.PoolClient | pg.Pool, e: { jobId: string; earningId: string }) =>
  c.query(`INSERT INTO public.waaiio_delivery_holds (job_id, kind, earning_id, reason, involved_admins)
    VALUES ($1, 'rider_pay', $2, 'claim_not_delivered', $3)`, [e.jobId, e.earningId, [THIRD]]);
const clearHold = (earningId: string) => replica(`UPDATE public.waaiio_delivery_holds SET cleared_by = $2, cleared_at = now(),
  clear_step_up_id = $3, outcome = 'released' WHERE earning_id = $1 AND cleared_at IS NULL`, [earningId, ADMIN, randomUUID()]);
/** Waits until at least n other sessions are waiting for a lock. */
async function someoneWaitsForALock(n = 1) {
  for (let i = 0; i < 100; i++) {
    const w = await one(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
    if (w.n >= n) return true;
    await new Promise(res => setTimeout(res, 50));
  }
  return false;
}
/**
 * Holds an uncommitted earning with this idempotency key (a positive adjustment of another earning), so a correction
 * that uses the key stops at its INSERT: after it has locked the corrected earning's row and before the M624 trigger
 * takes private.wdp_lock(). That is the moment the old lock order deadlocked.
 */
async function blockKey(r: { id: string }, key: string) {
  const other = await earn(r);
  const c = await pool.connect();
  await c.query('BEGIN');
  await c.query(`INSERT INTO public.rider_earnings (rider_id, job_id, amount_minor, currency, kind, corrects_earning_id,
    idempotency_key, reason, created_by, step_up_id) VALUES ($1, $2, 100, 'NGN', 'adjustment', $3, $4, 'Blocks the key for this test', $5, $6)`,
  [r.id, other.jobId, other.earningId, key, THIRD, randomUUID()]);
  return { release: async () => { await c.query('ROLLBACK'); c.release(); } };
}
/** The real admin correction (M605), with its step-up. */
async function adjust(earningId: string, amount: number, key: string, who = THIRD) {
  const reason = 'Customer said it never came';
  const step = await stepUp('delivery_rider_adjust', earningId, adjustStepUpParams(amount, key, reason), who);
  return svc('svc_wdr_adjust_earning', [who, SESSION, earningId, amount, reason, key, step]);
}
/** The desk clears a "not delivered" hold and cancels the pay (M617): an adjustment brings the job pay to zero. */
async function deskCancelPay(jobId: string, holdId: string, who = ADMIN) {
  const note = 'Rider left it at the wrong gate', args = { hold_id: holdId, decision: 'cancel_pay' };
  const step = await stepUp('delivery_desk_action', jobId, deskStepUpParams('clear_hold', jobId, note, args), who);
  return svc('svc_wdj_desk', [who, SESSION, step, jobId, 'clear_hold', JSON.stringify({ ...args, note })]);
}

const SIGS = {
  evaluate: 'private.wdp_evaluate(uuid, bigint)', due: 'private.wdp_due(integer)',
  record: 'private.wdmp_record(uuid, text, uuid, uuid, uuid[], bigint, text, date, text, text)',
  decide: 'private.wdmp_decide(uuid, text, uuid, uuid, text, text)',
  lockEarnings: 'private.wdmp_lock_earnings(uuid[])', pending: 'private.wdmp_pending(uuid)',
};
/** md5(prosrc) of the M624/M631 bodies M635 replaces, and of wdmp_lock_payouts, which it leaves as M631 wrote it. */
const BEFORE_M635 = {
  'private.wdp_evaluate(uuid,bigint)': '1a6864fc199813354f4e6ca010549db3',
  'private.wdp_due(integer)': 'cda793151d8cf47bae446a7dc18ead97',
  'private.wdmp_record(uuid,text,uuid,uuid,uuid[],bigint,text,date,text,text)': '091bf1f9d0609fe05c3505c8b4f3e9b8',
  'private.wdmp_decide(uuid,text,uuid,uuid,text,text)': 'dc1f96c03c216bcc8f7bb83e5eeaccd2',
  'private.wdmp_lock_payouts(uuid[])': '2ae11c00b8362e26563e4523c0014821',
};
const bodies = async (c: pg.PoolClient | pg.Pool) => Object.fromEntries((await c.query(`SELECT p.oid::regprocedure::text AS s, md5(p.prosrc) AS h
  FROM pg_proc p WHERE p.oid = ANY ($1::regprocedure[])`, [Object.keys(BEFORE_M635)])).rows.map(x => [x.s, x.h]));

describe('catalog', () => {
  it('the replaced functions keep SECURITY DEFINER/INVOKER, search_path and grants; the new helpers have no app-role EXECUTE', async () => {
    const rows = await q(`SELECT p.oid::regprocedure::text AS sig, p.prosecdef AS definer, p.proconfig::text AS cfg, p.provolatile AS vol,
        has_function_privilege('anon', p.oid, 'EXECUTE') AS anon, has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth,
        has_function_privilege('service_role', p.oid, 'EXECUTE') AS svc, p.prosrc LIKE '%M635%' AS marked
      FROM pg_proc p WHERE p.oid = ANY ($1::regprocedure[]) ORDER BY 1`, [Object.values(SIGS)]);
    const by = Object.fromEntries(rows.map(r => [r.sig, r]));
    for (const s of Object.values(SIGS)) {
      const r = by[s.replace(/, /g, ',')];
      expect(r, s).toBeTruthy();
      expect(r.cfg).toBe('{"search_path=\\"\\""}');
      expect([r.anon, r.auth, r.marked]).toEqual([false, false, true]);
    }
    expect(by['private.wdp_evaluate(uuid,bigint)']).toMatchObject({ definer: true, vol: 'v', svc: true });
    expect(by['private.wdp_due(integer)']).toMatchObject({ definer: true, vol: 's', svc: true });
    expect(by['private.wdmp_record(uuid,text,uuid,uuid,uuid[],bigint,text,date,text,text)']).toMatchObject({ definer: true, svc: true });
    expect(by['private.wdmp_decide(uuid,text,uuid,uuid,text,text)']).toMatchObject({ definer: true, vol: 'v', svc: true });
    expect(by['private.wdmp_lock_earnings(uuid[])']).toMatchObject({ definer: false, vol: 'v', svc: false });
    expect(by['private.wdmp_pending(uuid)']).toMatchObject({ definer: false, vol: 's', svc: false });
    // The service_role wrappers are unchanged: still the only way in.
    for (const w of ['public.svc_wdp_evaluate(uuid, bigint)', 'public.svc_wdp_due(integer)',
      'public.svc_wdmp_record(uuid, text, uuid, uuid, uuid[], bigint, text, date, text, text)',
      'public.svc_wdmp_decide(uuid, text, uuid, uuid, text, text)']) {
      expect(await one(`SELECT has_function_privilege('authenticated', $1::regprocedure, 'EXECUTE') AS a,
        has_function_privilege('service_role', $1::regprocedure, 'EXECUTE') AS s`, [w])).toEqual({ a: false, s: true });
    }
    // wdmp_lock_payouts is not replaced: still M631's body (it runs after private.wdp_lock(), as M631 says).
    expect((await bodies(pool))['private.wdmp_lock_payouts(uuid[])']).toBe(BEFORE_M635['private.wdmp_lock_payouts(uuid[])']);
  });

  it('the bank reference index is unique on lower(bank_reference) for live payments; the case-sensitive one is gone', async () => {
    expect(await one(`SELECT to_regclass('public.rider_manual_payments_reference') IS NULL AS old_gone,
      (SELECT indisunique FROM pg_index WHERE indexrelid = to_regclass('public.rider_manual_payments_reference_ci')) AS uniq,
      pg_get_indexdef(to_regclass('public.rider_manual_payments_reference_ci')) AS def`)).toEqual({
      old_gone: true, uniq: true,
      def: "CREATE UNIQUE INDEX rider_manual_payments_reference_ci ON public.rider_manual_payments USING btree (lower(bank_reference)) WHERE ((kind = 'payment'::text) AND (status <> 'cancelled'::text))",
    });
  });
});

describe('a recorded manual payment holds the automatic payout', () => {
  it('not due and not sent while it waits for confirmation; the payout is left as it was; other earnings still go', async () => {
    await switchedOn(async () => {
      const r = await rider();
      const held = await earn(r), free = await earn(r);
      const rec = await record(r.id, [held.earningId], 350000);
      expect(rec.ok).toBe(true);
      const before = await payout(held.payoutId);
      expect(await due()).not.toContain(held.payoutId);
      expect(await due()).toContain(free.payoutId);
      expect(await evaluate(held.payoutId)).toEqual({ ok: false, reason: 'manual_pending', status: 'queued' });
      const after = await payout(held.payoutId);
      expect([after.status, after.updated_at, after.last_evaluated_at]).toEqual([before.status, before.updated_at, before.last_evaluated_at]);
      expect((await q(`SELECT 1 FROM public.rider_payout_attempts WHERE payout_id = $1`, [held.payoutId])).length).toBe(0);
      expect((await q(`SELECT 1 FROM public.rider_payout_log WHERE payout_id = $1 AND action <> 'created'`, [held.payoutId])).length).toBe(0);
      // The other earning of the same rider is not held.
      expect((await evaluate(free.payoutId)).send?.payout_id).toBe(free.payoutId);
    });
  });

  it('a positive correction of the covered earning is held too, until the payment is decided', async () => {
    await switchedOn(async () => {
      const r = await rider();
      const e = await earn(r);
      const rec = await record(r.id, [e.earningId], 350000);
      const adj = await correct(r, e, 50000);
      const adjPayout = (await one(`SELECT id FROM public.rider_payouts WHERE earning_id = $1`, [adj])).id;
      // A positive adjustment always waits for a desk check (M624); once checked it is queued, and still held.
      const note = 'Desk looked at this payout';
      expect((await svc('svc_wdp_admin', [FINANCE, SESSION, await stepUp('delivery_desk_action', adjPayout,
        payoutStepUpParams('check', adjPayout, note), FINANCE), adjPayout, 'check', note])).ok).toBe(true);
      expect(await due()).not.toContain(adjPayout);
      expect(await evaluate(adjPayout)).toEqual({ ok: false, reason: 'manual_pending', status: 'queued' });
      expect((await decide(rec.payment_id, 'cancel')).ok).toBe(true);
      expect(await due()).toContain(adjPayout);
    });
  });

  it('cancel lets the payout go on from where it was: due again and sent', async () => {
    await switchedOn(async () => {
      const r = await rider();
      const e = await earn(r);
      const rec = await record(r.id, [e.earningId], 350000);
      expect(await evaluate(e.payoutId)).toMatchObject({ ok: false, reason: 'manual_pending' });
      expect(await decide(rec.payment_id, 'cancel')).toEqual({ ok: true, status: 'cancelled' });
      expect(await due()).toContain(e.payoutId);
      const sent = await evaluate(e.payoutId);
      expect(sent.send).toMatchObject({ payout_id: e.payoutId, amount_minor: 350000 });
      expect((await payout(e.payoutId)).status).toBe('sending');
    });
  });

  it('a payout parked before the payment was recorded keeps its place and reason while held', async () => {
    await switchedOn(async () => {
      const r = await rider();
      const e = await earn(r);
      await replica(`UPDATE public.rider_payouts SET status = 'waiting_float', wait_reason = 'float_short', waiting_since = now() WHERE id = $1`,
        [e.payoutId]);
      const rec = await record(r.id, [e.earningId], 350000);
      expect(await due()).not.toContain(e.payoutId);
      expect(await evaluate(e.payoutId)).toEqual({ ok: false, reason: 'manual_pending', status: 'waiting_float' });
      expect(await payout(e.payoutId)).toMatchObject({ status: 'waiting_float', wait_reason: 'float_short' });
      expect((await decide(rec.payment_id, 'cancel')).ok).toBe(true);
      expect(await due()).toContain(e.payoutId);
    });
  });

  it('confirm closes the held payout as paid_manually; it is never sent', async () => {
    await switchedOn(async () => {
      const r = await rider();
      const e = await earn(r);
      const rec = await record(r.id, [e.earningId], 350000);
      expect(await decide(rec.payment_id, 'confirm')).toMatchObject({ ok: true, status: 'confirmed', closed_payouts: 1 });
      expect(await due()).not.toContain(e.payoutId);
      expect(await evaluate(e.payoutId)).toMatchObject({ ok: false, reason: 'not_due', status: 'paid_manually' });
    });
  });

  it('a send racing a record: either the transfer opens first and the record is refused, or the record holds it', async () => {
    await switchedOn(async () => {
      const r = await rider();
      const e = await earn(r);
      const [sent, rec] = await Promise.all([evaluate(e.payoutId), record(r.id, [e.earningId], 350000)]);
      if (rec.ok) {
        expect(sent).toMatchObject({ ok: false, reason: 'manual_pending' });
        expect((await payout(e.payoutId)).status).toBe('queued');
      } else {
        expect(rec.reason).toBe('auto_payout_open');
        expect(sent.send).toBeTruthy();
      }
    });
  });
});

describe('one bank reference whatever its letter case', () => {
  it('a reference already used in another case is refused; a cancelled one frees it; the index refuses a direct write too', async () => {
    const r = await rider();
    const a = await earn(r), b = await earn(r);
    const ref = `TRF-${alnum().toUpperCase()}`;
    const first = await record(r.id, [a.earningId], 350000, { ref });
    expect(first.ok).toBe(true);
    expect(await record(r.id, [b.earningId], 350000, { ref: ref.toLowerCase() })).toEqual({ ok: false, reason: 'duplicate_reference' });
    expect(await record(r.id, [b.earningId], 350000, { ref: `trf-${ref.slice(4)}` })).toEqual({ ok: false, reason: 'duplicate_reference' });
    await expect(replica(`INSERT INTO public.rider_manual_payments (rider_id, kind, amount_minor, currency, bank_reference, paid_on,
        recorded_by, record_step_up_id) VALUES ($1, 'payment', 100, 'NGN', $2, current_date, $3, $4)`,
      [r.id, ref.toLowerCase(), ADMIN, randomUUID()])).rejects.toThrow(/rider_manual_payments_reference_ci/);
    expect((await decide(first.payment_id, 'cancel')).ok).toBe(true);
    expect((await record(r.id, [b.earningId], 350000, { ref: ref.toLowerCase() })).ok).toBe(true);
  });
});

describe('confirmation locks the earnings it re-checks', () => {
  it('a correction written meanwhile (a new payout, not a change to the old one): confirmation waits for it, then sees it and is refused', async () => {
    const r = await rider();
    const e = await earn(r);
    const rec = await record(r.id, [e.earningId], 350000);
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`INSERT INTO public.rider_earnings (rider_id, job_id, amount_minor, currency, kind, corrects_earning_id,
        idempotency_key, reason, created_by, step_up_id) VALUES ($1, $2, 50000, 'NGN', 'adjustment', $3, $4, 'Correction for this delivery job', $5, $6)`,
      [r.id, e.jobId, e.earningId, `adj-${alnum()}`, THIRD, randomUUID()]);
      const confirming = decide(rec.payment_id, 'confirm');
      expect(await someoneWaitsForALock()).toBe(true);
      await c.query('COMMIT');
      expect(await confirming).toMatchObject({ ok: false, reason: 'changed_since_recorded', earning_id: e.earningId });
    } finally { c.release(); }
    expect((await payment(rec.payment_id)).status).toBe('awaiting_confirmation');
    expect((await payout(e.payoutId)).status).not.toBe('paid_manually');
  });

  it('while a confirmation holds its locks, a correction or a hold on those earnings waits; afterwards it is owed on its own', async () => {
    const r = await rider();
    const e = await earn(r);
    const rec = await record(r.id, [e.earningId], 350000);
    const step = await stepUp('delivery_desk_action', rec.payment_id, manualPayDecideStepUpParams('confirm', rec.payment_id, '', 0), FINANCE);
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SET LOCAL ROLE service_role');
      const res = (await c.query(`SELECT public.svc_wdmp_decide($1, $2, $3, $4, 'confirm', '') AS r`, [FINANCE, SESSION, step, rec.payment_id])).rows[0].r;
      expect(res).toMatchObject({ ok: true, closed_payouts: 1 });
      // Still inside the confirming transaction: other writers to these earnings wait.
      const w = await pool.connect();
      try {
        await w.query(`BEGIN; SET LOCAL lock_timeout = '300ms'`);
        await expect(w.query(`INSERT INTO public.rider_earnings (rider_id, job_id, amount_minor, currency, kind, corrects_earning_id,
          idempotency_key, reason, created_by, step_up_id) VALUES ($1, $2, 25000, 'NGN', 'adjustment', $3, $4, 'Correction for this delivery job', $5, $6)`,
        [r.id, e.jobId, e.earningId, `adj-${alnum()}`, THIRD, randomUUID()])).rejects.toThrow(/lock timeout/);
      } finally { await w.query('ROLLBACK').catch(() => undefined); w.release(); }
      const h = await pool.connect();
      try {
        await h.query(`BEGIN; SET LOCAL lock_timeout = '300ms'`);
        await expect(holdOn(h, e)).rejects.toThrow(/lock timeout/);
      } finally { await h.query('ROLLBACK').catch(() => undefined); h.release(); }
      await c.query('COMMIT');
    } finally { c.release(); }
    expect((await payout(e.payoutId)).status).toBe('paid_manually');
    // After the confirmation, a new correction is its own payout (owed separately), never closed by it.
    const adj = await correct(r, e, 25000);
    const adjPayout = await one(`SELECT status, wait_reason FROM public.rider_payouts WHERE earning_id = $1`, [adj]);
    expect(adjPayout).toEqual({ status: 'waiting_check', wait_reason: 'adjustment' });
    expect((await q(`SELECT 1 FROM public.rider_manual_payment_closures WHERE payment_id = $1`, [rec.payment_id])).length).toBe(1);
  });
});

describe('a hold added between record and confirm', () => {
  it('confirmation is refused (on_hold) and nothing closes; after a different admin clears it, confirmation goes through', async () => {
    const r = await rider();
    const e = await earn(r);
    const rec = await record(r.id, [e.earningId], 350000);
    await holdOn(pool, e);
    expect(await decide(rec.payment_id, 'confirm')).toEqual({ ok: false, reason: 'on_hold', earning_id: e.earningId });
    expect((await payment(rec.payment_id)).status).toBe('awaiting_confirmation');
    expect((await payout(e.payoutId)).status).toBe('queued');
    expect((await q(`SELECT 1 FROM public.rider_manual_payment_closures WHERE payment_id = $1`, [rec.payment_id])).length).toBe(0);
    await clearHold(e.earningId);
    expect(await decide(rec.payment_id, 'confirm')).toMatchObject({ ok: true, status: 'confirmed', closed_payouts: 1 });
  });

  it('a hold written while the confirmation runs: one of the two waits for the other; never confirmed past an uncleared hold', async () => {
    const r = await rider();
    const e = await earn(r);
    const rec = await record(r.id, [e.earningId], 350000);
    const h = await pool.connect();
    try {
      await h.query('BEGIN');
      await holdOn(h, e);
      const confirming = decide(rec.payment_id, 'confirm');
      expect(await someoneWaitsForALock()).toBe(true);
      await h.query('COMMIT');
      expect(await confirming).toEqual({ ok: false, reason: 'on_hold', earning_id: e.earningId });
    } finally { h.release(); }
    expect((await payout(e.payoutId)).status).toBe('queued');
  });
});

describe('one lock order with the real correction paths: never a deadlock', () => {
  it('svc_wdr_adjust_earning (negative) racing confirm: confirmation waits for the correction, then refuses changed_since_recorded', async () => {
    const r = await rider();
    const e = await earn(r);
    const rec = await record(r.id, [e.earningId], 350000);
    const key = `adj-${alnum()}`;
    const blocker = await blockKey(r, key);
    let adjusting: Promise<any> | undefined, confirming: Promise<any> | undefined;
    try {
      adjusting = adjust(e.earningId, -100000, key);
      expect(await someoneWaitsForALock(1)).toBe(true); // the correction holds the earning row, stopped before wdp_lock
      confirming = decide(rec.payment_id, 'confirm');
      expect(await someoneWaitsForALock(2)).toBe(true); // the confirmation waits too
    } finally { await blocker.release(); }
    expect(await adjusting).toMatchObject({ replayed: false });
    expect(await confirming).toMatchObject({ ok: false, reason: 'changed_since_recorded', earning_id: e.earningId,
      unpaid_minor: 250000, recorded_minor: 350000 });
    expect((await payment(rec.payment_id)).status).toBe('awaiting_confirmation');
    expect((await payout(e.payoutId)).status).toBe('waiting_check');
  });

  it('svc_wdr_adjust_earning (negative) racing record: the record waits for the correction, then sees it', async () => {
    const r = await rider();
    const e = await earn(r);
    const key = `adj-${alnum()}`;
    const blocker = await blockKey(r, key);
    let adjusting: Promise<any> | undefined, recording: Promise<any> | undefined;
    try {
      adjusting = adjust(e.earningId, -100000, key);
      expect(await someoneWaitsForALock(1)).toBe(true);
      recording = record(r.id, [e.earningId], 350000);
      expect(await someoneWaitsForALock(2)).toBe(true);
    } finally { await blocker.release(); }
    expect(await adjusting).toMatchObject({ replayed: false });
    // The record saw the correction: 250000 is unpaid now, so 350000 needs a reason for the extra.
    expect(await recording).toEqual({ ok: false, reason: 'over_reason_required', unpaid_minor: 250000 });
    expect((await q(`SELECT 1 FROM public.rider_manual_payments WHERE rider_id = $1`, [r.id])).length).toBe(0);
  });

  it('a correction that starts while a confirmation holds the earnings waits for it, and is then applied on its own', async () => {
    const r = await rider();
    const e = await earn(r);
    const rec = await record(r.id, [e.earningId], 350000);
    const step = await stepUp('delivery_desk_action', rec.payment_id, manualPayDecideStepUpParams('confirm', rec.payment_id, '', 0), FINANCE);
    const c = await pool.connect();
    let adjusting: Promise<any> | undefined;
    try {
      await c.query('BEGIN');
      await c.query('SET LOCAL ROLE service_role');
      const res = (await c.query(`SELECT public.svc_wdmp_decide($1, $2, $3, $4, 'confirm', '') AS r`, [FINANCE, SESSION, step, rec.payment_id])).rows[0].r;
      expect(res).toMatchObject({ ok: true, closed_payouts: 1 });
      adjusting = adjust(e.earningId, -100000, `adj-${alnum()}`);
      expect(await someoneWaitsForALock(1)).toBe(true);
      await c.query('COMMIT');
    } finally { c.release(); }
    expect(await adjusting).toMatchObject({ replayed: false });
    // Paid by hand before the correction: the payout stays paid_manually; the admin page lists the adjustment (M624).
    expect((await payout(e.payoutId)).status).toBe('paid_manually');
    expect((await payment(rec.payment_id)).status).toBe('confirmed');
  });

  it("the desk's cancel_pay racing confirm: confirmation waits for it, then refuses changed_since_recorded", async () => {
    const r = await rider();
    const e = await earn(r);
    const rec = await record(r.id, [e.earningId], 350000);
    const hold = (await holdOn(pool, e).then(() => one(`SELECT id FROM public.waaiio_delivery_holds WHERE earning_id = $1`, [e.earningId]))).id;
    const blocker = await blockKey(r, `wdj-hold:${hold}`);
    let cancelling: Promise<any> | undefined, confirming: Promise<any> | undefined;
    try {
      cancelling = deskCancelPay(e.jobId, hold);
      expect(await someoneWaitsForALock(1)).toBe(true); // the desk holds the earning row, stopped before wdp_lock
      confirming = decide(rec.payment_id, 'confirm');
      expect(await someoneWaitsForALock(2)).toBe(true);
    } finally { await blocker.release(); }
    expect(await cancelling).toEqual({ ok: true, reason: 'cleared' });
    expect(await confirming).toMatchObject({ ok: false, reason: 'changed_since_recorded', earning_id: e.earningId,
      unpaid_minor: 0, recorded_minor: 350000 });
    expect((await payment(rec.payment_id)).status).toBe('awaiting_confirmation');
    expect((await one(`SELECT COALESCE(sum(amount_minor), 0)::bigint AS t FROM public.rider_earnings WHERE job_id = $1`, [e.jobId])).t).toBe(0);
  });
});

describe('a payout that comes back on its own stays held while a payment waits', () => {
  it('retry_wait past its time: not due, not sent; cancel lets it retry', async () => {
    await switchedOn(async () => {
      const r = await rider();
      const e = await earn(r);
      await replica(`UPDATE public.rider_payouts SET status = 'retry_wait', next_attempt_at = now() - interval '1 minute' WHERE id = $1`, [e.payoutId]);
      const rec = await record(r.id, [e.earningId], 350000);
      expect(rec.ok).toBe(true);
      expect(await due()).not.toContain(e.payoutId);
      expect(await evaluate(e.payoutId)).toEqual({ ok: false, reason: 'manual_pending', status: 'retry_wait' });
      expect((await decide(rec.payment_id, 'cancel')).ok).toBe(true);
      expect(await due()).toContain(e.payoutId);
    });
  });

  it('failed_final that an admin reopens while the payment waits: queued but held; confirm closes it', async () => {
    await switchedOn(async () => {
      const r = await rider();
      const e = await earn(r);
      await replica(`UPDATE public.rider_payouts SET status = 'failed_final' WHERE id = $1`, [e.payoutId]);
      const rec = await record(r.id, [e.earningId], 350000);
      expect(rec.ok).toBe(true);
      const note = 'Bank said the account works now';
      expect(await svc('svc_wdp_admin', [THIRD, SESSION, await stepUp('delivery_desk_action', e.payoutId,
        payoutStepUpParams('reopen', e.payoutId, note), THIRD), e.payoutId, 'reopen', note])).toEqual({ ok: true, status: 'queued' });
      expect(await due()).not.toContain(e.payoutId);
      expect(await evaluate(e.payoutId)).toEqual({ ok: false, reason: 'manual_pending', status: 'queued' });
      expect((await q(`SELECT 1 FROM public.rider_payout_attempts WHERE payout_id = $1`, [e.payoutId])).length).toBe(0);
      expect(await decide(rec.payment_id, 'confirm')).toMatchObject({ ok: true, closed_payouts: 1 });
      expect((await payout(e.payoutId)).status).toBe('paid_manually');
    });
  });
});

describe('rollback', () => {
  it('is exact: the M624/M631 bodies come back (pre-M635 checksums), the case-sensitive index returns, and M635 re-applies', async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const snap = async () => (await c.query(`SELECT p.oid::regprocedure::text AS s, md5(pg_get_functiondef(p.oid)) AS h FROM pg_proc p
        WHERE p.pronamespace IN ('private'::regnamespace, 'public'::regnamespace) AND (p.proname LIKE 'wdp%' OR p.proname LIKE 'wdmp%' OR p.proname LIKE 'svc_wd%')
        UNION ALL SELECT indexrelid::regclass::text, md5(pg_get_indexdef(indexrelid)) FROM pg_index WHERE indrelid = 'public.rider_manual_payments'::regclass
        ORDER BY 1`)).rows;
      const applied = await snap();
      await c.query(ROLLBACK.replace(/^BEGIN;$/m, '').replace(/^COMMIT;$/m, ''));
      const back = await snap();
      expect(back.some(x => x.s === 'private.wdmp_pending(uuid)' || x.s === 'private.wdmp_lock_earnings(uuid[])')).toBe(false);
      expect(await bodies(c)).toEqual(BEFORE_M635);
      expect(back.some(x => x.s === 'rider_manual_payments_reference')).toBe(true);
      expect((await c.query(`SELECT count(*)::int AS n FROM pg_proc WHERE prosrc LIKE '%M635%'`)).rows[0].n).toBe(0);
      await c.query(MIGRATION.replace(/^BEGIN;$/m, '').replace(/^COMMIT;$/m, ''));
      expect(await snap()).toEqual(applied);
    } finally { await c.query('ROLLBACK'); c.release(); }
  });
});
