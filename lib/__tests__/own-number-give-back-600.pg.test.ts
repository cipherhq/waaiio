/**
 * Own number M600 (S7a review P2-1, CTO decision A): a "has moved" slot is given back when Meta does not accept the
 * reply. The real functions on a real PostgreSQL with every migration applied, called as service_role the way the
 * app calls them: rights, the take that names its hit, give-back inside and outside the window, twice, not the
 * newest, and at the same moment as a take. FAILS, never skips, without TEST_DATABASE_URL. Must not share a database.
 */
import { createHash, randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

const URL = process.env.TEST_DATABASE_URL;
if (!URL) throw new Error('TEST_DATABASE_URL is required for the M600 tests');

type Row = Record<string, any>;
const FILE = 'supabase/migrations/600_own_number_give_back.sql';
const BODY = readFileSync(FILE, 'utf8').replace(/^(BEGIN|COMMIT);$/gm, '');
const ROLLBACK = readFileSync('docs/ops/600-own-number-give-back-rollback.sql', 'utf8').replace(/^(BEGIN|COMMIT);$/gm, '');
const DELTA = JSON.parse(readFileSync('supabase/catalog-deltas/600_own_number_give_back.json', 'utf8'));
const APP_FUNCTIONS = ['public.own_number_take_hit(text,integer,interval)', 'public.own_number_give_back(text,timestamptz,interval)'];
const OWNER_FUNCTION = 'private.own_number_give_back(text,timestamptz,interval)';

const pool = new pg.Pool({ connectionString: URL, max: 40 });
const q = async <T = Row>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];
const one = async <T = unknown>(sql: string, args: unknown[] = []) => Object.values((await q(sql, args))[0] ?? {})[0] as T;
async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>, role?: string, commit = true): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    if (role) await c.query(`SET LOCAL ROLE ${role}`);
    const out = await fn(c);
    await c.query(commit ? 'COMMIT' : 'ROLLBACK');
    return out;
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
/** As the app: one call as service_role, in its own transaction. */
const app = <T>(sql: string, args: unknown[] = []) => tx(async c => Object.values((await c.query(sql, args)).rows[0] ?? {})[0] as T, 'service_role');
const refusal = async (p: Promise<unknown>) => { try { await p; return 'accepted'; } catch (e) { return (e as Error).message; } };
const take = (key: string, limit = 1, window = '24 hours') => app<Date | null>('SELECT own_number_take_hit($1,$2,$3)', [key, limit, window]);
const giveBack = (key: string, hit: Date | string | null, window = '24 hours') => app<boolean>('SELECT own_number_give_back($1,$2,$3)', [key, hit, window]);
const hits = async (key: string) => (await one<Date[] | null>('SELECT hits FROM own_number_counters WHERE key = $1', [key]))?.map(h => +h) ?? null;
const key = () => `t600:${randomUUID()}`;

afterAll(async () => { await pool.end(); });

describe('migration and rights', () => {
  it('the catalog delta adds only these three functions and matches the file', () => {
    expect(DELTA.migration_sha256).toBe(createHash('sha256').update(readFileSync(FILE)).digest('hex'));
    expect(DELTA.changes.map((c: Row) => `${c.operation} ${c.identity.replace(/\(.*/, '')}`).sort()).toEqual(
      [...APP_FUNCTIONS, OWNER_FUNCTION].map(f => `add function:${f.replace(/\(.*/, '')}`).sort());
  });
  it.each([...APP_FUNCTIONS, OWNER_FUNCTION])('%s: definer, empty search_path, owned as own_number_take, no PUBLIC', async fn => {
    expect((await q(`SELECT prosecdef, proconfig, proowner = (SELECT proowner FROM pg_proc WHERE oid = 'public.own_number_take(text,integer,interval)'::regprocedure) AS same_owner
      FROM pg_proc WHERE oid = $1::regprocedure`, [fn]))[0]).toEqual({ prosecdef: true, proconfig: ['search_path=""'], same_owner: true });
    expect(await one<boolean>('SELECT coalesce(bool_or(a.grantee = 0), false) FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = $1::regprocedure', [fn])).toBe(false);
  });
  it.each([...APP_FUNCTIONS.map(f => [f, true] as const), [OWNER_FUNCTION, false] as const])('%s: EXECUTE for service_role %s, never anon or authenticated', async (fn, service) => {
    for (const role of ['anon', 'authenticated', 'service_role']) {
      expect([role, await one<boolean>(`SELECT has_function_privilege($1, $2::regprocedure, 'EXECUTE')`, [role, fn])]).toEqual([role, role === 'service_role' && service]);
    }
  });
  it.each(['anon', 'authenticated'])('%s is really refused', async role => {
    for (const sql of [`SELECT own_number_take_hit('x',1,'1 hour')`, `SELECT own_number_give_back('x',now(),'1 hour')`]) {
      expect(await refusal(tx(c => c.query(sql), role))).toMatch(/permission denied/);
    }
  });
  it('service_role cannot call the private function directly', async () => {
    expect(await refusal(tx(c => c.query(`SELECT private.own_number_give_back('x',now(),'1 hour')`), 'service_role'))).toMatch(/permission denied/);
  });
  it('no existing function is restated, no table change and no digest() (DB-001, DB-002, DB-006)', () => {
    const sql = readFileSync(FILE, 'utf8').replace(/--.*$/gm, '');
    expect(sql).not.toMatch(/digest\(|CREATE OR REPLACE|ALTER TABLE|CREATE TABLE|CREATE POLICY|initialize_terminal_effects|finalize_payment_confirmation/);
  });
  it('the self-check raises (undoing the file) when another role would get EXECUTE', async () => {
    const out = await refusal(tx(async c => {
      await c.query(ROLLBACK);
      await c.query('CREATE ROLE t600_other NOLOGIN');
      await c.query('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO t600_other');
      await c.query(BODY);
    }, undefined, false));
    expect(out).toMatch(/^M600: a role other than the owner and service_role/);
    expect(await one('SELECT to_regprocedure($1)', [APP_FUNCTIONS[0]])).not.toBeNull(); // untouched
  });
  it('the file applies again on a database without it, and the rollback removes all three', async () => {
    await tx(async c => {
      await c.query(ROLLBACK);
      for (const fn of [...APP_FUNCTIONS, OWNER_FUNCTION]) expect((await c.query('SELECT to_regprocedure($1) AS f', [fn])).rows[0].f).toBeNull();
      await c.query(BODY);
      for (const fn of [...APP_FUNCTIONS, OWNER_FUNCTION]) expect((await c.query('SELECT to_regprocedure($1) AS f', [fn])).rows[0].f).not.toBeNull();
    }, undefined, false);
  });
});

describe('take with a hit', () => {
  it('returns the hit it recorded, and NULL over the limit; own_number_take counts the same hits', async () => {
    const k = key();
    const hit = await take(k);
    expect(hit).toBeInstanceOf(Date);
    expect(await hits(k)).toEqual([+hit!]);
    expect(await take(k)).toBeNull();
    expect(await app('SELECT own_number_take($1,1,$2)', [k, '24 hours'])).toBe(false);
    expect(await hits(k)).toEqual([+hit!]);
  });
  it('every hit is unique on the key, even in one transaction', async () => {
    const k = key();
    const out = await tx(async c => (await c.query(`SELECT own_number_take_hit($1,5,'1 hour') AS a, own_number_take_hit($1,5,'1 hour') AS b, own_number_take_hit($1,5,'1 hour') AS c`, [k])).rows[0], 'service_role');
    expect(new Set([+out.a, +out.b, +out.c]).size).toBe(3);
  });
  it.each([['', 1, '1 hour'], ['k', 0, '1 hour'], ['k', 101, '1 hour'], ['k', 1, '0'], ['k', 1, '32 days'], ['x'.repeat(201), 1, '1 hour']])(
    'bad arguments (%j, %i, %s): NULL and nothing counted', async (k, limit, window) => {
      expect(await take(k as string, limit as number, window as string)).toBeNull();
    });
});

describe('give back', () => {
  it('inside the window: the slot opens again, once', async () => {
    const k = key(), hit = await take(k);
    expect(await giveBack(k, hit)).toBe(true);
    expect(await hits(k)).toEqual([]);
    expect(await giveBack(k, hit)).toBe(false); // twice for one send: nothing more
    const next = await take(k);
    expect(next).toBeInstanceOf(Date);
    expect(await giveBack(k, hit)).toBe(false); // an old send's give-back never removes a later send's hit
    expect(await hits(k)).toEqual([+next!]);
  });
  it('outside the window: nothing changes', async () => {
    const k = key();
    await q(`INSERT INTO own_number_counters (key, hits) VALUES ($1, ARRAY[clock_timestamp() - interval '25 hours'])`, [k]);
    const old = (await one<Date[]>('SELECT hits FROM own_number_counters WHERE key = $1', [k]))[0];
    expect(await giveBack(k, old)).toBe(false);
    expect(await hits(k)).toEqual([+old]);
  });
  it('only the newest hit on the key', async () => {
    const k = key(), first = await take(k, 2), second = await take(k, 2);
    expect(await giveBack(k, first)).toBe(false);
    expect(await hits(k)).toEqual([+first!, +second!]);
    expect(await giveBack(k, second)).toBe(true);
    expect(await hits(k)).toEqual([+first!]);
  });
  it('an unknown key, a hit never taken, or bad arguments: false, and the count never goes down', async () => {
    const k = key(), hit = await take(k);
    expect(await giveBack(key(), hit)).toBe(false);
    expect(await giveBack(k, new Date(+hit! - 1000))).toBe(false);
    expect(await giveBack(k, null)).toBe(false);
    expect(await giveBack(k, hit, '0')).toBe(false);
    expect(await giveBack('', hit)).toBe(false);
    expect(await hits(k)).toEqual([+hit!]);
  });
  it('the same give-back sent twice at the same moment removes one hit', async () => {
    for (let i = 0; i < 10; i++) {
      const k = key(), hit = await take(k);
      const out = await Promise.all([giveBack(k, hit), giveBack(k, hit)]);
      expect(out.sort()).toEqual([false, true]);
      expect(await hits(k)).toEqual([]);
    }
  });
  it('a take and a give-back at the same moment on one key: never two slots, never a lost one', async () => {
    for (let i = 0; i < 20; i++) {
      const k = key(), hit = await take(k);
      const [given, again] = await Promise.all([giveBack(k, hit), take(k)]);
      expect(given).toBe(true);
      expect(await hits(k)).toEqual(again ? [+again] : []);
    }
  });
});
