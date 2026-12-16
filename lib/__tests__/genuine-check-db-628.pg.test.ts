/**
 * M628: Waaiio Verify genuine check function, limit state and brand ceiling (requirements #1383 r7: S6, F7–F10a,
 * Q8 A, Q9 A, Q18 A, F25; build-contract items C1, C2, C3, C5 and C6 for the flag and re-flag paths).
 * Real PostgreSQL (the release oracle database, every migration applied). The promo cases call the real,
 * unchanged claim_promo_code (C3). Runs against TEST_DATABASE_URL. FAILS, never skips, without it.
 *
 *   access       definers with an empty search_path, invoker wrappers, EXECUTE for service_role only; six new
 *                tables with RLS on, no policy, no client right; arguments checked
 *   results      first, first checker again, below and at the threshold, flag, warned phones stay warned, first
 *                checker after a flag, dismissal and re-flag (Q3 B, Q27 A); voided (F10a); unfinished batch (F3)
 *   C6           flag and re-flag write a stamp strictly later than the last state change, so M627's generated
 *                state_changed_at moves to it (never backwards); checks that write no stamp leave it
 *   age          the question records nothing; NO, YES for 30 days, an older YES asks again (Q9 A)
 *   redelivery   a message already handled returns its first result and changes nothing (S6)
 *   limits       100 checks and 20 not found per phone per hour; too_many once per hour; refused attempts are
 *                counted, not stored; the ceiling, its audit and the hour's single alert (Q18 A, F25); notices
 *   promo        C1 raw phone and lock key; C2/C3 a miss is one invalid attempt, a hit records nothing and is
 *                claimed once by the real claim function using one try; 9 of 10 still claims; a refusing campaign
 *                is skipped; live codes; silent misses (Q8 A); a redelivery that overlaps the claim of the same
 *                message waits for it and replays it, at the ask-code step and at the menu (C2)
 *   C5, S13      counts on the business-local day; concurrency keeps one first check and exact counters
 *   re-run       the exact file again changes nothing and keeps the rows
 *   rollback     refused while a ceiling is recorded; otherwise removes everything and the file re-applies
 */
import { afterAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';

const URL_DB = process.env.TEST_DATABASE_URL;
if (!URL_DB) throw new Error('TEST_DATABASE_URL is required (real PostgreSQL); this test never skips');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(URL_DB).hostname)) throw new Error('Disposable local PostgreSQL required');

const MIGRATION = readFileSync('supabase/migrations/628_genuine_check_function.sql', 'utf8');
const ROLLBACK = readFileSync('docs/ops/628-genuine-check-function-rollback.sql', 'utf8');
const TABLES = ['genuine_phone_hours', 'genuine_business_hours', 'genuine_notices', 'genuine_silent_misses',
  'genuine_not_found_ceilings', 'genuine_not_found_ceiling_changes'];
const CHECK_SIG = '(uuid, text, text, text, text, text, text)';

const pool = new pg.Pool({ connectionString: URL_DB, max: 4 });
const wide = new pg.Pool({ connectionString: URL_DB, max: 24 });
afterAll(async () => { await pool.end(); await wide.end(); });

type Row = Record<string, unknown>;
type Answer = Row & { result: string; replay: boolean; msg: string };
const q = async <T = Row>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];
const one = async <T>(sql: string, args: unknown[] = []) => Object.values((await q(sql, args))[0])[0] as T;

/** One transaction as `role` (SET LOCAL ROLE), committed. */
async function as<T = Row>(role: string, sql: string, args: unknown[] = [], on: pg.Pool = pool): Promise<T[]> {
  const c = await on.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SET LOCAL ROLE ${role}`);
    const r = await c.query(sql, args);
    await c.query('COMMIT');
    return r.rows as T[];
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}
const svc = <T = Row>(sql: string, args: unknown[] = [], on: pg.Pool = pool) => as<T>('service_role', sql, args, on);
const outcome = async (p: Promise<unknown>) => {
  try { await p; return 'ok'; } catch (e) { return (e as { code?: string }).code ?? String(e); }
};
async function script(sql: string) {
  const c = await pool.connect();
  try { await c.query(sql); } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}

const hex = () => randomBytes(32).toString('hex');
const msgId = () => `wamid.${randomUUID()}`;

/** Keeps hour-window tests away from the top of the clock hour, so a window cannot roll over mid-test. */
async function clearOfHourEdge() {
  const left = await one<number>(`SELECT extract(epoch FROM date_trunc('hour', now()) + interval '1 hour' - now())::float8`);
  if (left < 25) await new Promise((r) => setTimeout(r, (left + 1) * 1000));
}

async function business(timezone = 'Africa/Lagos') {
  const owner = randomUUID();
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@m628.test`]);
  const id = randomUUID();
  await q(`INSERT INTO public.businesses (id, name, slug, owner_id, country_code, address, city, phone, status, subscription_tier, timezone)
    VALUES ($1, 'Sample Drinks', $2, $3, 'NG', '1 Test Road', 'Yaba', '+2348011111111', 'active', 'growth', $4)`,
  [id, `m628-${id}`, owner, timezone]);
  return id;
}
async function line(biz: string, o: { threshold?: number; age?: boolean; placement?: string } = {}) {
  const [r] = await svc<{ id: string }>(`INSERT INTO public.genuine_product_lines
    (business_id, product_name, batch_label, best_before, code_placement, flag_threshold, age_check)
    VALUES ($1, 'Sample Lager 60cl', 'B-0042', DATE '2027-06-30', $2, $3, $4) RETURNING id`,
  [biz, o.placement ?? 'hidden', o.threshold ?? 2, o.age ?? false]);
  return r.id;
}
async function batch(biz: string, lineId: string, status = 'completed') {
  const [r] = await svc<{ id: string }>(`INSERT INTO public.genuine_upload_batches
    (business_id, product_line_id, source, status, total_rows, inserted_rows, cursor_row, completed_at)
    VALUES ($1, $2, 'generated', $3, 10, 10, 10, CASE WHEN $3 = 'completed' THEN now() END) RETURNING id`,
  [biz, lineId, status]);
  return r.id;
}
async function itemCode(biz: string, lineId: string, batchId: string) {
  const hash = hex();
  const [r] = await svc<{ id: string }>(`INSERT INTO public.genuine_item_codes
    (business_id, product_line_id, batch_id, normalized_code_hash, encrypted_code, display_suffix)
    VALUES ($1, $2, $3, $4, 'v1:iv:tag:ciphertext', 'N2WF') RETURNING id`, [biz, lineId, batchId, hash]);
  return { id: r.id, hash };
}
/** A business with one product line, one completed batch and `n` codes. */
async function brand(n = 1, o: { threshold?: number; age?: boolean; timezone?: string } = {}) {
  const biz = await business(o.timezone);
  const lineId = await line(biz, o);
  const batchId = await batch(biz, lineId);
  const codes = [];
  for (let i = 0; i < n; i++) codes.push(await itemCode(biz, lineId, batchId));
  return { biz, lineId, batchId, codes };
}

async function check(biz: string, codeHash: string, phoneKey: string, mode = 'explicit',
  o: { msg?: string; promo?: string; age?: string | null; on?: pg.Pool } = {}): Promise<Answer> {
  const msg = o.msg ?? msgId();
  const [r] = await svc<{ r: Row }>(`SELECT public.svc_genuine_check($1, $2, $3, $4, $5, $6, $7) AS r`,
    [biz, codeHash, phoneKey, o.promo ?? '2348011111111', msg, mode, o.age ?? null], o.on);
  return { ...(r.r as Answer), msg };
}
const codeRow = async (id: string) => (await q(`SELECT status, first_checked_at, first_checker_key, distinct_checkers, flagged_at,
  review_state, reviewed_at, dismissed_at, checkers_since_dismissal, state_changed_at FROM public.genuine_item_codes WHERE id = $1`, [id]))[0];
const phoneHour = async (biz: string, phoneKey: string) => (await q(`SELECT attempts, not_found, over_limit
  FROM public.genuine_phone_hours WHERE business_id = $1 AND phone_key = $2`, [biz, phoneKey]))[0];

/** Everything a check can change for one business. */
async function state(biz: string) {
  return (await q(`SELECT
    (SELECT count(*)::int FROM public.genuine_check_events WHERE business_id = $1) AS events,
    (SELECT count(*)::int FROM public.genuine_silent_misses WHERE business_id = $1) AS misses,
    (SELECT count(*)::int FROM public.genuine_checker_records WHERE business_id = $1) AS checkers,
    (SELECT coalesce(sum(attempts), 0)::int || '/' || coalesce(sum(not_found), 0)::int || '/' || coalesce(sum(over_limit), 0)::int
       FROM public.genuine_phone_hours WHERE business_id = $1) AS phone,
    (SELECT coalesce(sum(not_found), 0)::int || '/' || coalesce(sum(over_ceiling), 0)::int
       FROM public.genuine_business_hours WHERE business_id = $1) AS hours,
    (SELECT coalesce(sum(checks), 0)::int || '/' || coalesce(sum(genuine_first_checks), 0)::int || '/' ||
            coalesce(sum(warnings), 0)::int || '/' || coalesce(sum(flagged_codes), 0)::int
       FROM public.genuine_line_daily_counts WHERE business_id = $1) AS line,
    (SELECT coalesce(sum(not_found_checks), 0)::int || '/' || coalesce(sum(billable_checks), 0)::int
       FROM public.genuine_business_daily_counts WHERE business_id = $1) AS day,
    (SELECT string_agg(distinct_checkers || ':' || coalesce(review_state, '-') || ':' || coalesce(state_changed_at::text, '-'), ',' ORDER BY id)
       FROM public.genuine_item_codes WHERE business_id = $1) AS codes,
    (SELECT count(*)::int FROM public.promo_verification_attempts WHERE business_id = $1) AS promo_attempts`, [biz]))[0];
}

// ── Promotions (the real, unchanged tables and claim function) ──
async function campaign(biz: string, o: { max?: number; start?: string; eligibility?: boolean } = {}) {
  const id = randomUUID();
  await q(`INSERT INTO public.promo_campaigns (id, business_id, name, status, code_entry_mode, accept_bare_codes,
      rate_limit_max_attempts, rate_limit_window_minutes, max_attempts_per_phone, start_at, eligibility_mode, eligibility_prompt)
    VALUES ($1, $2, 'Crown promo', 'active', 'bare_code', true, $3, 60, 50, $4,
      CASE WHEN $5 THEN 'age_confirmation' ELSE 'none' END, CASE WHEN $5 THEN 'Must be 18+' END)`,
  [id, biz, o.max ?? 10, o.start ?? null, o.eligibility ?? false]);
  const prize = randomUUID();
  await q(`INSERT INTO public.promo_prizes (id, campaign_id, name, prize_type, quantity) VALUES ($1, $2, 'Cash', 'cash', 10)`, [prize, id]);
  const batchId = randomUUID();
  await q(`INSERT INTO public.promo_code_batches (id, campaign_id, source, requested_count, generated_count, status)
    VALUES ($1, $2, 'generated', 10, 10, 'completed')`, [batchId, id]);
  const code = async (status: string, outcome = 'try_again') => {
    const hash = hex();
    await q(`INSERT INTO public.promo_campaign_codes (id, business_id, campaign_id, batch_id, normalized_code_hash, display_suffix, outcome, prize_id, status)
      VALUES ($1, $2, $3, $4, $5, 'X12', $6, $7, $8)`, [randomUUID(), biz, id, batchId, hash, outcome, outcome === 'winner' ? prize : null, status]);
    return hash;
  };
  return { id, code };
}
const claim = async (biz: string, campaignId: string, codeHash: string, rawPhone: string, msg: string) =>
  (await svc<{ r: Row }>(`SELECT public.claim_promo_code($1, $2, $3, $4, $5) AS r`, [biz, campaignId, codeHash, rawPhone, msg]))[0].r;
const tries = (campaignId: string, rawPhone: string) => one<number>(`SELECT count(*)::int FROM public.promo_verification_attempts
  WHERE campaign_id = $1 AND phone_e164 = $2`, [campaignId, rawPhone]);

/**
 * Runs the real claim_promo_code in an open transaction, then delivers the same message to the genuine check on
 * another connection, proves that check is waiting on a lock, and only then commits the claim.
 */
async function overlapClaim(biz: string, campaignId: string, claimHash: string, rawPhone: string, msg: string,
  redeliver: () => Promise<Answer>): Promise<{ claimed: Row; answer: Answer }> {
  const c = await wide.connect();
  let open = false;
  try {
    await c.query('BEGIN');
    open = true;
    await c.query('SET LOCAL ROLE service_role');
    const claimed = (await c.query(`SELECT public.claim_promo_code($1, $2, $3, $4, $5) AS r`,
      [biz, campaignId, claimHash, rawPhone, msg])).rows[0].r as Row;
    const pending = redeliver().then((answer) => ({ answer }), (error: unknown) => ({ error }));
    let waiting = false;
    for (let i = 0; i < 200 && !waiting; i++) {
      waiting = await one<number>(`SELECT count(*)::int FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`) > 0;
      if (!waiting) await new Promise((r) => setTimeout(r, 25));
    }
    if (!waiting) throw new Error('the redelivery did not wait for the claim in flight');
    await c.query('COMMIT');
    open = false;
    const done = await pending;
    if ('error' in done) throw done.error;
    return { claimed, answer: done.answer };
  } finally {
    if (open) await c.query('ROLLBACK');
    c.release();
  }
}

describe('M628 functions and access (S5, S6, Appendix A)', () => {
  it('definers have an empty search_path; wrappers are invokers; only service_role may EXECUTE; the answer helper is internal', async () => {
    const rows = await q(`SELECT p.oid::regprocedure::text AS sig, p.prosecdef AS definer, p.proconfig AS config,
        has_function_privilege('service_role', p.oid, 'EXECUTE') AS service, has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth,
        has_function_privilege('anon', p.oid, 'EXECUTE') AS anon
      FROM pg_proc p WHERE p.proname IN ('genuine_check', 'genuine_claim_notice', 'genuine_set_not_found_ceiling', 'genuine_check_answer',
        'svc_genuine_check', 'svc_genuine_claim_notice', 'svc_genuine_set_not_found_ceiling')
      ORDER BY p.oid::regprocedure::text COLLATE "C"`); // byte order, the same under any database collation
    const definer = { definer: true, config: ['search_path=""'], service: true, auth: false, anon: false };
    const wrapper = { definer: false, config: ['search_path=public, pg_temp'], service: true, auth: false, anon: false };
    expect(rows).toEqual([
      { sig: 'private.genuine_check(uuid,text,text,text,text,text,text)', ...definer },
      { sig: 'private.genuine_check_answer(text,uuid,uuid,boolean)', definer: false, config: ['search_path=""'], service: false, auth: false, anon: false },
      { sig: 'private.genuine_claim_notice(text,text)', ...definer },
      { sig: 'private.genuine_set_not_found_ceiling(uuid,uuid,integer)', ...definer },
      { sig: 'svc_genuine_check(uuid,text,text,text,text,text,text)', ...wrapper },
      { sig: 'svc_genuine_claim_notice(text,text)', ...wrapper },
      { sig: 'svc_genuine_set_not_found_ceiling(uuid,uuid,integer)', ...wrapper },
    ]);
    expect(await one<boolean>(`SELECT has_schema_privilege('service_role', 'private', 'USAGE')`)).toBe(true);
  });

  it('six new tables: RLS on, no policy, no client right; service_role SELECT/INSERT/UPDATE/DELETE only; clients cannot call the wrappers', async () => {
    for (const t of TABLES) {
      expect(await one<boolean>(`SELECT relrowsecurity FROM pg_class WHERE oid = $1::regclass`, [`public.${t}`])).toBe(true);
      expect(await one<number>(`SELECT count(*)::int FROM pg_policy WHERE polrelid = $1::regclass`, [`public.${t}`])).toBe(0);
      for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) {
        const [r] = await q<{ anon: boolean; auth: boolean; svc: boolean }>(`SELECT has_table_privilege('anon', $1, $2) AS anon,
          has_table_privilege('authenticated', $1, $2) AS auth, has_table_privilege('service_role', $1, $2) AS svc`, [`public.${t}`, priv]);
        expect({ t, priv, ...r }).toEqual({ t, priv, anon: false, auth: false, svc: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'].includes(priv) });
      }
      expect(await outcome(as('authenticated', `SELECT count(*) FROM public.${t}`))).toBe('42501');
    }
    const { biz, codes } = await brand();
    for (const role of ['anon', 'authenticated']) {
      expect(await outcome(as(role, `SELECT public.svc_genuine_check($1, $2, $3, '2348011111111', $4, 'explicit', NULL)`,
        [biz, codes[0].hash, hex(), msgId()]))).toBe('42501');
      expect(await outcome(as(role, `SELECT public.svc_genuine_claim_notice($1, 'too_many')`, [hex()]))).toBe('42501');
      expect(await outcome(as(role, `SELECT public.svc_genuine_set_not_found_ceiling($1, $2, 5)`, [biz, randomUUID()]))).toBe('42501');
      expect(await outcome(as(role, `SELECT private.genuine_check($1, $2, $3, '2348011111111', $4, 'explicit', NULL)`,
        [biz, codes[0].hash, hex(), msgId()]))).toBe('42501');
    }
  });

  it('arguments are checked: bad hash, phone key, message id, mode or age answer, or no promo phone at the ask-code step → 22023; unknown business → P0002', async () => {
    const { biz, codes } = await brand();
    const call = (b: string, h: string, k: string, promo: string | null, m: string | null, mode: string, age: string | null) =>
      outcome(svc(`SELECT public.svc_genuine_check($1, $2, $3, $4, $5, $6, $7)`, [b, h, k, promo, m, mode, age]));
    const h = codes[0].hash;
    expect(await call(biz, 'ABC', hex(), '2348011111111', msgId(), 'explicit', null)).toBe('22023');
    expect(await call(biz, h.toUpperCase(), hex(), '2348011111111', msgId(), 'explicit', null)).toBe('22023');
    expect(await call(biz, h, '+2348011111111', '2348011111111', msgId(), 'explicit', null)).toBe('22023');
    expect(await call(biz, h, hex(), '2348011111111', null, 'explicit', null)).toBe('22023');
    expect(await call(biz, h, hex(), '2348011111111', 'x'.repeat(257), 'explicit', null)).toBe('22023');
    expect(await call(biz, h, hex(), '2348011111111', msgId(), 'keyword', null)).toBe('22023');
    expect(await call(biz, h, hex(), '2348011111111', msgId(), 'explicit', 'maybe')).toBe('22023');
    expect(await call(biz, h, hex(), null, msgId(), 'ask_code', null)).toBe('22023');
    expect(await call(randomUUID(), h, hex(), '2348011111111', msgId(), 'explicit', null)).toBe('P0002');
    expect(await state(biz)).toMatchObject({ events: 0, phone: '0/0/0' });
  });
});

describe('M628 results (F7–F10a, Q3 B, Q27 A) and C6', () => {
  it('first check, first checker again, other phones below and at the threshold, flag, warned phones stay warned, first checker after the flag', async () => {
    const { biz, lineId, codes: [code] } = await brand(1, { threshold: 3 });
    const [a, b, c] = [hex(), hex(), hex()];
    const first = await check(biz, code.hash, a);
    expect(first).toMatchObject({ result: 'first', replay: false, product_line_id: lineId, product_name: 'Sample Lager 60cl',
      batch_label: 'B-0042', best_before: '2027-06-30', made_on: null, made_at: null, note: null, distinct_checkers: 1 });
    expect(first.check_event_id).toEqual(expect.any(String));
    expect(first.first_checked_at).toEqual(expect.any(String));
    expect((await check(biz, code.hash, a)).result).toBe('repeat_first_checker');
    expect(await check(biz, code.hash, b)).toMatchObject({ result: 'repeat_below', distinct_checkers: 2 });
    expect((await check(biz, code.hash, b)).result).toBe('repeat_below');
    expect((await codeRow(code.id)).flagged_at).toBeNull();
    expect(await check(biz, code.hash, c)).toMatchObject({ result: 'repeat_warning', distinct_checkers: 3 });
    const flagged = await codeRow(code.id);
    expect(flagged).toMatchObject({ review_state: 'open', distinct_checkers: 3 });
    expect(flagged.flagged_at).not.toBeNull();
    expect(flagged.state_changed_at).toEqual(flagged.flagged_at);
    expect((await check(biz, code.hash, b)).result).toBe('repeat_warning');
    expect(await check(biz, code.hash, a)).toMatchObject({ result: 'first_checker_after_flag', distinct_checkers: 3 });
    expect(await q(`SELECT phone_key, first_result, warned FROM public.genuine_checker_records WHERE item_code_id = $1 ORDER BY first_checked_at, phone_key`,
      [code.id])).toEqual([
      { phone_key: a, first_result: 'first', warned: false },
      { phone_key: b, first_result: 'repeat_below', warned: true },
      { phone_key: c, first_result: 'repeat_warning', warned: true },
    ]);
    expect(await state(biz)).toMatchObject({ events: 7, checkers: 3, line: '7/1/2/1', day: '0/7', phone: '7/0/0' });
  });

  it('Q27 A after a dismissal: the first checker is told genuine again, warned phones stay warned, only phones since count, and the threshold again re-flags', async () => {
    const { biz, codes: [code] } = await brand(1, { threshold: 2 });
    const [a, b, c, d] = [hex(), hex(), hex(), hex()];
    await check(biz, code.hash, a);
    expect((await check(biz, code.hash, b)).result).toBe('repeat_warning');
    // The dismissal itself is a later PR's action; it is written here as that action will write it.
    await svc(`UPDATE public.genuine_item_codes SET review_state = 'dismissed', dismissed_at = clock_timestamp(),
      checkers_since_dismissal = 0 WHERE id = $1`, [code.id]);
    const dismissed = await codeRow(code.id);
    expect((await check(biz, code.hash, a)).result).toBe('repeat_first_checker');
    expect((await check(biz, code.hash, b)).result).toBe('repeat_warning');
    expect(await check(biz, code.hash, c)).toMatchObject({ result: 'repeat_below', checkers_since_dismissal: 1, distinct_checkers: 3 });
    expect((await check(biz, code.hash, c)).result).toBe('repeat_below');
    expect(await codeRow(code.id)).toMatchObject({ review_state: 'dismissed', state_changed_at: dismissed.state_changed_at });
    expect(await check(biz, code.hash, d)).toMatchObject({ result: 'repeat_warning', checkers_since_dismissal: 2, distinct_checkers: 4 });
    const reflagged = await codeRow(code.id);
    expect(reflagged.review_state).toBe('open');
    expect(reflagged.dismissed_at).toEqual(dismissed.dismissed_at);
    expect((reflagged.flagged_at as Date) > (dismissed.dismissed_at as Date)).toBe(true);
    expect(reflagged.state_changed_at).toEqual(reflagged.flagged_at);
    expect((await check(biz, code.hash, a)).result).toBe('first_checker_after_flag');
    expect(await state(biz)).toMatchObject({ line: '8/1/3/2' });
  });

  it('C6: checks that change no state leave state_changed_at as it is; a flag stamp is never earlier than the code\'s last state change', async () => {
    const { biz, lineId, batchId, codes: [code] } = await brand(1, { threshold: 2 });
    const [a, b] = [hex(), hex()];
    await check(biz, code.hash, a);
    await check(biz, code.hash, a);
    expect((await codeRow(code.id)).state_changed_at).toBeNull();
    await check(biz, code.hash, b);
    const stamp = (await codeRow(code.id)).state_changed_at;
    expect(stamp).not.toBeNull();
    for (const phone of [a, b, hex(), b]) await check(biz, code.hash, phone);
    await check(biz, hex(), a);
    expect((await codeRow(code.id)).state_changed_at).toEqual(stamp);
    // A dismissal stamped ahead of this transaction's clock: the re-flag uses that stamp, not an earlier one.
    const later = await itemCode(biz, lineId, batchId);
    await check(biz, later.hash, a);
    await check(biz, later.hash, b);
    await svc(`UPDATE public.genuine_item_codes SET review_state = 'dismissed', dismissed_at = now() + interval '1 hour',
      checkers_since_dismissal = 1 WHERE id = $1`, [later.id]);
    expect((await check(biz, later.hash, hex())).result).toBe('repeat_warning');
    expect((await q(`SELECT review_state, flagged_at = dismissed_at + interval '1 microsecond' AS just_after,
      state_changed_at = flagged_at AS moved FROM public.genuine_item_codes WHERE id = $1`, [later.id]))[0])
      .toEqual({ review_state: 'open', just_after: true, moved: true });
  });

  it('F10a: a void code, a voided batch and an archived line answer voided with no details and no counts on the code; F3: a code of an unfinished batch is not found', async () => {
    const { biz, lineId, codes: [voidCode, inVoidBatch] } = await brand(2);
    await svc(`UPDATE public.genuine_item_codes SET status = 'void', voided_at = now() WHERE id = $1`, [voidCode.id]);
    const other = await batch(biz, lineId);
    const inOther = await itemCode(biz, lineId, other);
    await svc(`UPDATE public.genuine_upload_batches SET voided_at = now() WHERE id = $1`, [other]);
    for (const code of [voidCode, inOther]) {
      const r = await check(biz, code.hash, hex());
      expect(Object.keys(r).sort()).toEqual(['check_event_id', 'msg', 'replay', 'result']);
      expect(r.result).toBe('voided');
      expect(await codeRow(code.id)).toMatchObject({ first_checked_at: null, distinct_checkers: 0 });
    }
    await svc(`UPDATE public.genuine_product_lines SET status = 'archived' WHERE id = $1`, [lineId]);
    expect((await check(biz, inVoidBatch.hash, hex())).result).toBe('voided');
    expect(await state(biz)).toMatchObject({ events: 3, checkers: 0, line: '3/0/0/0', day: '0/3' });
    const pendingLine = await line(biz);
    const pending = await batch(biz, pendingLine, 'inserting');
    const unfinished = await itemCode(biz, pendingLine, pending);
    expect((await check(biz, unfinished.hash, hex())).result).toBe('not_found');
    expect(await codeRow(unfinished.id)).toMatchObject({ first_checked_at: null });
  });

  it('Q9 A: the age question records and counts nothing; NO records age_no; YES is stored for 30 days and shows the result at once; an older YES asks again', async () => {
    const { biz, lineId, batchId, codes: [code] } = await brand(1, { age: true });
    const p = hex();
    expect(await check(biz, code.hash, p)).toEqual({ result: 'age_question', replay: false, msg: expect.any(String) });
    expect(await state(biz)).toMatchObject({ events: 0, checkers: 0, phone: '0/0/0', day: '0/0' });
    const no = await check(biz, code.hash, p, 'explicit', { age: 'no' });
    expect(Object.keys(no).sort()).toEqual(['check_event_id', 'msg', 'replay', 'result']);
    expect(no.result).toBe('age_no');
    expect(await codeRow(code.id)).toMatchObject({ first_checked_at: null });
    expect(await check(biz, code.hash, p, 'explicit', { age: 'yes' })).toMatchObject({ result: 'first', product_name: 'Sample Lager 60cl' });
    expect(await one<number>(`SELECT count(*)::int FROM public.genuine_age_confirmations WHERE business_id = $1 AND phone_key = $2`, [biz, p])).toBe(1);
    const second = await itemCode(biz, lineId, batchId);
    expect((await check(biz, second.hash, p)).result).toBe('first');
    await svc(`UPDATE public.genuine_age_confirmations SET confirmed_at = now() - interval '31 days' WHERE business_id = $1`, [biz]);
    expect((await check(biz, second.hash, p)).result).toBe('age_question');
    expect(await state(biz)).toMatchObject({ events: 3, day: '0/3', phone: '3/0/0' });
    const plain = await brand(1);
    expect((await check(plain.biz, plain.codes[0].hash, p, 'explicit', { age: 'no' })).result).toBe('first');
  });
});

describe('M628 redelivery and limits (S6, Q18 A, F25)', () => {
  it('a redelivered message returns its first result and changes nothing (found, not found, silent miss); a message id of another check is refused', async () => {
    const { biz, codes: [code] } = await brand(1, { threshold: 2 });
    const [a, b] = [hex(), hex()];
    const first = await check(biz, code.hash, a);
    const warning = await check(biz, code.hash, b);
    const missing = await check(biz, hex(), a);
    const silent = await check(biz, hex(), a, 'bare');
    expect([first.result, warning.result, missing.result, silent.result]).toEqual(['first', 'repeat_warning', 'not_found', 'pass_through']);
    const before = await state(biz);
    // Found codes replay their first result and event with the code's counts as they are now.
    for (const [orig, phone] of [[first, a], [warning, b]] as const) {
      expect(await check(biz, code.hash, phone, 'explicit', { msg: orig.msg }))
        .toMatchObject({ result: orig.result, check_event_id: orig.check_event_id, product_line_id: orig.product_line_id, replay: true });
    }
    expect(await check(biz, hex(), a, 'explicit', { msg: missing.msg })).toEqual({ ...missing, replay: true });
    expect(await check(biz, hex(), a, 'bare', { msg: silent.msg })).toEqual({ ...silent, replay: true });
    expect(await state(biz)).toEqual(before);
    const other = await brand();
    expect(await outcome(check(other.biz, other.codes[0].hash, a, 'explicit', { msg: first.msg }))).toBe('22023');
    expect(await outcome(check(biz, code.hash, hex(), 'explicit', { msg: first.msg }))).toBe('22023');
    expect(await outcome(check(other.biz, hex(), a, 'bare', { msg: silent.msg }))).toBe('22023');
    expect(await state(biz)).toEqual(before);
  });

  it('Q18 A per phone: 100 answered checks an hour, then too_many once per hour and silent after; refused attempts are counted, not stored; a bare code over the limit is not looked up', async () => {
    await clearOfHourEdge();
    const { biz, codes: [code, other] } = await brand(2);
    const p = hex();
    for (let i = 0; i < 100; i++) await check(biz, code.hash, p);
    const refused = await check(biz, other.hash, p);
    expect(refused).toMatchObject({ result: 'too_many', replay: false, send: true });
    expect(refused.retry_minutes).toBeGreaterThanOrEqual(1);
    expect(refused.retry_minutes).toBeLessThanOrEqual(60);
    expect(await check(biz, other.hash, p)).toMatchObject({ result: 'too_many', send: false });
    expect(await check(biz, other.hash, p, 'ask_code')).toMatchObject({ result: 'too_many', send: false });
    expect(await check(biz, other.hash, p, 'bare')).toMatchObject({ result: 'pass_through', silent_miss: false });
    expect(await phoneHour(biz, p)).toEqual({ attempts: 100, not_found: 0, over_limit: 3 });
    expect(await codeRow(other.id)).toMatchObject({ first_checked_at: null });
    expect(await state(biz)).toMatchObject({ events: 100, misses: 0, line: '100/1/0/0', day: '0/100' });
    expect((await check(biz, other.hash, hex())).result).toBe('first');
  });

  it('Q18 A not found: 20 an hour; then an explicit code is still looked up (a real one answered, an unknown one too_many); an ask-code and a bare code are not looked up', async () => {
    await clearOfHourEdge();
    const { biz, codes: [code] } = await brand();
    const p = hex();
    for (let i = 0; i < 19; i++) expect((await check(biz, hex(), p)).result).toBe('not_found');
    expect((await check(biz, hex(), p, 'bare')).silent_miss).toBe(true);
    expect(await phoneHour(biz, p)).toEqual({ attempts: 19, not_found: 20, over_limit: 0 });
    expect((await check(biz, code.hash, p)).result).toBe('first');
    expect(await check(biz, hex(), p)).toMatchObject({ result: 'too_many', send: true });
    expect(await check(biz, code.hash, p, 'ask_code')).toMatchObject({ result: 'too_many', send: false });
    expect(await check(biz, code.hash, p, 'bare')).toMatchObject({ result: 'pass_through', silent_miss: false });
    expect(await phoneHour(biz, p)).toEqual({ attempts: 20, not_found: 20, over_limit: 2 });
    expect(await state(biz)).toMatchObject({ events: 20, misses: 1, day: '19/20', hours: '19/0' });
  });

  it('the phone key is the identity: one key sent with two raw phone forms is one checker and one counter row (the bot derives the key from the canonical +E.164 phone)', async () => {
    const { biz, codes: [code] } = await brand();
    const p = hex();
    expect((await check(biz, code.hash, p, 'explicit', { promo: '2348012345678' })).result).toBe('first');
    expect((await check(biz, code.hash, p, 'explicit', { promo: '+2348012345678' })).result).toBe('repeat_first_checker');
    expect(await state(biz)).toMatchObject({ checkers: 1, phone: '2/0/0' });
    expect(await one<number>(`SELECT count(*)::int FROM public.genuine_phone_hours WHERE business_id = $1`, [biz])).toBe(1);
  });

  it('Q18 A ceiling: set with its audit row; at the ceiling unknown codes get busy (once per phone per hour, never billed) and the hour\'s first refusal is the alert; real codes are still answered; silent misses never count', async () => {
    await clearOfHourEdge();
    const { biz, codes: [code] } = await brand();
    const admin = randomUUID();
    const set = async (n: number) => (await svc<{ r: Row }>(`SELECT public.svc_genuine_set_not_found_ceiling($1, $2, $3) AS r`, [biz, admin, n]))[0].r;
    expect(await set(1)).toEqual({ old_per_hour: 2000, new_per_hour: 1 });
    expect(await set(2)).toEqual({ old_per_hour: 1, new_per_hour: 2 });
    expect(await q(`SELECT changed_by, old_per_hour, new_per_hour FROM public.genuine_not_found_ceiling_changes WHERE business_id = $1 ORDER BY changed_at, old_per_hour DESC`,
      [biz])).toEqual([{ changed_by: admin, old_per_hour: 2000, new_per_hour: 1 }, { changed_by: admin, old_per_hour: 1, new_per_hour: 2 }]);
    expect(await outcome(svc(`SELECT public.svc_genuine_set_not_found_ceiling($1, $2, -1)`, [biz, admin]))).toBe('22023');
    expect(await outcome(svc(`SELECT public.svc_genuine_set_not_found_ceiling($1, NULL, 5)`, [biz]))).toBe('22023');
    expect(await outcome(svc(`SELECT public.svc_genuine_set_not_found_ceiling($1, $2, 5)`, [randomUUID(), admin]))).toBe('P0002');
    const [a, b, c, d] = [hex(), hex(), hex(), hex()];
    for (let i = 0; i < 3; i++) expect((await check(biz, hex(), a, 'bare')).silent_miss).toBe(true);
    expect((await check(biz, hex(), a)).result).toBe('not_found');
    expect((await check(biz, hex(), b)).result).toBe('not_found');
    const busy = await check(biz, hex(), c);
    expect(busy).toMatchObject({ result: 'busy', send: true, ceiling_alert_due: true });
    expect(await one<boolean>(`SELECT $1::timestamptz = date_trunc('hour', now() AT TIME ZONE 'Africa/Lagos') AT TIME ZONE 'Africa/Lagos' + interval '1 hour'`,
      [busy.next_hour])).toBe(true);
    expect(await check(biz, hex(), d)).toMatchObject({ result: 'busy', send: true, ceiling_alert_due: false });
    expect(await check(biz, hex(), c)).toMatchObject({ result: 'busy', send: false, ceiling_alert_due: false });
    expect((await check(biz, code.hash, d)).result).toBe('first');
    expect((await check(biz, hex(), d, 'bare')).silent_miss).toBe(true);
    expect(await phoneHour(biz, c)).toEqual({ attempts: 2, not_found: 2, over_limit: 0 });
    expect(await state(biz)).toMatchObject({ events: 3, misses: 4, hours: '2/3', day: '2/3' });
    expect(await one<string>(`SELECT ceiling_alert_at IS NOT NULL FROM public.genuine_business_hours WHERE business_id = $1`, [biz])).toBe(true);
  });

  it('at the ceiling, an ask-code miss still records one promo attempt (P1-1), and its redelivery is refused busy again, not taken for a promo hand-off', async () => {
    await clearOfHourEdge();
    const { biz } = await brand();
    const admin = randomUUID();
    const promo = await campaign(biz);
    const raw = '2348037770000';
    await svc(`SELECT public.svc_genuine_set_not_found_ceiling($1, $2, $3)`, [biz, admin, 1]);
    const p = hex();
    expect((await check(biz, hex(), p)).result).toBe('not_found');
    const k = hex();
    const code = hex();
    const busy = await check(biz, code, k, 'ask_code', { promo: raw });
    expect(busy).toMatchObject({ result: 'busy', replay: false, send: true });
    expect(await tries(promo.id, raw)).toBe(1);
    expect(await one<string>(`SELECT metadata->>'source' FROM public.promo_verification_attempts WHERE inbound_message_id = $1`,
      [busy.msg])).toBe('genuine_check');
    // Redelivered: refused again like any refused message (S6), no second notice, and still one promo attempt.
    expect(await check(biz, code, k, 'ask_code', { promo: raw, msg: busy.msg }))
      .toMatchObject({ result: 'busy', replay: false, send: false });
    expect(await tries(promo.id, raw)).toBe(1);
    expect(await one<number>(`SELECT count(*)::int FROM public.genuine_check_events WHERE inbound_message_id = $1`, [busy.msg])).toBe(0);
    expect(await phoneHour(biz, k)).toEqual({ attempts: 2, not_found: 2, over_limit: 0 });
  });

  it('S6 notices: once per phone key and kind per hour, shared with the check\'s own too_many, not per business; after an hour it may be sent again', async () => {
    const notice = async (k: string, kind: string) => (await svc<{ r: boolean }>(`SELECT public.svc_genuine_claim_notice($1, $2) AS r`, [k, kind]))[0].r;
    const p = hex();
    for (const kind of ['too_many', 'busy', 'wrong_chat', 'unknown_business', 'switch_hint', 'switch_hint_pin']) {
      expect(await notice(p, kind)).toBe(true);
      expect(await notice(p, kind)).toBe(false);
    }
    expect(await notice(hex(), 'wrong_chat')).toBe(true);
    await svc(`UPDATE public.genuine_notices SET last_sent_at = now() - interval '61 minutes' WHERE phone_key = $1 AND kind = 'wrong_chat'`, [p]);
    expect(await notice(p, 'wrong_chat')).toBe(true);
    expect(await notice(p, 'wrong_chat')).toBe(false);
    expect(await outcome(notice(p, 'hello'))).toBe('22023');
    expect(await outcome(notice('nope', 'busy'))).toBe('22023');
    await clearOfHourEdge();
    const one1 = await brand();
    const two = await brand();
    const k = hex();
    for (let i = 0; i < 20; i++) await check(one1.biz, hex(), k);
    expect(await check(one1.biz, hex(), k)).toMatchObject({ result: 'too_many', send: true });
    for (let i = 0; i < 20; i++) await check(two.biz, hex(), k);
    expect(await check(two.biz, hex(), k)).toMatchObject({ result: 'too_many', send: false });
    expect(await notice(k, 'too_many')).toBe(false);
  });
});

describe('M628 promo hand-off (Q8 A, C1–C3) against the real claim_promo_code', () => {
  it('an ask-code miss is one invalid attempt of the campaign under the raw promo phone (C1) and a genuine not_found; a redelivery adds none', async () => {
    await clearOfHourEdge();
    const { biz } = await brand();
    const promo = await campaign(biz);
    const raw = '2348031234567';
    const p = hex();
    const miss = await check(biz, hex(), p, 'ask_code', { promo: raw });
    expect(miss.result).toBe('not_found');
    expect(await q(`SELECT phone_e164, result::text, inbound_message_id FROM public.promo_verification_attempts WHERE campaign_id = $1`, [promo.id]))
      .toEqual([{ phone_e164: raw, result: 'invalid', inbound_message_id: miss.msg }]);
    const before = await state(biz);
    expect(await check(biz, hex(), p, 'ask_code', { promo: raw, msg: miss.msg })).toEqual({ ...miss, replay: true });
    expect(await state(biz)).toEqual(before);
    expect(await tries(promo.id, raw)).toBe(1);
  });

  it('an ask-code hit records nothing and is claimed exactly once by the unchanged claim function, using one try; a redelivery replays', async () => {
    const { biz } = await brand();
    const promo = await campaign(biz);
    const code = await promo.code('unused', 'winner');
    const raw = '2348039999999';
    const p = hex();
    const before = await state(biz);
    const hit = await check(biz, code, p, 'ask_code', { promo: raw });
    expect(hit).toMatchObject({ result: 'promo_hit', replay: false, campaign_id: promo.id });
    expect(await state(biz)).toEqual(before);
    expect(await tries(promo.id, raw)).toBe(0);
    const claimed = await claim(biz, promo.id, code, raw, hit.msg);
    expect(claimed).toMatchObject({ success: true, result: 'winner' });
    expect(await tries(promo.id, raw)).toBe(1);
    expect(await check(biz, code, p, 'ask_code', { promo: raw, msg: hit.msg })).toMatchObject({ result: 'promo_hit', replay: true, campaign_id: promo.id });
    expect(await claim(biz, promo.id, code, raw, hit.msg)).toMatchObject({ result: 'winner', idempotent_replay: true });
    expect(await tries(promo.id, raw)).toBe(1);
    expect(await one<number>(`SELECT count(*)::int FROM public.promo_redemptions WHERE campaign_id = $1`, [promo.id])).toBe(1);
  });

  it('a phone at 9 of 10 tries still claims; at 10 the lookup is skipped and the code gets not_found with no attempt added; a campaign not yet started is skipped too', async () => {
    await clearOfHourEdge();
    const { biz } = await brand();
    const promo = await campaign(biz, { max: 10 });
    const code = await promo.code('unused', 'winner');
    const raw = '2348035550000';
    for (let i = 0; i < 9; i++) expect(await claim(biz, promo.id, hex(), raw, msgId())).toMatchObject({ result: 'invalid' });
    expect(await tries(promo.id, raw)).toBe(9);
    const hit = await check(biz, code, hex(), 'ask_code', { promo: raw });
    expect(hit.result).toBe('promo_hit');
    expect(await claim(biz, promo.id, code, raw, hit.msg)).toMatchObject({ success: true, result: 'winner' });
    expect(await tries(promo.id, raw)).toBe(10);
    const other = await promo.code('unused');
    const skipped = await check(biz, other, hex(), 'ask_code', { promo: raw });
    expect(skipped.result).toBe('not_found');
    expect(await tries(promo.id, raw)).toBe(10);
    const later = await brand();
    const future = await campaign(later.biz, { start: new Date(Date.now() + 86_400_000).toISOString() });
    const futureCode = await future.code('unused');
    expect((await check(later.biz, futureCode, hex(), 'ask_code', { promo: raw })).result).toBe('not_found');
    expect(await tries(future.id, raw)).toBe(0);
  });

  it('C2: a redelivery that overlaps the claim of the same message waits for it and replays: a winner on the last try stays promo_hit (no genuine event), a bare invalid claim is no silent miss', async () => {
    await clearOfHourEdge();
    const { biz } = await brand();
    const promo = await campaign(biz, { max: 10 });
    const code = await promo.code('unused', 'winner');
    const raw = '2348035551111';
    const p = hex();
    for (let i = 0; i < 9; i++) expect(await claim(biz, promo.id, hex(), raw, msgId())).toMatchObject({ result: 'invalid' });
    const hit = await check(biz, code, p, 'ask_code', { promo: raw });
    expect(hit.result).toBe('promo_hit');
    // The phone's 10th and last try is being claimed when the same message is delivered again.
    const asked = await overlapClaim(biz, promo.id, code, raw, hit.msg,
      () => check(biz, code, p, 'ask_code', { promo: raw, msg: hit.msg, on: wide }));
    expect(asked.claimed).toMatchObject({ success: true, result: 'winner' });
    expect(asked.answer).toMatchObject({ result: 'promo_hit', replay: true, campaign_id: promo.id });
    expect(await tries(promo.id, raw)).toBe(10);
    expect(await one<number>(`SELECT count(*)::int FROM public.genuine_check_events WHERE inbound_message_id = $1`, [hit.msg])).toBe(0);
    expect(await check(biz, code, p, 'ask_code', { promo: raw, msg: hit.msg })).toMatchObject({ result: 'promo_hit', replay: true });
    // At the menu, Instant Win is recording a bare code as invalid when the same message reaches the genuine check.
    const other = await brand();
    const bareCampaign = await campaign(other.biz);
    const unknown = hex();
    const bareMsg = msgId();
    const q2 = hex();
    const bare = await overlapClaim(other.biz, bareCampaign.id, unknown, raw, bareMsg,
      () => check(other.biz, unknown, q2, 'bare', { msg: bareMsg, on: wide }));
    expect(bare.claimed).toMatchObject({ result: 'invalid' });
    expect(bare.answer).toMatchObject({ result: 'pass_through', replay: true, silent_miss: false });
    expect(await one<number>(`SELECT count(*)::int FROM public.genuine_silent_misses WHERE inbound_message_id = $1`, [bareMsg])).toBe(0);
    expect((await phoneHour(other.biz, q2))?.not_found ?? 0).toBe(0);
  });

  it('live codes: unused and claimed are live, void is not; at the menu a live code passes through and is not a miss, anything else is a silent miss; an eligibility-gated hit reaches the claim, which asks for YES (C2)', async () => {
    const { biz } = await brand();
    const promo = await campaign(biz);
    const [unused, claimedCode, voided] = [await promo.code('unused'), await promo.code('claimed'), await promo.code('void')];
    const raw = '2348036660000';
    expect((await check(biz, unused, hex(), 'ask_code', { promo: raw })).result).toBe('promo_hit');
    expect((await check(biz, claimedCode, hex(), 'ask_code', { promo: raw })).result).toBe('promo_hit');
    expect((await check(biz, voided, hex(), 'ask_code', { promo: raw })).result).toBe('not_found');
    expect(await tries(promo.id, raw)).toBe(1);
    const before = await state(biz);
    for (const live of [unused, claimedCode]) {
      expect(await check(biz, live, hex(), 'bare')).toMatchObject({ result: 'pass_through', silent_miss: false });
    }
    expect(await state(biz)).toEqual(before);
    expect(await check(biz, voided, hex(), 'bare')).toMatchObject({ result: 'pass_through', silent_miss: true });
    expect(await check(biz, hex(), hex(), 'bare')).toMatchObject({ result: 'pass_through', silent_miss: true });
    expect(await state(biz)).toMatchObject({ misses: 2, events: before.events, day: before.day, hours: before.hours, promo_attempts: 1 });
    const gated = await brand();
    const ageCampaign = await campaign(gated.biz, { eligibility: true });
    const gatedCode = await ageCampaign.code('unused', 'winner');
    const hit = await check(gated.biz, gatedCode, hex(), 'ask_code', { promo: raw });
    expect(hit.result).toBe('promo_hit');
    expect(await claim(gated.biz, ageCampaign.id, gatedCode, raw, hit.msg)).toMatchObject({ result: 'not_eligible', eligibility_required: true });
  });

  it('a phone over its genuine not-found limit: neither lookup runs (ask-code too_many and no promo attempt; menu pass-through and no silent miss)', async () => {
    await clearOfHourEdge();
    const { biz } = await brand();
    const promo = await campaign(biz);
    const live = await promo.code('unused');
    const p = hex();
    const raw = '2348037770000';
    for (let i = 0; i < 20; i++) await check(biz, hex(), p);
    const before = await state(biz);
    expect((await check(biz, live, p, 'ask_code', { promo: raw })).result).toBe('too_many');
    expect(await check(biz, hex(), p, 'bare')).toMatchObject({ result: 'pass_through', silent_miss: false });
    expect(await tries(promo.id, raw)).toBe(0);
    expect(await state(biz)).toMatchObject({ misses: before.misses, events: before.events, promo_attempts: 0 });
  });
});

describe('M628 business-local day and concurrency (C5, S6, S13)', () => {
  it('C5: counts land on the business-local date, also when it is not the UTC date; an unknown time zone falls back to UTC', async () => {
    const utcHour = await one<number>(`SELECT extract(hour FROM now() AT TIME ZONE 'UTC')::int`);
    const tz = utcHour < 12 ? 'Etc/GMT+12' : 'Pacific/Kiritimati';
    const { local, utc } = (await q<{ local: string; utc: string }>(`SELECT (now() AT TIME ZONE $1)::date::text AS local,
      (now() AT TIME ZONE 'UTC')::date::text AS utc`, [tz]))[0];
    expect(local).not.toBe(utc);
    const far = await brand(1, { timezone: tz });
    await check(far.biz, far.codes[0].hash, hex());
    await check(far.biz, hex(), hex());
    expect(await q(`SELECT DISTINCT day::text FROM public.genuine_line_daily_counts WHERE business_id = $1`, [far.biz])).toEqual([{ day: local }]);
    expect(await q(`SELECT DISTINCT day::text FROM public.genuine_business_daily_counts WHERE business_id = $1`, [far.biz])).toEqual([{ day: local }]);
    const odd = await brand(1, { timezone: 'Not/AZone' });
    expect((await check(odd.biz, odd.codes[0].hash, hex())).result).toBe('first');
    expect(await q(`SELECT DISTINCT day::text FROM public.genuine_line_daily_counts WHERE business_id = $1`, [odd.biz])).toEqual([{ day: utc }]);
  });

  it('concurrency: two phones on one new code give one first check; 40 concurrent checks on one line keep exact counters; one message delivered twice at once makes one event', async () => {
    const pair = await brand(1, { threshold: 3 });
    const results = await Promise.all([hex(), hex()].map((k) => check(pair.biz, pair.codes[0].hash, k, 'explicit', { on: wide })));
    expect(results.map((r) => r.result).sort()).toEqual(['first', 'repeat_below']);
    expect(await codeRow(pair.codes[0].id)).toMatchObject({ distinct_checkers: 2 });
    expect(await one<number>(`SELECT count(*)::int FROM public.genuine_checker_records WHERE item_code_id = $1 AND first_result = 'first'`,
      [pair.codes[0].id])).toBe(1);
    const many = await brand(40);
    const all = await Promise.all(many.codes.map((c) => check(many.biz, c.hash, hex(), 'explicit', { on: wide })));
    expect(all.every((r) => r.result === 'first')).toBe(true);
    expect(await state(many.biz)).toMatchObject({ events: 40, checkers: 40, line: '40/40/0/0', day: '0/40' });
    const same = await brand();
    const p = hex();
    const msg = msgId();
    const twice = await Promise.all([0, 1].map(() => check(same.biz, same.codes[0].hash, p, 'explicit', { msg, on: wide })));
    expect(twice.map((r) => r.replay).sort()).toEqual([false, true]);
    expect(twice[0].check_event_id).toBe(twice[1].check_event_id);
    expect(await state(same.biz)).toMatchObject({ events: 1, phone: '1/0/0', line: '1/1/0/0' });
  });
});

describe('M628 re-run and rollback', () => {
  const shape = async () => (await q<{ shape: string }>(`
    SELECT md5(string_agg(x, '|' ORDER BY x)) AS shape FROM (
      SELECT c.conrelid::regclass::text || ':' || c.conname || ':' || pg_get_constraintdef(c.oid) AS x
        FROM pg_constraint c WHERE c.conrelid::regclass::text = ANY($1)
      UNION ALL SELECT i.indexrelid::regclass::text || ':' || pg_get_indexdef(i.indexrelid)
        FROM pg_index i WHERE i.indrelid::regclass::text = ANY($1)
      UNION ALL SELECT a.attrelid::regclass::text || ':' || a.attname || ':' || format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull
        FROM pg_attribute a WHERE a.attrelid::regclass::text = ANY($1) AND a.attnum > 0 AND NOT a.attisdropped
      UNION ALL SELECT c.oid::regclass::text || ':' || coalesce(c.relacl::text, '') || ':' || c.relrowsecurity
        FROM pg_class c WHERE c.oid::regclass::text = ANY($1)
      UNION ALL SELECT p.oid::regprocedure::text || ':' || md5(p.prosrc) || ':' || coalesce(p.proconfig::text, '') || ':' ||
          coalesce(p.proacl::text, '') || ':' || p.prosecdef
        FROM pg_proc p WHERE p.proname IN ('genuine_check', 'genuine_claim_notice', 'genuine_set_not_found_ceiling',
          'genuine_check_answer', 'svc_genuine_check', 'svc_genuine_claim_notice', 'svc_genuine_set_not_found_ceiling')
      UNION ALL SELECT 'policies:' || count(*) FROM pg_policy WHERE polrelid::regclass::text = ANY($1)
      UNION ALL SELECT 'triggers:' || count(*) FROM pg_trigger WHERE tgrelid::regclass::text = ANY($1) AND NOT tgisinternal) s`,
  [TABLES]))[0].shape;

  it('re-running the exact file changes nothing and keeps the rows', async () => {
    const { biz, codes: [code] } = await brand();
    await check(biz, code.hash, hex());
    const before = await shape();
    const rows = await state(biz);
    await script(MIGRATION);
    expect(await shape()).toBe(before);
    expect(await state(biz)).toEqual(rows);
  });

  it('the rollback is refused while a ceiling is recorded; otherwise it removes the functions and the six tables, and the file re-applies', async () => {
    const { biz } = await brand();
    await svc(`SELECT public.svc_genuine_set_not_found_ceiling($1, $2, 10)`, [biz, randomUUID()]);
    await expect(script(ROLLBACK)).rejects.toThrow(/M628 rollback refused/);
    expect(await one<string>(`SELECT to_regprocedure('private.genuine_check${CHECK_SIG}')::text`)).not.toBeNull();
    await q(`DELETE FROM public.genuine_not_found_ceiling_changes`);
    await q(`DELETE FROM public.genuine_not_found_ceilings`);
    await script(ROLLBACK);
    for (const t of TABLES) expect(await one<string | null>(`SELECT to_regclass($1)::text`, [`public.${t}`])).toBeNull();
    expect(await one<number>(`SELECT count(*)::int FROM pg_proc WHERE proname IN ('genuine_check', 'genuine_claim_notice',
      'genuine_set_not_found_ceiling', 'genuine_check_answer', 'svc_genuine_check', 'svc_genuine_claim_notice', 'svc_genuine_set_not_found_ceiling')`)).toBe(0);
    expect(await one<string | null>(`SELECT to_regclass('public.genuine_check_events')::text`)).toBe('genuine_check_events');
    await script(MIGRATION);
    const again = await brand();
    expect((await check(again.biz, again.codes[0].hash, hex())).result).toBe('first');
  });
});
