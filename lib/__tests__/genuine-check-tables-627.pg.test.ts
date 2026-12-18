/**
 * M627: Waaiio Verify genuine check phase 1 tables, RLS and grants (requirements #1383 r7: S2, S5, Appendix A).
 * Real PostgreSQL (the release oracle database, every migration applied). Runs against TEST_DATABASE_URL.
 * FAILS, never skips, without it.
 *
 *   access       nine tables, RLS on, no policy; anon and authenticated have no right and are refused;
 *                service_role has SELECT, INSERT, UPDATE, DELETE only (S5, Appendix A)
 *   chain        service_role writes line → batch → code → checker record → check event → report → age → counts
 *   tenancy      a batch, code, count, checker record, check event or report cannot point at another business's
 *                product line, batch, code or check
 *   uniqueness   one code hash per business; one event per inbound message id (S6); one report per check and
 *                per phone per code, found or not found (F12)
 *   shapes       event target, result list, hash/suffix/phone formats, product line, batch and code state rules,
 *                failed rows never hold code text (S2, F3), 5,000,000-row cap (Q11 A), report clearing (Q10 A)
 *   deletion     a checked code, its batch and a reported event cannot be deleted; an unchecked failed batch's
 *                codes can; deleting the business removes everything
 *   C6, C7       state_changed_at is generated as the latest flag, review, dismissal or void stamp and cannot
 *                be written directly; review_state must name the strictly latest set review stamp, so a review,
 *                dismissal or re-flag that keeps the other stamps needs a newer one; stamps are finite; the three
 *                read indexes exist (#1383 comment 7722504268). Out of reach of a CHECK, pinned as accepted:
 *                clearing a stamp, rewriting one earlier (the void stamp has no ordering), a future stamp; each
 *                later path PR proves its own path with the database clock.
 *   re-run       the exact file again changes nothing and keeps the rows
 *   rollback     refused while any table has a row; once empty it drops all nine and the file re-applies
 */
import { afterAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';

const URL_DB = process.env.TEST_DATABASE_URL;
if (!URL_DB) throw new Error('TEST_DATABASE_URL is required (real PostgreSQL); this test never skips');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(URL_DB).hostname)) throw new Error('Disposable local PostgreSQL required');

const MIGRATION = readFileSync('supabase/migrations/627_genuine_check_tables.sql', 'utf8');
const ROLLBACK = readFileSync('docs/ops/627-genuine-check-tables-rollback.sql', 'utf8');
const MIGRATION_637 = readFileSync('supabase/migrations/637_retired_bot_codes.sql', 'utf8');
const ROLLBACK_637 = readFileSync('docs/ops/637-retired-bot-codes-rollback.sql', 'utf8');
const TABLES = ['genuine_product_lines', 'genuine_upload_batches', 'genuine_item_codes', 'genuine_checker_records',
  'genuine_check_events', 'genuine_reports', 'genuine_age_confirmations', 'genuine_line_daily_counts',
  'genuine_business_daily_counts'];

const pool = new pg.Pool({ connectionString: URL_DB, max: 4 });
afterAll(() => pool.end());

type Row = Record<string, unknown>;
const q = async <T = Row>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];
const one = async <T>(sql: string, args: unknown[] = []) => Object.values((await q(sql, args))[0])[0] as T;

/** One transaction as `role` (SET LOCAL ROLE), committed. */
async function as<T = Row>(role: string, sql: string, args: unknown[] = []): Promise<T[]> {
  const c = await pool.connect();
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
const svc = <T = Row>(sql: string, args: unknown[] = []) => as<T>('service_role', sql, args);

/** The SQLSTATE a statement fails with, or 'ok'. */
const outcome = async (p: Promise<unknown>) => {
  try { await p; return 'ok'; } catch (e) { return (e as { code?: string }).code ?? String(e); }
};
/** Multi-statement script on its own connection, so a failed BEGIN … COMMIT block is ended before release. */
async function script(sql: string) {
  const c = await pool.connect();
  try { await c.query(sql); } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}

const hex = () => randomBytes(32).toString('hex');
const created: string[] = [];

async function business() {
  const owner = randomUUID();
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@m627.test`]);
  const id = randomUUID();
  await q(`INSERT INTO public.businesses (id, name, slug, owner_id, country_code, address, city, phone, status, subscription_tier, timezone)
    VALUES ($1, 'Sample Drinks', $2, $3, 'NG', '1 Test Road', 'Yaba', '+2348011111111', 'active', 'growth', 'Africa/Lagos')`, [id, `m627-${id}`, owner]);
  created.push(id);
  return id;
}
async function line(biz: string) {
  const [r] = await svc<{ id: string }>(`INSERT INTO public.genuine_product_lines (business_id, product_name, code_placement, flag_threshold)
    VALUES ($1, 'Sample Lager 60cl', 'hidden', 2) RETURNING id`, [biz]);
  return r.id;
}
async function batch(biz: string, lineId: string) {
  const [r] = await svc<{ id: string }>(`INSERT INTO public.genuine_upload_batches
    (business_id, product_line_id, source, status, total_rows, inserted_rows, cursor_row, completed_at)
    VALUES ($1, $2, 'generated', 'completed', 10, 10, 10, now()) RETURNING id`, [biz, lineId]);
  return r.id;
}
async function itemCode(biz: string, lineId: string, batchId: string, hash = hex()) {
  const [r] = await svc<{ id: string }>(`INSERT INTO public.genuine_item_codes
    (business_id, product_line_id, batch_id, normalized_code_hash, encrypted_code, display_suffix)
    VALUES ($1, $2, $3, $4, 'v1:iv:tag:ciphertext', 'N2WF') RETURNING id`, [biz, lineId, batchId, hash]);
  return r.id;
}
async function found(biz: string, item: string, phoneKey = hex(), result = 'first', messageId: string | null = `wamid.${randomUUID()}`) {
  const [r] = await svc<{ id: string }>(`INSERT INTO public.genuine_check_events (business_id, item_code_id, phone_key, result, inbound_message_id)
    VALUES ($1, $2, $3, $4, $5) RETURNING id`, [biz, item, phoneKey, result, messageId]);
  return r.id;
}
async function notFound(biz: string, submitted = hex(), phoneKey = hex()) {
  const [r] = await svc<{ id: string }>(`INSERT INTO public.genuine_check_events (business_id, submitted_code_hash, phone_key, result, inbound_message_id)
    VALUES ($1, $2, $3, 'not_found', $4) RETURNING id`, [biz, submitted, phoneKey, `wamid.${randomUUID()}`]);
  return r.id;
}
const report = (biz: string, eventId: string, phoneKey: string, target: { item?: string; submitted?: string }) =>
  svc(`INSERT INTO public.genuine_reports (business_id, check_event_id, item_code_id, submitted_code_hash, phone_key, shop_text, reporter_phone, reporter_name)
    VALUES ($1, $2, $3, $4, $5, 'Ojuelegba market', '+2348022222222', 'Ada') RETURNING id`,
    [biz, eventId, target.item ?? null, target.submitted ?? null, phoneKey]);

const catalog = async () => (await q<{ shape: string }>(`
  SELECT md5(string_agg(x, '|' ORDER BY x)) AS shape FROM (
    SELECT c.conrelid::regclass::text || ':' || c.conname || ':' || pg_get_constraintdef(c.oid) AS x
      FROM pg_constraint c WHERE c.conrelid::regclass::text = ANY($1)
    UNION ALL SELECT i.indexrelid::regclass::text || ':' || pg_get_indexdef(i.indexrelid)
      FROM pg_index i WHERE i.indrelid::regclass::text = ANY($1)
    UNION ALL SELECT a.attrelid::regclass::text || ':' || a.attname || ':' || format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull
      FROM pg_attribute a WHERE a.attrelid::regclass::text = ANY($1) AND a.attnum > 0 AND NOT a.attisdropped
    UNION ALL SELECT c.oid::regclass::text || ':' || coalesce(c.relacl::text, '') || ':' || c.relrowsecurity
      FROM pg_class c WHERE c.oid::regclass::text = ANY($1)
    UNION ALL SELECT 'policies:' || count(*) FROM pg_policy WHERE polrelid::regclass::text = ANY($1)
    UNION ALL SELECT 'triggers:' || count(*) FROM pg_trigger WHERE tgrelid::regclass::text = ANY($1) AND NOT tgisinternal) s`,
  [TABLES]))[0].shape;

describe('M627 access (S5, Appendix A)', () => {
  it('nine tables, RLS on, no policy; anon and authenticated have no right and are refused; service_role has SELECT/INSERT/UPDATE/DELETE only', async () => {
    for (const t of TABLES) {
      const [c] = await q<{ rls: boolean; policies: number }>(`SELECT relrowsecurity AS rls,
        (SELECT count(*)::int FROM pg_policy WHERE polrelid = c.oid) AS policies FROM pg_class c WHERE oid = $1::regclass`, [`public.${t}`]);
      expect(c, t).toEqual({ rls: true, policies: 0 });
      for (const priv of ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) {
        for (const role of ['anon', 'authenticated', 'public']) {
          expect(await one<boolean>(`SELECT has_table_privilege($1, $2, $3)`, [role, `public.${t}`, priv]), `${role} ${priv} ${t}`).toBe(false);
        }
        expect(await one<boolean>(`SELECT has_table_privilege('service_role', $1, $2)`, [`public.${t}`, priv]), `service_role ${priv} ${t}`)
          .toBe(['SELECT', 'INSERT', 'UPDATE', 'DELETE'].includes(priv));
      }
      for (const role of ['anon', 'authenticated']) {
        expect(await outcome(as(role, `SELECT 1 FROM public.${t} LIMIT 1`)), `${role} reads ${t}`).toBe('42501');
        expect(await outcome(as(role, `DELETE FROM public.${t}`)), `${role} deletes ${t}`).toBe('42501');
      }
      expect(await outcome(svc(`TRUNCATE public.${t} CASCADE`)), `service_role truncates ${t}`).toBe('42501');
    }
  });
});

describe('M627 data (S2)', () => {
  it('service_role writes the whole chain and reads it back; counts are per business-local day and shard', async () => {
    const biz = await business();
    const lineId = await line(biz);
    const batchId = await batch(biz, lineId);
    const item = await itemCode(biz, lineId, batchId);
    const phoneA = hex();
    const phoneB = hex();
    await svc(`UPDATE public.genuine_item_codes SET first_checked_at = now(), first_checker_key = $2, distinct_checkers = 1 WHERE id = $1`, [item, phoneA]);
    await svc(`INSERT INTO public.genuine_checker_records (item_code_id, phone_key, business_id, first_result) VALUES ($1, $2, $3, 'first')`, [item, phoneA, biz]);
    await found(biz, item, phoneA, 'first');
    await svc(`UPDATE public.genuine_item_codes SET distinct_checkers = 2, flagged_at = now(), review_state = 'open' WHERE id = $1`, [item]);
    await svc(`INSERT INTO public.genuine_checker_records (item_code_id, phone_key, business_id, first_result, warned) VALUES ($1, $2, $3, 'repeat_warning', true)`, [item, phoneB, biz]);
    const warnEvent = await found(biz, item, phoneB, 'repeat_warning');
    await report(biz, warnEvent, phoneB, { item });
    await svc(`INSERT INTO public.genuine_age_confirmations (business_id, phone_key) VALUES ($1, $2)`, [biz, phoneA]);
    await svc(`INSERT INTO public.genuine_line_daily_counts (business_id, product_line_id, day, shard, checks, genuine_first_checks, warnings, reports, flagged_codes)
      VALUES ($1, $2, (now() AT TIME ZONE 'Africa/Lagos')::date, 3, 2, 1, 1, 1, 1)`, [biz, lineId]);
    await svc(`INSERT INTO public.genuine_line_daily_counts (business_id, product_line_id, day, shard, checks)
      VALUES ($1, $2, (now() AT TIME ZONE 'Africa/Lagos')::date, 7, 5)`, [biz, lineId]);
    await svc(`INSERT INTO public.genuine_business_daily_counts (business_id, day, shard, not_found_checks, billable_checks)
      VALUES ($1, (now() AT TIME ZONE 'Africa/Lagos')::date, 0, 4, 6)`, [biz]);
    const [code] = await svc<Row>(`SELECT distinct_checkers, review_state, (flagged_at IS NOT NULL) AS flagged FROM public.genuine_item_codes WHERE id = $1`, [item]);
    expect(code).toEqual({ distinct_checkers: 2, review_state: 'open', flagged: true });
    expect(await svc(`SELECT phone_key, warned FROM public.genuine_checker_records WHERE item_code_id = $1 ORDER BY warned`, [item]))
      .toEqual([{ phone_key: phoneA, warned: false }, { phone_key: phoneB, warned: true }]);
    const [sum] = await svc<{ checks: string }>(`SELECT sum(checks)::text AS checks FROM public.genuine_line_daily_counts WHERE product_line_id = $1`, [lineId]);
    expect(sum.checks).toBe('7');
    expect(await outcome(svc(`INSERT INTO public.genuine_line_daily_counts (business_id, product_line_id, day, shard) VALUES ($1, $2, current_date, 16)`, [biz, lineId]))).toBe('23514');
    expect(await outcome(svc(`UPDATE public.genuine_business_daily_counts SET billable_checks = -1 WHERE business_id = $1`, [biz]))).toBe('23514');
  });

  it("a batch, code, count, checker record, check event or report cannot point at another business's line, batch, code or check", async () => {
    const a = await business();
    const b = await business();
    const lineA = await line(a);
    const lineA2 = await line(a);
    const batchA = await batch(a, lineA);
    expect(await outcome(svc(`INSERT INTO public.genuine_upload_batches (business_id, product_line_id, source) VALUES ($1, $2, 'generated')`, [b, lineA]))).toBe('23503');
    expect(await outcome(itemCode(b, lineA, batchA))).toBe('23503');
    expect(await outcome(itemCode(a, lineA2, batchA))).toBe('23503');
    expect(await outcome(svc(`INSERT INTO public.genuine_line_daily_counts (business_id, product_line_id, day, shard) VALUES ($1, $2, current_date, 0)`, [b, lineA]))).toBe('23503');
    const codeA = await itemCode(a, lineA, batchA);
    // Checker record, check event and report: each names a code (and a report a check) of its own business only.
    expect(await outcome(svc(`INSERT INTO public.genuine_checker_records (item_code_id, phone_key, business_id, first_result) VALUES ($1, $2, $3, 'first')`, [codeA, hex(), b]))).toBe('23503');
    expect(await outcome(svc(`INSERT INTO public.genuine_checker_records (item_code_id, phone_key, business_id, first_result) VALUES ($1, $2, $3, 'first')`, [codeA, hex(), a]))).toBe('ok');
    expect(await outcome(found(b, codeA))).toBe('23503');
    const eventA = await found(a, codeA);
    const eventB = await notFound(b);
    expect(await outcome(report(b, eventA, hex(), { submitted: hex() }))).toBe('23503');
    expect(await outcome(report(b, eventB, hex(), { item: codeA }))).toBe('23503');
    expect(await outcome(report(a, eventA, hex(), { item: codeA }))).toBe('ok');
    expect(await outcome(report(b, eventB, hex(), { submitted: hex() }))).toBe('ok');
  });

  it('one code hash per business (another business may hold it); one check event per inbound message id', async () => {
    const a = await business();
    const b = await business();
    const lineA = await line(a);
    const batchA = await batch(a, lineA);
    const lineB = await line(b);
    const batchB = await batch(b, lineB);
    const hash = hex();
    const item = await itemCode(a, lineA, batchA, hash);
    expect(await outcome(itemCode(a, lineA, batchA, hash))).toBe('23505');
    expect(await outcome(itemCode(b, lineB, batchB, hash))).toBe('ok');
    const message = `wamid.${randomUUID()}`;
    await found(a, item, hex(), 'first', message);
    expect(await outcome(found(a, item, hex(), 'repeat_below', message))).toBe('23505');
    // Every check is one inbound WhatsApp message (B2, S6): the message id is required.
    expect(await outcome(found(a, item, hex(), 'repeat_below', null))).toBe('23502');
  });

  it('one report per check, and one per phone per code, for found and for not-found codes (F12)', async () => {
    const biz = await business();
    const lineId = await line(biz);
    const item = await itemCode(biz, lineId, await batch(biz, lineId));
    const phone = hex();
    const first = await found(biz, item, phone, 'repeat_warning');
    const second = await found(biz, item, phone, 'repeat_warning');
    await report(biz, first, phone, { item });
    expect(await outcome(report(biz, first, hex(), { item }))).toBe('23505');
    expect(await outcome(report(biz, second, phone, { item }))).toBe('23505');
    const other = hex();
    expect(await outcome(report(biz, await found(biz, item, other, 'repeat_warning'), other, { item }))).toBe('ok');
    const submitted = hex();
    const miss1 = await notFound(biz, submitted, phone);
    const miss2 = await notFound(biz, submitted, phone);
    await report(biz, miss1, phone, { submitted });
    expect(await outcome(report(biz, miss2, phone, { submitted }))).toBe('23505');
    expect(await outcome(report(biz, await notFound(biz, hex(), phone), phone, { item, submitted: hex() }))).toBe('23514');
  });

  it('check event shape: a found code names the item code, not-found keeps only the submitted hash; results outside the list are refused', async () => {
    const biz = await business();
    const lineId = await line(biz);
    const item = await itemCode(biz, lineId, await batch(biz, lineId));
    for (const result of ['first', 'repeat_first_checker', 'first_checker_after_flag', 'repeat_below', 'repeat_warning', 'voided', 'age_no']) {
      expect(await outcome(found(biz, item, hex(), result)), result).toBe('ok');
    }
    expect(await outcome(notFound(biz))).toBe('ok');
    const insert = (itemId: string | null, submitted: string | null, result: string) => svc(`INSERT INTO public.genuine_check_events
      (business_id, item_code_id, submitted_code_hash, phone_key, result, inbound_message_id) VALUES ($1, $2, $3, $4, $5, $6)`,
    [biz, itemId, submitted, hex(), result, `wamid.${randomUUID()}`]);
    expect(await outcome(insert(item, null, 'not_found'))).toBe('23514');
    expect(await outcome(insert(null, hex(), 'first'))).toBe('23514');
    expect(await outcome(insert(item, hex(), 'first'))).toBe('23514');
    expect(await outcome(insert(null, null, 'not_found'))).toBe('23514');
    expect(await outcome(insert(item, null, 'too_many'))).toBe('23514');
    expect(await outcome(insert(item, null, 'busy'))).toBe('23514');
    expect(await outcome(svc(`INSERT INTO public.genuine_checker_records (item_code_id, phone_key, business_id, first_result) VALUES ($1, $2, $3, 'not_found')`, [item, hex(), biz]))).toBe('23514');
  });

  it('formats: hashes and phone keys are 64 lower-case hex, the suffix is 4 of A–Z/0–9, the raw phone is +E.164', async () => {
    const biz = await business();
    const lineId = await line(biz);
    const batchId = await batch(biz, lineId);
    const codeWith = (hash: string, suffix: string) => svc(`INSERT INTO public.genuine_item_codes
      (business_id, product_line_id, batch_id, normalized_code_hash, encrypted_code, display_suffix) VALUES ($1, $2, $3, $4, 'enc', $5)`,
      [biz, lineId, batchId, hash, suffix]);
    expect(await outcome(codeWith(hex().toUpperCase(), 'N2WF'))).toBe('23514');
    expect(await outcome(codeWith('ABC123DEF4', 'N2WF'))).toBe('23514');
    expect(await outcome(codeWith(hex(), 'n2wf'))).toBe('23514');
    expect(await outcome(codeWith(hex(), 'N2WF5'))).toBe('23514');
    const item = await itemCode(biz, lineId, batchId);
    expect(await outcome(found(biz, item, '+2348022222222'))).toBe('23514');
    expect(await outcome(svc(`INSERT INTO public.genuine_age_confirmations (business_id, phone_key) VALUES ($1, '2348022222222')`, [biz]))).toBe('23514');
    const ev = await found(biz, item, hex(), 'repeat_warning');
    expect(await outcome(svc(`INSERT INTO public.genuine_reports (business_id, check_event_id, item_code_id, phone_key, shop_text, reporter_phone)
      VALUES ($1, $2, $3, $4, 'Yaba', '2348022222222')`, [biz, ev, item, hex()]))).toBe('23514');
  });

  it('product line rules: product name required, details are single lines, placement, threshold 2–1000, status', async () => {
    const biz = await business();
    const ins = (name: string | null, extra = '', vals: unknown[] = []) => svc(`INSERT INTO public.genuine_product_lines
      (business_id, product_name, code_placement, flag_threshold${extra ? ', ' + extra.split('=')[0] : ''})
      VALUES ($1, $2, 'visible', 3${extra ? ', $3' : ''})`, [biz, name, ...vals]);
    expect(await outcome(ins(null))).toBe('23502');
    expect(await outcome(ins('   '))).toBe('23514');
    expect(await outcome(ins('Lager\nStout'))).toBe('23514');
    expect(await outcome(ins('Lager', 'note=', ['Keep cool\nand dry']))).toBe('23514');
    expect(await outcome(ins('Lager', 'note=', ['x'.repeat(301)]))).toBe('23514');
    expect(await outcome(ins('Lager', 'batch_label=', ['B-2026-11']))).toBe('ok');
    const raw = (placement: string, threshold: number, status = 'active') => svc(`INSERT INTO public.genuine_product_lines
      (business_id, product_name, code_placement, flag_threshold, status) VALUES ($1, 'Lager', $2, $3, $4)`, [biz, placement, threshold, status]);
    expect(await outcome(raw('inside', 2))).toBe('23514');
    expect(await outcome(raw('hidden', 1))).toBe('23514');
    expect(await outcome(raw('hidden', 1001))).toBe('23514');
    expect(await outcome(raw('hidden', 2, 'deleted'))).toBe('23514');
    expect(await outcome(raw('visible', 3, 'archived'))).toBe('ok');
    const [d] = await svc<{ age_check: boolean; status: string }>(`INSERT INTO public.genuine_product_lines (business_id, product_name, code_placement, flag_threshold)
      VALUES ($1, 'Lager', 'hidden', 2) RETURNING age_check, status`, [biz]);
    expect(d).toEqual({ age_check: false, status: 'active' });
  });

  it('batch rules: 5,000,000-row cap, completed and failed stamps, file only for uploads, void only once completed, failed rows never hold code text', async () => {
    const biz = await business();
    const lineId = await line(biz);
    const ins = (cols: string, vals: string) => svc(`INSERT INTO public.genuine_upload_batches (business_id, product_line_id, ${cols}) VALUES ($1, $2, ${vals})`, [biz, lineId]);
    expect(await outcome(ins('source, total_rows', `'uploaded', 5000000`))).toBe('ok');
    expect(await outcome(ins('source, total_rows', `'uploaded', 5000001`))).toBe('23514');
    expect(await outcome(ins('source, total_rows, inserted_rows', `'uploaded', 5, 6`))).toBe('23514');
    expect(await outcome(ins('source, status', `'generated', 'completed'`))).toBe('23514');
    expect(await outcome(ins('source, completed_at', `'generated', now()`))).toBe('23514');
    expect(await outcome(ins('source, status', `'uploaded', 'failed'`))).toBe('23514');
    expect(await outcome(ins('source, failure_reason', `'uploaded', 'invalid_rows'`))).toBe('23514');
    expect(await outcome(ins('source, file_path', `'generated', 'genuine/b/x.csv'`))).toBe('23514');
    expect(await outcome(ins('source, file_path', `'uploaded', 'genuine/b/x.csv'`))).toBe('ok');
    expect(await outcome(ins('source, voided_at', `'uploaded', now()`))).toBe('23514');
    expect(await outcome(ins('source, status, completed_at, voided_at', `'generated', 'completed', now(), now()`))).toBe('ok');
    const failed = (rows: string) => ins('source, status, failure_reason, error_count, error_rows', `'uploaded', 'failed', 'invalid_rows', 2, '${rows}'::jsonb`);
    expect(await outcome(failed('[{"row": 3, "reason": "bad_format"}, {"row": 9, "reason": "used_promo_code"}]'))).toBe('ok');
    for (const bad of ['[{"row": 3, "reason": "ABC123DEF4"}]', '[{"row": 3, "reason": "bad_format", "code": "ABC123DEF4"}]',
      '["ABC123DEF4"]', '[{"row": 0, "reason": "bad_format"}]', '[{"row": 1.5, "reason": "bad_format"}]', '[{"row": "3", "reason": "bad_format"}]',
      '[]', '{"row": 3, "reason": "bad_format"}', JSON.stringify(Array.from({ length: 101 }, (_, i) => ({ row: i + 1, reason: 'bad_format' })))]) {
      expect(await outcome(failed(bad)), bad.slice(0, 60)).toBe('23514');
    }
    expect(await outcome(ins('source, status, error_rows', `'uploaded', 'validating', '[{"row": 3, "reason": "bad_format"}]'::jsonb`))).toBe('23514');
  });

  it('item code state rules: void stamp, a first check needs its phone key and a count, flag state and review stamps', async () => {
    const biz = await business();
    const lineId = await line(biz);
    const batchId = await batch(biz, lineId);
    const set = async (sets: string) => outcome(svc(`UPDATE public.genuine_item_codes SET ${sets} WHERE id = $1`, [await itemCode(biz, lineId, batchId)]));
    expect(await set(`status = 'void'`)).toBe('23514');
    expect(await set(`status = 'void', voided_at = now()`)).toBe('ok');
    expect(await set(`voided_at = now()`)).toBe('23514');
    expect(await set(`first_checked_at = now(), distinct_checkers = 1`)).toBe('23514');
    expect(await set(`first_checked_at = now(), first_checker_key = '${hex()}'`)).toBe('23514');
    expect(await set(`distinct_checkers = 1`)).toBe('23514');
    expect(await set(`first_checked_at = now(), first_checker_key = '${hex()}', distinct_checkers = 1`)).toBe('ok');
    expect(await set(`flagged_at = now()`)).toBe('23514');
    expect(await set(`review_state = 'open'`)).toBe('23514');
    expect(await set(`flagged_at = now(), review_state = 'reviewed'`)).toBe('23514');
    expect(await set(`flagged_at = now() - interval '1 minute', review_state = 'reviewed', reviewed_at = now()`)).toBe('ok');
    expect(await set(`flagged_at = now(), review_state = 'dismissed'`)).toBe('23514');
    expect(await set(`flagged_at = now() - interval '1 minute', review_state = 'dismissed', dismissed_at = now(), checkers_since_dismissal = 0`)).toBe('ok');
    expect(await set(`flagged_at = now(), review_state = 'closed'`)).toBe('23514');
    expect(await set(`checkers_since_dismissal = -1`)).toBe('23514');
  });

  it('C6: state_changed_at is always the latest flag, review, dismissal or void stamp; an update that writes no stamp leaves it as it is', async () => {
    const biz = await business();
    const lineId = await line(biz);
    const item = await itemCode(biz, lineId, await batch(biz, lineId));
    const set = (sets: string) => outcome(svc(`UPDATE public.genuine_item_codes SET ${sets} WHERE id = $1`, [item]));
    const changedAt = async () => (await svc<{ t: string }>(`SELECT to_char(state_changed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') AS t FROM public.genuine_item_codes WHERE id = $1`, [item]))[0].t;
    const T = (n: number) => `'2026-12-16 10:0${n}:00+00'::timestamptz`;
    expect(await changedAt()).toBeNull();
    expect(await set(`first_checked_at = now(), first_checker_key = '${hex()}', distinct_checkers = 2`)).toBe('ok');
    expect(await changedAt()).toBeNull();
    expect(await set(`flagged_at = ${T(1)}, review_state = 'open'`)).toBe('ok');
    expect(await changedAt()).toBe('2026-12-16 10:01');
    expect(await set(`review_state = 'reviewed', reviewed_at = ${T(2)}`)).toBe('ok');
    expect(await changedAt()).toBe('2026-12-16 10:02');
    expect(await set(`review_state = 'dismissed', dismissed_at = ${T(3)}, checkers_since_dismissal = 0`)).toBe('ok');
    expect(await changedAt()).toBe('2026-12-16 10:03');
    // Re-flag after the dismissal (Q27 A).
    expect(await set(`flagged_at = ${T(4)}, review_state = 'open'`)).toBe('ok');
    expect(await changedAt()).toBe('2026-12-16 10:04');
    expect(await set(`status = 'void', voided_at = ${T(5)}`)).toBe('ok');
    expect(await changedAt()).toBe('2026-12-16 10:05');
    // Updates that write no stamp (a new checker, the same state written again, DEFAULT) leave it unchanged.
    expect(await set(`distinct_checkers = distinct_checkers + 1, checkers_since_dismissal = checkers_since_dismissal + 1`)).toBe('ok');
    expect(await set(`review_state = review_state, status = status, state_changed_at = DEFAULT`)).toBe('ok');
    expect(await changedAt()).toBe('2026-12-16 10:05');
  });

  it('C6 refusals: state_changed_at cannot be written directly; a review, dismissal or re-flag that keeps the other stamps needs a newer one; stamps not newer than the other review stamps, and infinite stamps, are refused', async () => {
    const biz = await business();
    const lineId = await line(biz);
    const batchId = await batch(biz, lineId);
    const T = (n: number) => `'2026-12-16 10:0${n}:00+00'::timestamptz`;
    const fresh = async (sets = '') => {
      const id = await itemCode(biz, lineId, batchId);
      if (sets) await svc(`UPDATE public.genuine_item_codes SET ${sets} WHERE id = $1`, [id]);
      return (more: string) => outcome(svc(`UPDATE public.genuine_item_codes SET ${more} WHERE id = $1`, [id]));
    };
    // Written directly: refused on insert and on update, whatever the value (move-back, infinity, NULL, a no-op bump).
    expect(await outcome(svc(`INSERT INTO public.genuine_item_codes (business_id, product_line_id, batch_id, normalized_code_hash,
      encrypted_code, display_suffix, state_changed_at) VALUES ($1, $2, $3, $4, 'v1:iv:tag:ciphertext', 'N2WF', now())`,
    [biz, lineId, batchId, hex()]))).toBe('428C9');
    const flagged = await fresh(`flagged_at = ${T(4)}, review_state = 'open', status = 'void', voided_at = ${T(5)}`);
    for (const value of [T(4), `'infinity'`, 'NULL', 'now()', 'state_changed_at']) {
      expect(await flagged(`state_changed_at = ${value}`), value).toBe('428C9');
    }
    // Flagged at 10:02. A review or dismissal at or before the flag (equal or back-dated) is refused; a later one is not.
    const open = await fresh(`flagged_at = ${T(2)}, review_state = 'open'`);
    for (const stamp of [T(2), T(1)]) {
      expect(await open(`review_state = 'reviewed', reviewed_at = ${stamp}`), stamp).toBe('23514');
      expect(await open(`review_state = 'dismissed', dismissed_at = ${stamp}`), stamp).toBe('23514');
    }
    expect(await open(`review_state = 'reviewed'`)).toBe('23514');
    expect(await open(`review_state = 'reviewed', reviewed_at = ${T(3)}`)).toBe('ok');
    // Reviewed at 10:03, keeping the review stamp: back to open with no new flag, or a dismissal not newer than the review, is refused.
    expect(await open(`review_state = 'open'`)).toBe('23514');
    expect(await open(`review_state = 'dismissed', dismissed_at = ${T(3)}`)).toBe('23514');
    expect(await open(`review_state = 'dismissed', dismissed_at = ${T(4)}`)).toBe('ok');
    // Dismissed at 10:04, keeping the dismissal stamp: a re-flag that keeps the old flag, or one not newer than the dismissal, is refused.
    expect(await open(`review_state = 'open'`)).toBe('23514');
    expect(await open(`review_state = 'open', flagged_at = ${T(4)}`)).toBe('23514');
    expect(await open(`review_state = 'reviewed', reviewed_at = ${T(3)}`)).toBe('23514');
    expect(await open(`review_state = 'open', flagged_at = ${T(5)}`)).toBe('ok');
    // A code never flagged has no review or dismissal stamp.
    const unflagged = await fresh();
    expect(await unflagged(`reviewed_at = ${T(1)}`)).toBe('23514');
    expect(await unflagged(`dismissed_at = ${T(1)}`)).toBe('23514');
    // Every stamp is finite.
    for (const sets of [`flagged_at = 'infinity', review_state = 'open'`, `status = 'void', voided_at = 'infinity'`,
      `first_checked_at = 'infinity', first_checker_key = '${hex()}', distinct_checkers = 1`, `status = 'void', voided_at = '-infinity'`]) {
      expect(await (await fresh())(sets), sets).toBe('23514');
    }
    const reviewInf = await fresh(`flagged_at = ${T(1)}, review_state = 'open'`);
    expect(await reviewInf(`review_state = 'reviewed', reviewed_at = 'infinity'`)).toBe('23514');
    expect(await reviewInf(`review_state = 'dismissed', dismissed_at = 'infinity'`)).toBe('23514');
  });

  it('C6 boundary, out of reach of a CHECK and left to the path PRs: clearing a later stamp, rewriting a stamp earlier, a back-dated void and a far-future stamp are accepted, and state_changed_at follows them', async () => {
    const biz = await business();
    const lineId = await line(biz);
    const batchId = await batch(biz, lineId);
    const T = (n: number) => `'2026-12-16 10:0${n}:00+00'::timestamptz`;
    const fresh = async (sets: string) => {
      const id = await itemCode(biz, lineId, batchId);
      await svc(`UPDATE public.genuine_item_codes SET ${sets} WHERE id = $1`, [id]);
      return {
        set: (more: string) => outcome(svc(`UPDATE public.genuine_item_codes SET ${more} WHERE id = $1`, [id])),
        changedAt: async () => (await svc<{ t: string }>(`SELECT to_char(state_changed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI') AS t
          FROM public.genuine_item_codes WHERE id = $1`, [id]))[0].t,
      };
    };
    // Reviewed -> open by clearing the review stamp, keeping the old flag: moves back to the flag.
    const reviewed = await fresh(`flagged_at = ${T(2)}, review_state = 'reviewed', reviewed_at = ${T(3)}`);
    expect(await reviewed.set(`review_state = 'open', reviewed_at = NULL`)).toBe('ok');
    expect(await reviewed.changedAt()).toBe('2026-12-16 10:02');
    // Dismissed -> open by clearing the dismissal stamp, keeping the old flag: moves back to the flag.
    const dismissed = await fresh(`flagged_at = ${T(2)}, review_state = 'dismissed', dismissed_at = ${T(4)}`);
    expect(await dismissed.set(`review_state = 'open', dismissed_at = NULL`)).toBe('ok');
    expect(await dismissed.changedAt()).toBe('2026-12-16 10:02');
    // A review stamp rewritten earlier but still after the flag: moves back with it.
    const rewritten = await fresh(`flagged_at = ${T(2)}, review_state = 'reviewed', reviewed_at = ${T(4)}`);
    expect(await rewritten.set(`reviewed_at = ${T(3)}`)).toBe('ok');
    expect(await rewritten.changedAt()).toBe('2026-12-16 10:03');
    // A void stamped before the flag: accepted, and it does not move state_changed_at.
    const voided = await fresh(`flagged_at = ${T(4)}, review_state = 'open'`);
    expect(await voided.set(`status = 'void', voided_at = ${T(1)}`)).toBe('ok');
    expect(await voided.changedAt()).toBe('2026-12-16 10:04');
    // A far-future finite stamp: accepted.
    const future = await fresh(`flagged_at = ${T(1)}, review_state = 'open'`);
    expect(await future.set(`flagged_at = '9999-12-31 00:00:00+00'`)).toBe('ok');
    expect(await future.changedAt()).toBe('9999-12-31 00:00');
  });

  it('C6 and C7 read indexes: changed codes per business by time; check events and reports per business by time', async () => {
    const defs = await q<{ name: string; def: string }>(`SELECT indexname AS name, indexdef AS def FROM pg_indexes
      WHERE schemaname = 'public' AND indexname = ANY($1) ORDER BY indexname`,
      [['genuine_check_events_business_created_idx', 'genuine_item_codes_state_changed_idx', 'genuine_reports_business_created_idx']]);
    expect(defs.map((d) => [d.name, d.def.replace(/^.* USING btree /, '')])).toEqual([
      ['genuine_check_events_business_created_idx', '(business_id, created_at)'],
      ['genuine_item_codes_state_changed_idx', '(business_id, state_changed_at) WHERE (state_changed_at IS NOT NULL)'],
      ['genuine_reports_business_created_idx', '(business_id, created_at)'],
    ]);
  });

  it('report clearing (Q10 A): shop and raw phone required until cleared; clearing removes phone and name and keeps the phone key', async () => {
    const biz = await business();
    const lineId = await line(biz);
    const item = await itemCode(biz, lineId, await batch(biz, lineId));
    const phone = hex();
    const ev = await found(biz, item, phone, 'repeat_warning');
    const ins = (shop: string | null, raw: string | null, lat: number | null, lng: number | null) => svc(`INSERT INTO public.genuine_reports
      (business_id, check_event_id, item_code_id, phone_key, shop_text, reporter_phone, location_lat, location_lng) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [biz, ev, item, phone, shop, raw, lat, lng]);
    expect(await outcome(ins(null, '+2348022222222', null, null))).toBe('23514');
    expect(await outcome(ins('Yaba', null, null, null))).toBe('23514');
    expect(await outcome(ins('Yaba', '+2348022222222', 6.5, null))).toBe('23514');
    expect(await outcome(ins('Yaba', '+2348022222222', 91, 3.3))).toBe('23514');
    const [r] = await ins('Yaba', '+2348022222222', 6.5158, 3.3769) as { id?: string }[];
    expect(r).toBeUndefined();
    const id = await one<string>(`SELECT id FROM public.genuine_reports WHERE check_event_id = $1`, [ev]);
    expect(await outcome(svc(`UPDATE public.genuine_reports SET cleared_at = now() WHERE id = $1`, [id]))).toBe('23514');
    expect(await outcome(svc(`UPDATE public.genuine_reports SET reporter_phone = NULL WHERE id = $1`, [id]))).toBe('23514');
    expect(await outcome(svc(`UPDATE public.genuine_reports SET cleared_at = now(), reporter_phone = NULL, reporter_name = NULL,
      location_lat = NULL, location_lng = NULL WHERE id = $1`, [id]))).toBe('ok');
    const [after] = await svc<Row>(`SELECT phone_key, reporter_phone, reporter_name, shop_text FROM public.genuine_reports WHERE id = $1`, [id]);
    expect(after).toEqual({ phone_key: phone, reporter_phone: null, reporter_name: null, shop_text: 'Yaba' });
    expect(await outcome(svc(`UPDATE public.genuine_reports SET reporter_name = 'Ada' WHERE id = $1`, [id]))).toBe('23514');
  });

  it("a checked code, its batch and a reported check event cannot be deleted; an unchecked failed batch's codes can; deleting the business removes everything", async () => {
    const biz = await business();
    const lineId = await line(biz);
    const batchId = await batch(biz, lineId);
    const item = await itemCode(biz, lineId, batchId);
    const phone = hex();
    await svc(`INSERT INTO public.genuine_checker_records (item_code_id, phone_key, business_id, first_result) VALUES ($1, $2, $3, 'first')`, [item, phone, biz]);
    const ev = await found(biz, item, phone, 'first');
    await report(biz, ev, phone, { item });
    expect(await outcome(svc(`DELETE FROM public.genuine_item_codes WHERE id = $1`, [item]))).toBe('23503');
    expect(await outcome(svc(`DELETE FROM public.genuine_upload_batches WHERE id = $1`, [batchId]))).toBe('23503');
    expect(await outcome(svc(`DELETE FROM public.genuine_check_events WHERE id = $1`, [ev]))).toBe('23503');

    const [failing] = await svc<{ id: string }>(`INSERT INTO public.genuine_upload_batches (business_id, product_line_id, source, status, total_rows)
      VALUES ($1, $2, 'uploaded', 'inserting', 3) RETURNING id`, [biz, lineId]);
    for (let i = 0; i < 3; i++) await itemCode(biz, lineId, failing.id);
    await svc(`UPDATE public.genuine_upload_batches SET status = 'failed', failure_reason = 'database_error' WHERE id = $1`, [failing.id]);
    expect(await outcome(svc(`DELETE FROM public.genuine_item_codes WHERE batch_id = $1`, [failing.id]))).toBe('ok');

    await svc(`INSERT INTO public.genuine_age_confirmations (business_id, phone_key) VALUES ($1, $2)`, [biz, phone]);
    await svc(`INSERT INTO public.genuine_line_daily_counts (business_id, product_line_id, day, shard, checks) VALUES ($1, $2, current_date, 0, 1)`, [biz, lineId]);
    await svc(`INSERT INTO public.genuine_business_daily_counts (business_id, day, shard, billable_checks) VALUES ($1, current_date, 0, 1)`, [biz]);
    await q(`DELETE FROM public.businesses WHERE id = $1`, [biz]);
    for (const t of TABLES) {
      expect(await one<number>(`SELECT count(*)::int FROM public.${t} WHERE business_id = $1`, [biz]), t).toBe(0);
    }
  });
});

describe('M627 re-run and rollback', () => {
  it('re-running the exact file changes nothing and keeps the rows', async () => {
    const biz = await business();
    await line(biz);
    const before = await catalog();
    const rows = await one<number>(`SELECT count(*)::int FROM public.genuine_product_lines`);
    await script(MIGRATION);
    expect(await catalog()).toBe(before);
    expect(await one<number>(`SELECT count(*)::int FROM public.genuine_product_lines`)).toBe(rows);
  });

  it('the rollback is refused while any table has a row; once empty it drops all nine and the file re-applies', async () => {
    const shape = await catalog();
    await expect(script(ROLLBACK)).rejects.toThrow('M627 rollback refused: roll back M637 first');
    for (const t of TABLES) expect(await one<string | null>(`SELECT to_regclass($1)::text`, [`public.${t}`]), t).not.toBeNull();
    // M637 attaches a trigger to M627's upload-batches table. Roll back the later
    // dependency first, then independently prove the original nonempty-table refusal.
    expect(await one<number>('SELECT count(*)::int FROM public.retired_bot_codes')).toBe(0);
    await script(ROLLBACK_637);
    expect(await one<string | null>("SELECT to_regclass('public.retired_bot_codes')::text")).toBeNull();
    await expect(script(ROLLBACK)).rejects.toThrow(/M627 rollback refused: public\.\w+ has rows/);
    for (const t of TABLES) expect(await one<string | null>(`SELECT to_regclass($1)::text`, [`public.${t}`]), t).not.toBeNull();
    await q(`DELETE FROM public.businesses WHERE id = ANY($1)`, [created]);
    for (const t of TABLES) expect(await one<number>(`SELECT count(*)::int FROM public.${t}`), t).toBe(0);
    // Even with empty M627 tables, the dependency guard must refuse a premature rollback.
    await script(MIGRATION_637);
    await expect(script(ROLLBACK)).rejects.toThrow('M627 rollback refused: roll back M637 first');
    await script(ROLLBACK_637);
    await script(ROLLBACK);
    for (const t of TABLES) expect(await one<string | null>(`SELECT to_regclass($1)::text`, [`public.${t}`]), t).toBeNull();
    await script(MIGRATION);
    await script(MIGRATION_637);
    expect(await one<boolean>("SELECT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.genuine_upload_batches'::regclass AND tgname = 'trg_retire_bot_code_on_batch' AND NOT tgisinternal)")).toBe(true);
    expect(await catalog()).toBe(shape);
  });
});
