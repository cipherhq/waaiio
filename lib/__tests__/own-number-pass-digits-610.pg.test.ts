/**
 * M610 the number of a left own number, for the payment page's Return to WhatsApp button (S9 §28), on real
 * PostgreSQL 17 (a clone of the catalog oracle's database: every migration replayed).
 *
 *   final state   private.own_number_pass_digits: STABLE, SECURITY DEFINER, search_path '', returns text, EXECUTE
 *                 for service_role only; public.svc_own_number_pass_digits: STABLE, SECURITY INVOKER wrapper,
 *                 service_role only; one overload each; own_number_retirements stays unreadable to every app role
 *   answers       a real leave (M596 private.own_number_retire clears the row's phone_number) gives the left digits
 *                 while M593's pass is 'open'; NULL when the pass is 'closed' (window ended, theft, key erased) or
 *                 'none' (never left, another shop asking, null input, unknown channel)
 *   convergence   the file applies again with the same result; the rollback file drops both functions and keeps M593
 *
 * Fails, never skips, without a disposable local database.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the M610 tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const MIGRATION_IN_TX = readFileSync(join(process.cwd(), 'supabase/migrations/610_own_number_pass_digits.sql'), 'utf8')
  .replace(/^(BEGIN|COMMIT);$/gm, '');
const ROLLBACK_IN_TX = readFileSync(join(process.cwd(), 'docs/ops/610-own-number-pass-digits-rollback.sql'), 'utf8')
  .replace(/^(BEGIN|COMMIT);$/gm, '');
const RULE = 'private.own_number_pass_digits(uuid, uuid)';
const SVC = 'public.svc_own_number_pass_digits(uuid, uuid)';

let pool: pg.Pool;
const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];

let serial = 0;
const digits = () => `1725${String(Date.now()).slice(-3)}${String(serial++).padStart(4, '0')}`;

/** As the app asks it: service_role, named arguments (PostgREST rpc). */
async function passDigits(channelId: string | null, shopId: string | null): Promise<string | null> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL ROLE service_role');
    const { rows } = await c.query('SELECT public.svc_own_number_pass_digits(p_channel_id => $1, p_business_id => $2) AS v', [channelId, shopId]);
    await c.query('COMMIT');
    return rows[0].v;
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}

async function shop(): Promise<string> {
  const owner = randomUUID(), id = randomUUID();
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@m610.test`]);
  await q(`INSERT INTO public.businesses (id, name, slug, owner_id, country_code, address, city, neighborhood, phone, status, wa_method)
           VALUES ($1, 'm610', $2, $3, 'US', '1 Test', 'T', 'T', '+1', 'active', 'transfer')`, [id, `m610-${id}`, owner]);
  return id;
}

/** A connected own number, then left through M596's real retire step (theft optional). */
async function leftNumber(theft = false) {
  const id = await shop();
  const d = digits();
  const [{ id: ch }] = await q<{ id: string }>(
    `INSERT INTO public.whatsapp_channels (country_code, channel_type, provider, phone_number, phone_number_id, waba_id,
       connection_method, meta_access_token, business_id, is_active)
     VALUES ('US', 'dedicated', 'meta_cloud', $1, $2, 'waba', 'embedded_signup', 'enc:own-key', $3, true) RETURNING id`,
    [`+${d}`, `pid-${d}`, id]);
  await q('SELECT private.own_number_retire($1, $2, $3, $4, $5)', [ch, id, 'own_number_leave', 'm610-test', theft]);
  return { id, ch, d };
}

async function fnState(sig: string, client: { query: (sql: string, args: unknown[]) => Promise<{ rows: unknown[] }> } = pool) {
  const [fn] = (await client.query(
    `SELECT p.prosecdef AS definer, p.proconfig AS config, p.provolatile::text AS volatility, pg_get_function_result(p.oid) AS result,
            (SELECT string_agg(CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END || ':' || a.privilege_type, ' '
                      ORDER BY CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END COLLATE "C")
               FROM aclexplode(p.proacl) a WHERE a.grantee <> p.proowner) AS acl
       FROM pg_proc p WHERE p.oid = $1::regprocedure`, [sig])).rows as { definer: boolean; config: string[] | null; volatility: string; result: string; acl: string }[];
  return fn;
}
/** Settings, grants and the full definition, read on the given connection. */
async function fullState(client: pg.PoolClient) {
  const defs = (await client.query(`SELECT pg_get_functiondef($1::regprocedure) AS a, pg_get_functiondef($2::regprocedure) AS b`, [RULE, SVC])).rows[0];
  return { rule: await fnState(RULE, client), svc: await fnState(SVC, client), defs };
}
const COUNT_SQL = `SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
  WHERE (s.nspname, p.proname) IN (('private', 'own_number_pass_digits'), ('public', 'svc_own_number_pass_digits'))`;
async function overloads() { return (await q<{ n: number }>(COUNT_SQL))[0].n; }

beforeAll(async () => { pool = new pg.Pool({ connectionString: url, max: 4 }); });
afterAll(async () => { await pool?.end(); });

describe('M610 final state', () => {
  it("private.own_number_pass_digits: STABLE, SECURITY DEFINER, search_path '', text, EXECUTE for service_role only", async () => {
    expect(await fnState(RULE)).toEqual({ definer: true, config: ['search_path=""'], volatility: 's', result: 'text', acl: 'service_role:EXECUTE' });
  });

  it('public.svc_own_number_pass_digits: STABLE, SECURITY INVOKER wrapper, text, EXECUTE for service_role only', async () => {
    expect(await fnState(SVC)).toEqual({ definer: false, config: ['search_path=public, pg_temp'], volatility: 's', result: 'text', acl: 'service_role:EXECUTE' });
  });

  it('one overload each', async () => { expect(await overloads()).toBe(2); });

  it('anon and authenticated cannot ask; no app role can read own_number_retirements', async () => {
    for (const role of ['anon', 'authenticated']) {
      for (const sql of ['SELECT public.svc_own_number_pass_digits($1, $2)', 'SELECT private.own_number_pass_digits($1, $2)']) {
        const c = await pool.connect();
        try {
          await c.query('BEGIN');
          await c.query(`SET LOCAL ROLE ${role}`);
          await expect(c.query(sql, [randomUUID(), randomUUID()])).rejects.toThrow(/permission denied/);
        } finally { await c.query('ROLLBACK'); c.release(); }
      }
    }
    for (const role of ['anon', 'authenticated', 'service_role']) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SET LOCAL ROLE ${role}`);
        await expect(c.query('SELECT 1 FROM public.own_number_retirements LIMIT 1')).rejects.toThrow(/permission denied/);
      } finally { await c.query('ROLLBACK'); c.release(); }
    }
  });
});

describe('M610 answers', () => {
  it('open: after a real leave the row has no phone_number, and the left digits come back', async () => {
    const left = await leftNumber();
    const [row] = await q<{ phone_number: string | null; is_active: boolean }>('SELECT phone_number, is_active FROM public.whatsapp_channels WHERE id = $1', [left.ch]);
    expect(row).toEqual({ phone_number: null, is_active: false });
    expect(await passDigits(left.ch, left.id)).toBe(left.d);
  });

  it('closed: window ended, key erased, theft', async () => {
    const ended = await leftNumber();
    await q("UPDATE public.own_number_retirements SET usable_until = now() - interval '1 second' WHERE channel_id = $1", [ended.ch]);
    expect(await passDigits(ended.ch, ended.id)).toBeNull();

    const erased = await leftNumber();
    await q('UPDATE public.own_number_retirements SET key_erased_at = now() WHERE channel_id = $1', [erased.ch]);
    expect(await passDigits(erased.ch, erased.id)).toBeNull();

    const theft = await leftNumber(true);
    expect(await passDigits(theft.ch, theft.id)).toBeNull();
  });

  it("none: another shop asking for this shop's left number, never left, null input, unknown channel", async () => {
    const left = await leftNumber();
    expect(await passDigits(left.ch, await shop())).toBeNull();
    expect(await passDigits(left.ch, null)).toBeNull();
    expect(await passDigits(null, left.id)).toBeNull();
    expect(await passDigits(randomUUID(), left.id)).toBeNull();

    const id = await shop();
    const d = digits();
    const [{ id: inactive }] = await q<{ id: string }>(
      `INSERT INTO public.whatsapp_channels (country_code, channel_type, provider, phone_number, phone_number_id, waba_id,
         connection_method, meta_access_token, business_id, is_active)
       VALUES ('US', 'dedicated', 'meta_cloud', $1, $2, 'waba', 'embedded_signup', 'enc:own-key', $3, false) RETURNING id`,
      [`+${d}`, `pid-${d}`, id]);
    expect(await passDigits(inactive, id)).toBeNull();
  });
});

describe('M610 convergence and rollback', () => {
  it('applies again with the same result', async () => {
    const { id, ch, d } = await leftNumber();
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const before = await fullState(c);
      await c.query(MIGRATION_IN_TX);
      // Compared on the same connection, inside the transaction that re-applied the file.
      expect(await fullState(c)).toEqual(before);
      expect((await c.query(COUNT_SQL)).rows[0].n).toBe(2);
      await c.query('SET LOCAL ROLE service_role');
      const { rows } = await c.query('SELECT public.svc_own_number_pass_digits(p_channel_id => $1, p_business_id => $2) AS v', [ch, id]);
      expect(rows[0].v).toBe(d);
    } finally { await c.query('ROLLBACK'); c.release(); }
  });

  it('the rollback file drops both functions and keeps M593 and the retirement table', async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(ROLLBACK_IN_TX);
      expect((await c.query(COUNT_SQL)).rows[0].n).toBe(0);
      const kept = await c.query(`SELECT to_regprocedure('public.svc_own_number_pass(uuid, uuid)') IS NOT NULL AS pass,
                                         to_regclass('public.own_number_retirements') IS NOT NULL AS tbl`);
      expect(kept.rows[0]).toEqual({ pass: true, tbl: true });
    } finally { await c.query('ROLLBACK'); c.release(); }
    expect(await overloads()).toBe(2);
  });
});
