/**
 * M637: Retired bot-code store and every-role trigger (requirements #1383 r7: S9, Q7 A, C4).
 * Real PostgreSQL (the release oracle database, every migration applied). Runs against TEST_DATABASE_URL.
 * FAILS, never skips, without it.
 *
 *   table        retired_bot_codes exists, RLS on, no policy
 *   C4           batch INSERT retires the current bot_code (idempotent)
 *   lock         bot_code freezes at the first batch, even before item codes exist (every role, including service_role)
 *   concurrency  both first batch and rename lock orders, both cross-business case-claim orders, rollback and unrelated-code isolation
 *   backfill     reservations from previously created batches
 *   isolation   non-READ COMMITTED claiming and batch paths refuse; unrelated writes remain available
 *   retired      INSERT/UPDATE of businesses.bot_code to a retired code is blocked
 *   delete       retirement survives business deletion (ON DELETE SET NULL)
 *   re-run       the exact file again changes nothing
 */
import { afterAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';

const URL_DB = process.env.TEST_DATABASE_URL;
if (!URL_DB) throw new Error('TEST_DATABASE_URL is required (real PostgreSQL); this test never skips');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(URL_DB).hostname)) throw new Error('Disposable local PostgreSQL required');

const MIGRATION = readFileSync('supabase/migrations/637_retired_bot_codes.sql', 'utf8');
const ROLLBACK = readFileSync('docs/ops/637-retired-bot-codes-rollback.sql', 'utf8');

const pool = new pg.Pool({ connectionString: URL_DB, max: 4 });
afterAll(() => pool.end());

type Row = Record<string, unknown>;
const q = async <T = Row>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];
const one = async <T>(sql: string, args: unknown[] = []) => Object.values((await q(sql, args))[0])[0] as T;

const roles = ['postgres', 'service_role'] as const;
const isolationLevels = ['REPEATABLE READ', 'SERIALIZABLE'] as const;
type HigherIsolation = typeof isolationLevels[number];
type TestRole = typeof roles[number];
const isolationCases = roles.flatMap(role => isolationLevels.map(isolation => ({ role, isolation })));

async function as<T = Row>(role: string, sql: string, args: unknown[] = [], isolation?: HigherIsolation): Promise<T[]> {
  const c = await pool.connect();
  try {
    await c.query(isolation ? `BEGIN ISOLATION LEVEL ${isolation}` : 'BEGIN');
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
async function script(sql: string) {
  const client = await pool.connect();
  try { await client.query(sql); } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
}

const outcome = async (p: Promise<unknown>) => {
  try { await p; return 'ok'; } catch (e) { return (e as { code?: string }).code ?? String(e); }
};

const hex = () => randomBytes(32).toString('hex');
const code = () => `M637-${randomUUID().slice(0, 8)}`.toUpperCase();

const created: string[] = [];

const businessInsert = `INSERT INTO public.businesses (id, name, slug, bot_code, owner_id, country_code, address, city, phone, status, subscription_tier, timezone)
    VALUES ($1, 'Test Shop', $2, $3, $4, 'NG', '1 Test Road', 'Yaba', '+2348011111111', 'active', 'growth', 'Africa/Lagos')`;
async function businessArgs(botCode: string | null): Promise<[string, string, string | null, string]> {
  const owner = randomUUID();
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@m637.test`]);
  const id = randomUUID();
  return [id, `m637-${id}`, botCode, owner];
}
async function business(botCode: string | null) {
  const args = await businessArgs(botCode);
  const [id] = args;
  await q(businessInsert, args);
  created.push(id);
  return id;
}
async function line(biz: string) {
  const [r] = await svc<{ id: string }>(`INSERT INTO public.genuine_product_lines (business_id, product_name, code_placement, flag_threshold)
    VALUES ($1, 'Sample Lager 60cl', 'hidden', 2) RETURNING id`, [biz]);
  return r.id;
}
const batchInsert = `INSERT INTO public.genuine_upload_batches
    (business_id, product_line_id, source, status, total_rows, inserted_rows, cursor_row, completed_at)
    VALUES ($1, $2, 'generated', 'completed', 10, 10, 10, now()) RETURNING id`;
async function batch(biz: string, lineId: string) {
  const [r] = await svc<{ id: string }>(batchInsert, [biz, lineId]);
  return r.id;
}
async function itemCode(biz: string, lineId: string, batchId: string) {
  const [r] = await svc<{ id: string }>(`INSERT INTO public.genuine_item_codes
    (business_id, product_line_id, batch_id, normalized_code_hash, encrypted_code, display_suffix)
    VALUES ($1, $2, $3, $4, 'v1:iv:tag:ciphertext', 'N2WF') RETURNING id`, [biz, lineId, batchId, hex()]);
  return r.id;
}

async function waitForLock(pid: number) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await one<boolean>("SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock')", [pid])) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('Expected competing transaction to wait for the business row lock');
}

async function runInterleaving(batchFirst: boolean) {
  const initial = code();
  const renamed = code();
  const biz = await business(initial);
  const lineId = await line(biz);
  const first = await pool.connect();
  const second = await pool.connect();
  let pending: Promise<string> | undefined;
  try {
    await first.query('BEGIN');
    await second.query('BEGIN');
    await first.query("SET LOCAL lock_timeout = '10s'");
    await second.query("SET LOCAL lock_timeout = '10s'");
    await first.query('SET LOCAL ROLE service_role');
    await second.query('SET LOCAL ROLE service_role');
    const secondPid = (await second.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const change = 'UPDATE public.businesses SET bot_code = $1 WHERE id = $2';
    if (batchFirst) {
      await first.query(batchInsert, [biz, lineId]);
      pending = outcome(second.query(change, [renamed, biz]));
    } else {
      await first.query(change, [renamed, biz]);
      pending = outcome(second.query(batchInsert, [biz, lineId]));
    }
    await waitForLock(secondPid);
    await first.query('COMMIT');
    expect(await pending).toBe(batchFirst ? '23514' : 'ok');
    await second.query(batchFirst ? 'ROLLBACK' : 'COMMIT');
    const expected = batchFirst ? initial : renamed;
    expect(await one<string>('SELECT bot_code FROM public.businesses WHERE id = $1', [biz])).toBe(expected);
    expect(await q('SELECT bot_code FROM public.retired_bot_codes WHERE business_id = $1', [biz])).toEqual([{ bot_code: expected }]);
  } finally {
    await first.query('ROLLBACK');
    if (pending) await pending;
    await second.query('ROLLBACK');
    first.release();
    second.release();
  }
}

async function runCaseClaimInterleaving(reservationFirst: boolean, commitFirst: boolean) {
  const raw = code().toLowerCase();
  const biz = await business(raw);
  const lineId = await line(biz);
  const args = await businessArgs(raw.toUpperCase());
  const [variantId] = args;
  const first = await pool.connect();
  const second = await pool.connect();
  let pending: Promise<string> | undefined;
  try {
    await first.query('BEGIN');
    await second.query('BEGIN');
    await first.query("SET LOCAL lock_timeout = '10s'");
    await second.query("SET LOCAL lock_timeout = '10s'");
    await first.query('SET LOCAL ROLE service_role');
    await second.query('SET LOCAL ROLE service_role');
    const secondPid = (await second.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    if (reservationFirst) {
      await first.query(batchInsert, [biz, lineId]);
      pending = outcome(second.query(businessInsert, args));
    } else {
      await first.query(businessInsert, args);
      pending = outcome(second.query(batchInsert, [biz, lineId]));
    }
    await waitForLock(secondPid);
    await first.query(commitFirst ? 'COMMIT' : 'ROLLBACK');
    expect(await pending).toBe(commitFirst ? '23514' : 'ok');
    await second.query(commitFirst ? 'ROLLBACK' : 'COMMIT');

    const reservationWon = reservationFirst === commitFirst;
    expect(await one<number>('SELECT count(*)::int FROM public.genuine_upload_batches WHERE business_id = $1', [biz]))
      .toBe(reservationWon ? 1 : 0);
    expect(await q('SELECT bot_code FROM public.retired_bot_codes WHERE business_id = $1', [biz]))
      .toEqual(reservationWon ? [{ bot_code: raw.toUpperCase() }] : []);
    expect(await one<number>('SELECT count(*)::int FROM public.businesses WHERE id = $1', [variantId]))
      .toBe(reservationWon ? 0 : 1);
  } finally {
    await first.query('ROLLBACK');
    if (pending) await pending;
    await second.query('ROLLBACK');
    first.release();
    second.release();
  }
}

async function openIsolationClients(role: TestRole, isolation: HigherIsolation) {
  const rc = await pool.connect();
  const higher = await pool.connect();
  try {
    await rc.query('BEGIN');
    await higher.query(`BEGIN ISOLATION LEVEL ${isolation}`);
    await rc.query(`SET LOCAL ROLE ${role}`);
    await higher.query(`SET LOCAL ROLE ${role}`);
    await rc.query("SET LOCAL lock_timeout = '5s'");
    await higher.query("SET LOCAL lock_timeout = '1s'");
    return { rc, higher };
  } catch (error) {
    await rc.query('ROLLBACK');
    await higher.query('ROLLBACK');
    rc.release();
    higher.release();
    throw error;
  }
}

describe('M637 retired bot-code store (S9, C4)', () => {
  it('rolls back an empty retirement store and re-applies', async () => {
    expect(await one<number>('SELECT count(*)::int FROM public.retired_bot_codes')).toBe(0);
    await script(ROLLBACK);
    expect(await one<string | null>("SELECT to_regclass('public.retired_bot_codes')::text")).toBeNull();
    await script(MIGRATION);
    expect(await one<string>("SELECT to_regclass('public.retired_bot_codes')::text")).toBe('retired_bot_codes');
  });
  it('backfills pre-existing batches with canonical reservations and replays without changing them', async () => {
    await script(ROLLBACK);
    const raw = code().toLowerCase();
    const biz = await business(raw);
    await batch(biz, await line(biz));
    await script(MIGRATION);
    const reserved = await q('SELECT bot_code FROM public.retired_bot_codes WHERE business_id = $1', [biz]);
    expect(reserved).toEqual([{ bot_code: raw.toUpperCase() }]);
    await script(MIGRATION);
    expect(await q('SELECT bot_code FROM public.retired_bot_codes WHERE business_id = $1', [biz])).toEqual(reserved);
    expect(await outcome(svc('UPDATE public.businesses SET bot_code = $1 WHERE id = $2', [code(), biz]))).toBe('23514');
  });

  it('table exists, RLS on, no policy', async () => {
    const [c] = await q<{ rls: boolean; policies: number }>(`SELECT relrowsecurity AS rls,
      (SELECT count(*)::int FROM pg_policy WHERE polrelid = c.oid) AS policies
      FROM pg_class c WHERE oid = 'public.retired_bot_codes'::regclass`);
    expect(c.rls).toBe(true);
    expect(c.policies).toBe(0);
  });

  it('grants read-only service access and no client access to the store', async () => {
    const privileges = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'];
    for (const role of ['anon', 'authenticated', 'service_role']) {
      for (const privilege of privileges) {
        expect(await one<boolean>("SELECT has_table_privilege($1, 'public.retired_bot_codes', $2)", [role, privilege]))
          .toBe(role === 'service_role' && privilege === 'SELECT');
      }
    }
    expect(await outcome(svc('SELECT bot_code FROM public.retired_bot_codes'))).toBe('ok');
    expect(await outcome(svc('INSERT INTO public.retired_bot_codes (bot_code) VALUES ($1)', [code()]))).toBe('42501');
    expect(await outcome(svc('DELETE FROM public.retired_bot_codes'))).toBe('42501');
    for (const role of ['anon', 'authenticated']) {
      expect(await outcome(as(role, 'SELECT bot_code FROM public.retired_bot_codes'))).toBe('42501');
    }
  });

  it('trigger functions are private definers with empty search paths and no app EXECUTE', async () => {
    for (const name of ['private.trg_guard_genuine_bot_code()', 'private.trg_retire_bot_code_on_batch()']) {
      const [fn] = await q<{ definer: boolean; config: string[] }>(
        'SELECT prosecdef AS definer, proconfig AS config FROM pg_proc WHERE oid = $1::regprocedure', [name]);
      expect(fn).toEqual({ definer: true, config: ['search_path=""'] });
      for (const role of ['anon', 'authenticated', 'service_role']) {
        expect(await one<boolean>("SELECT has_function_privilege($1, $2::regprocedure, 'EXECUTE')", [role, name])).toBe(false);
      }
    }
  });

  it('ON DELETE SET NULL foreign key', async () => {
    const [fk] = await q<{ ondelete: string }>(`SELECT confdeltype AS ondelete FROM pg_constraint
      WHERE conrelid = 'public.retired_bot_codes'::regclass AND contype = 'f'`);
    expect(fk.ondelete).toBe('n'); // 'n' = SET NULL
  });

  it('C4: batch INSERT retires the current bot_code (idempotent)', async () => {
    const c = code();
    const biz = await business(c);
    const lineId = await line(biz);

    const before = await one<number>(`SELECT count(*)::int FROM public.retired_bot_codes WHERE bot_code = $1`, [c]);
    expect(before).toBe(0);

    await batch(biz, lineId);
    expect(await one<number>(`SELECT count(*)::int FROM public.retired_bot_codes WHERE bot_code = $1`, [c])).toBe(1);

    // second batch: ON CONFLICT DO NOTHING
    await batch(biz, lineId);
    expect(await one<number>(`SELECT count(*)::int FROM public.retired_bot_codes WHERE bot_code = $1`, [c])).toBe(1);
  });

  it('freezes the first batch before any item rows exist while allowing unchanged-code updates', async () => {
    const c = code();
    const biz = await business(c);
    await batch(biz, await line(biz));
    expect(await one<number>('SELECT count(*)::int FROM public.genuine_item_codes WHERE business_id = $1', [biz])).toBe(0);
    expect(await outcome(svc('UPDATE public.businesses SET bot_code = $1 WHERE id = $2', [code(), biz]))).toBe('23514');
    expect(await outcome(svc('UPDATE public.businesses SET bot_code = $1 WHERE id = $2', [c, biz]))).toBe('ok');
    expect(await one<string>('SELECT bot_code FROM public.businesses WHERE id = $1', [biz])).toBe(c);
  });

  it('permits legacy null batches without a null reservation and then freezes the null code', async () => {
    const biz = await business(null);
    await batch(biz, await line(biz));
    expect(await one<number>('SELECT count(*)::int FROM public.retired_bot_codes WHERE business_id = $1', [biz])).toBe(0);
    expect(await outcome(svc('UPDATE public.businesses SET bot_code = $1 WHERE id = $2', [code(), biz]))).toBe('23514');
    expect(await one<string | null>('SELECT bot_code FROM public.businesses WHERE id = $1', [biz])).toBeNull();
  });

  it('reserves case-insensitively and prevents case variants from reusing that code', async () => {
    const c = code().toLowerCase();
    const biz = await business(c);
    await batch(biz, await line(biz));
    expect(await q('SELECT bot_code FROM public.retired_bot_codes WHERE business_id = $1', [biz])).toEqual([{ bot_code: c.toUpperCase() }]);
    const other = await business(code());
    expect(await outcome(svc('UPDATE public.businesses SET bot_code = $1 WHERE id = $2', [c.toUpperCase(), other]))).toBe('23514');
    // The lowercase variant already exists on the original business, but the uppercase
    // variant would pass a plain case-sensitive unique constraint; the guard rejects it.
    const owner = randomUUID();
    await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@m637.test`]);
    const id = randomUUID();
    expect(await outcome(svc(`INSERT INTO public.businesses (id, name, slug, bot_code, owner_id, country_code, address, city, phone, status, subscription_tier, timezone)
      VALUES ($1, 'New Shop', $2, $3, $4, 'NG', '1 Test Road', 'Yaba', '+2348011111111', 'active', 'growth', 'Africa/Lagos')`,
      [id, `m637-${id}`, c.toUpperCase(), owner]))).toBe('23514');
  });

  it('refuses a first batch while a different live business already has a case variant', async () => {
    const raw = code().toLowerCase();
    const biz = await business(raw);
    await business(raw.toUpperCase()); // Existing case-sensitive uniqueness rule remains intact.
    const lineId = await line(biz);
    expect(await outcome(batch(biz, lineId))).toBe('23514');
    expect(await one<number>('SELECT count(*)::int FROM public.genuine_upload_batches WHERE business_id = $1', [biz])).toBe(0);
    expect(await one<number>('SELECT count(*)::int FROM public.retired_bot_codes WHERE business_id = $1', [biz])).toBe(0);
  });

  it('a waiting case-variant claim loses when the first reservation commits', async () => {
    await runCaseClaimInterleaving(true, true);
  });

  it('a waiting case-variant claim succeeds when the first reservation rolls back', async () => {
    await runCaseClaimInterleaving(true, false);
  });

  it('a waiting batch is refused when a competing case-variant claim commits', async () => {
    await runCaseClaimInterleaving(false, true);
  });

  it('a waiting batch reserves when a competing case-variant claim rolls back', async () => {
    await runCaseClaimInterleaving(false, false);
  });

  it('an unrelated code claim does not wait for an open reservation', async () => {
    const initial = code();
    const biz = await business(initial);
    const lineId = await line(biz);
    const args = await businessArgs(code());
    const first = await pool.connect();
    const second = await pool.connect();
    try {
      await first.query('BEGIN');
      await second.query('BEGIN');
      await first.query("SET LOCAL lock_timeout = '5s'");
      await second.query("SET LOCAL lock_timeout = '1s'");
      await first.query('SET LOCAL ROLE service_role');
      await second.query('SET LOCAL ROLE service_role');
      await first.query(batchInsert, [biz, lineId]);
      // Finish and commit the unrelated claim before releasing the reservation lock.
      expect(await outcome(second.query(businessInsert, args))).toBe('ok');
      await second.query('COMMIT');
      await first.query('COMMIT');
      expect(await one<number>('SELECT count(*)::int FROM public.businesses WHERE id = $1', [args[0]])).toBe(1);
      expect(await one<number>('SELECT count(*)::int FROM public.retired_bot_codes WHERE bot_code = $1', [initial])).toBe(1);
    } finally {
      await first.query('ROLLBACK');
      await second.query('ROLLBACK');
      first.release();
      second.release();
    }
  });

  it('batch-before-rename uses the same business lock and rejects the waiting rename', async () => {
    await runInterleaving(true);
  });

  it('rename-before-batch uses the same business lock and reserves the committed new code', async () => {
    await runInterleaving(false);
  });

  it('guard blocks bot_code change when item codes exist', async () => {
    const c = code();
    const biz = await business(c);
    const lineId = await line(biz);
    const batchId = await batch(biz, lineId);
    await itemCode(biz, lineId, batchId);

    const r = await outcome(q(`UPDATE public.businesses SET bot_code = $1 WHERE id = $2`, [`${c}-NEW`, biz]));
    expect(r).toBe('23514');
  });

  it('guard applies to service_role (unlike 508)', async () => {
    const c = code();
    const biz = await business(c);
    const lineId = await line(biz);
    const batchId = await batch(biz, lineId);
    await itemCode(biz, lineId, batchId);

    const r = await outcome(svc(`UPDATE public.businesses SET bot_code = $1 WHERE id = $2`, [`${c}-SVC`, biz]));
    expect(r).toBe('23514');
  });

  it('guard allows bot_code change when NO batch exists', async () => {
    const c = code();
    const newC = code();
    const biz = await business(c);

    const r = await outcome(q(`UPDATE public.businesses SET bot_code = $1 WHERE id = $2`, [newC, biz]));
    expect(r).toBe('ok');
    expect(await one<string>(`SELECT bot_code FROM public.businesses WHERE id = $1`, [biz])).toBe(newC);
    expect(await one<number>('SELECT count(*)::int FROM public.retired_bot_codes WHERE business_id = $1', [biz])).toBe(0);
  });

  it('guard blocks INSERT of a retired bot_code', async () => {
    const c = code();
    await q(`INSERT INTO public.retired_bot_codes (bot_code) VALUES ($1) ON CONFLICT DO NOTHING`, [c]);

    const owner = randomUUID();
    await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@m637.test`]);
    const id = randomUUID();
    const r = await outcome(q(`INSERT INTO public.businesses (id, name, slug, bot_code, owner_id, country_code, address, city, phone, status, subscription_tier, timezone)
      VALUES ($1, 'New Shop', $2, $3, $4, 'NG', '1 Test Road', 'Yaba', '+2348011111111', 'active', 'growth', 'Africa/Lagos')`, [id, `m637-${id}`, c, owner]));
    expect(r).toBe('23514');
  });

  it('service_role cannot INSERT or UPDATE a retired bot_code', async () => {
    const retired = code();
    const active = await business(code());
    await q('INSERT INTO public.retired_bot_codes (bot_code) VALUES ($1)', [retired]);
    const owner = randomUUID();
    await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@m637.test`]);
    const id = randomUUID();
    expect(await outcome(svc(`INSERT INTO public.businesses (id, name, slug, bot_code, owner_id, country_code, address, city, phone, status, subscription_tier, timezone)
      VALUES ($1, 'New Shop', $2, $3, $4, 'NG', '1 Test Road', 'Yaba', '+2348011111111', 'active', 'growth', 'Africa/Lagos')`, [id, `m637-${id}`, retired, owner]))).toBe('23514');
    expect(await outcome(svc('UPDATE public.businesses SET bot_code = $1 WHERE id = $2', [retired, active]))).toBe('23514');
  });

  it('guard blocks UPDATE to a retired bot_code', async () => {
    const c1 = code();
    const c2 = code();
    const biz = await business(c1);
    await q(`INSERT INTO public.retired_bot_codes (bot_code) VALUES ($1) ON CONFLICT DO NOTHING`, [c2]);

    const r = await outcome(q(`UPDATE public.businesses SET bot_code = $1 WHERE id = $2`, [c2, biz]));
    expect(r).toBe('23514');
  });

  it('retirement survives business deletion (ON DELETE SET NULL)', async () => {
    const c = code();
    const biz = await business(c);
    const lineId = await line(biz);
    await batch(biz, lineId);

    const [before] = await q<{ business_id: string | null }>(`SELECT business_id FROM public.retired_bot_codes WHERE bot_code = $1`, [c]);
    expect(before.business_id).toBe(biz);

    await q(`DELETE FROM public.businesses WHERE id = $1`, [biz]);
    created.splice(created.indexOf(biz), 1);

    const [after] = await q<{ business_id: string | null }>(`SELECT business_id FROM public.retired_bot_codes WHERE bot_code = $1`, [c]);
    expect(after.business_id).toBeNull();

    // new business cannot use the deleted business's code
    const owner = randomUUID();
    await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@m637.test`]);
    const id = randomUUID();
    const r = await outcome(q(`INSERT INTO public.businesses (id, name, slug, bot_code, owner_id, country_code, address, city, phone, status, subscription_tier, timezone)
      VALUES ($1, 'New Shop', $2, $3, $4, 'NG', '1 Test Road', 'Yaba', '+2348011111111', 'active', 'growth', 'Africa/Lagos')`, [id, `m637-${id}`, c, owner]));
    expect(r).toBe('23514');
  });

  it('re-run: the migration file again changes nothing', async () => {
    const countBefore = await one<number>(`SELECT count(*)::int FROM public.retired_bot_codes`);
    await script(MIGRATION);
    const countAfter = await one<number>(`SELECT count(*)::int FROM public.retired_bot_codes`);
    expect(countAfter).toBe(countBefore);
  });

  it.each(isolationCases)('$role $isolation forbids code claims, code changes and any first batch but permits non-claims', async ({ role, isolation }) => {
    const current = code();
    const biz = await business(current);
    const nullBiz = await business(null);
    const lineId = await line(biz);
    const nullLineId = await line(nullBiz);
    const claim = await businessArgs(code());
    const noClaim = await businessArgs(null);
    const attempt = (sql: string, args: unknown[] = []) => outcome(as(role, sql, args, isolation));
    const change = 'UPDATE public.businesses SET bot_code = $1 WHERE id = $2';
    expect(await attempt(businessInsert, claim)).toBe('25001');
    expect(await attempt(change, [code(), biz])).toBe('25001');
    expect(await attempt(change, [null, biz])).toBe('25001');
    expect(await attempt(change, [code(), nullBiz])).toBe('25001');
    expect(await attempt(batchInsert, [biz, lineId])).toBe('25001');
    expect(await attempt(batchInsert, [nullBiz, nullLineId])).toBe('25001');
    expect(await attempt('UPDATE public.businesses SET name = $1 WHERE id = $2', ['Renamed shop', biz])).toBe('ok');
    expect(await attempt(change, [current, biz])).toBe('ok');
    expect(await attempt(businessInsert, noClaim)).toBe('ok');

    expect(await one<string>('SELECT bot_code FROM public.businesses WHERE id = $1', [biz])).toBe(current);
    expect(await one<string>('SELECT name FROM public.businesses WHERE id = $1', [biz])).toBe('Renamed shop');
    expect(await one<string | null>('SELECT bot_code FROM public.businesses WHERE id = $1', [nullBiz])).toBeNull();
    expect(await one<number>('SELECT count(*)::int FROM public.businesses WHERE id = $1', [claim[0]])).toBe(0);
    expect(await one<number>('SELECT count(*)::int FROM public.businesses WHERE id = $1 AND bot_code IS NULL', [noClaim[0]])).toBe(1);
    expect(await one<number>('SELECT count(*)::int FROM public.genuine_upload_batches WHERE business_id = ANY($1)', [[biz, nullBiz]])).toBe(0);
    expect(await one<number>('SELECT count(*)::int FROM public.retired_bot_codes WHERE business_id = ANY($1)', [[biz, nullBiz, claim[0], noClaim[0]]])).toBe(0);
  });

  it('also checks the implicit transaction isolation selected by the session default', async () => {
    for (const { role, isolation } of isolationCases) {
      const args = await businessArgs(code());
      const client = await pool.connect();
      try {
        await client.query(`SET default_transaction_isolation = '${isolation.toLowerCase()}'`);
        await client.query('BEGIN');
        await client.query(`SET LOCAL ROLE ${role}`);
        const result = await client.query<{ transaction_isolation: string }>('SHOW transaction_isolation');
        expect(result.rows[0].transaction_isolation).toBe(isolation.toLowerCase());
        expect(await outcome(client.query(businessInsert, args))).toBe('25001');
        await client.query('ROLLBACK');
        expect(await one<number>('SELECT count(*)::int FROM public.businesses WHERE id = $1', [args[0]])).toBe(0);
      } finally {
        await client.query('ROLLBACK');
        await client.query('RESET default_transaction_isolation');
        client.release();
      }
    }
  });

  it.each(isolationCases)('$role $isolation refuses an open-reservation case variant immediately', async ({ role, isolation }) => {
    const raw = code().toLowerCase();
    const biz = await business(raw);
    const lineId = await line(biz);
    const args = await businessArgs(raw.toUpperCase());
    const { rc, higher } = await openIsolationClients(role, isolation);
    try {
      await rc.query(batchInsert, [biz, lineId]);
      // RC still holds its code lock. A blocking attempt would fail with 55P03,
      // not the guard's 25001, and cannot succeed before the RC outcome.
      expect(await outcome(higher.query(businessInsert, args))).toBe('25001');
      await higher.query('ROLLBACK');
      await rc.query('COMMIT');
      expect(await q('SELECT bot_code FROM public.retired_bot_codes WHERE business_id = $1', [biz]))
        .toEqual([{ bot_code: raw.toUpperCase() }]);
      expect(await one<number>('SELECT count(*)::int FROM public.businesses WHERE id = $1', [args[0]])).toBe(0);
    } finally {
      await rc.query('ROLLBACK');
      await higher.query('ROLLBACK');
      rc.release();
      higher.release();
    }
  });

  it.each(isolationCases)('$role $isolation rejects a stale snapshot rename after the RC first batch commits', async ({ role, isolation }) => {
    const current = code();
    const biz = await business(current);
    const lineId = await line(biz);
    const { rc, higher } = await openIsolationClients(role, isolation);
    try {
      const snapshot = await higher.query('SELECT count(*)::int AS batches FROM public.genuine_upload_batches WHERE business_id = $1', [biz]);
      expect(snapshot.rows[0].batches).toBe(0);
      await rc.query(batchInsert, [biz, lineId]);
      await rc.query('COMMIT');
      expect(await outcome(higher.query('UPDATE public.businesses SET bot_code = $1 WHERE id = $2', [code(), biz]))).toBe('25001');
      await higher.query('ROLLBACK');
      expect(await one<string>('SELECT bot_code FROM public.businesses WHERE id = $1', [biz])).toBe(current);
      expect(await q('SELECT bot_code FROM public.retired_bot_codes WHERE business_id = $1', [biz]))
        .toEqual([{ bot_code: current }]);
    } finally {
      await rc.query('ROLLBACK');
      await higher.query('ROLLBACK');
      rc.release();
      higher.release();
    }
  });

  it.each(isolationCases)('$role $isolation rejects a stale case-variant claim after the RC first reservation commits', async ({ role, isolation }) => {
    const raw = code().toLowerCase();
    const biz = await business(raw);
    const lineId = await line(biz);
    const args = await businessArgs(raw.toUpperCase());
    const { rc, higher } = await openIsolationClients(role, isolation);
    try {
      const snapshot = await higher.query('SELECT count(*)::int AS reservations FROM public.retired_bot_codes WHERE bot_code = $1', [raw.toUpperCase()]);
      expect(snapshot.rows[0].reservations).toBe(0);
      await rc.query(batchInsert, [biz, lineId]);
      await rc.query('COMMIT');
      expect(await outcome(higher.query(businessInsert, args))).toBe('25001');
      await higher.query('ROLLBACK');
      expect(await q('SELECT bot_code FROM public.retired_bot_codes WHERE business_id = $1', [biz]))
        .toEqual([{ bot_code: raw.toUpperCase() }]);
      expect(await one<number>('SELECT count(*)::int FROM public.businesses WHERE id = $1', [args[0]])).toBe(0);
    } finally {
      await rc.query('ROLLBACK');
      await higher.query('ROLLBACK');
      rc.release();
      higher.release();
    }
  });

  it.each(roles)('%s SERIALIZABLE batch is refused immediately while an RC case-variant claim is open', async role => {
    const raw = code().toLowerCase();
    const biz = await business(raw);
    const lineId = await line(biz);
    const args = await businessArgs(raw.toUpperCase());
    const { rc, higher } = await openIsolationClients(role, 'SERIALIZABLE');
    try {
      await rc.query(businessInsert, args);
      expect(await outcome(higher.query(batchInsert, [biz, lineId]))).toBe('25001');
      await higher.query('ROLLBACK');
      await rc.query('COMMIT');
      expect(await one<number>('SELECT count(*)::int FROM public.businesses WHERE id = $1', [args[0]])).toBe(1);
      expect(await one<number>('SELECT count(*)::int FROM public.retired_bot_codes WHERE business_id = $1', [biz])).toBe(0);
      expect(await one<number>('SELECT count(*)::int FROM public.genuine_upload_batches WHERE business_id = $1', [biz])).toBe(0);
    } finally {
      await rc.query('ROLLBACK');
      await higher.query('ROLLBACK');
      rc.release();
      higher.release();
    }
  });

  it('rollback refuses to drop permanent retirement records', async () => {
    const countBefore = await one<number>('SELECT count(*)::int FROM public.retired_bot_codes');
    expect(countBefore).toBeGreaterThan(0);
    await expect(script(ROLLBACK)).rejects.toThrow('M637 rollback refused');
    expect(await one<number>('SELECT count(*)::int FROM public.retired_bot_codes')).toBe(countBefore);
  });
});
