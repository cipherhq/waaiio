/**
 * M594 final state on real PostgreSQL 17 (a clone of the catalog oracle's
 * database: every migration replayed with production default privileges).
 * Item 2 SF-1/SF-2 catalog; Release Gate V2 DB-001, DB-002, DB-006.
 *
 *   wrapper   public.svc_admin_finance_money: SECURITY INVOKER, STABLE,
 *             search_path public, pg_temp; EXECUTE only service_role
 *   body      private.admin_finance_money: SECURITY DEFINER, STABLE,
 *             search_path ''; EXECUTE only service_role
 *   signature exact argument list, no role parameter, returns jsonb
 *   reads     no write, no dynamic SQL; runs in a read-only transaction
 *   unchanged DB-006 payment confirmation functions keep search_path
 *             public, extensions; M592 is not changed
 *   converge  the migration applies twice with the same result
 *
 * Fails, never skips, without a disposable local database.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the M594 catalog tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const MIGRATION = readFileSync(join(process.cwd(), 'supabase/migrations/594_admin_finance_money.sql'), 'utf8');
const BODY = 'private.admin_finance_money(timestamptz,timestamptz,text,uuid,text)';
const SVC = 'public.svc_admin_finance_money(timestamptz,timestamptz,text,uuid,text)';

let pool: pg.Pool;
const q = async <T = Record<string, unknown>>(text: string, values: unknown[] = []) => (await pool.query(text, values)).rows as T[];

const fn = async (sig: string) => (await q(`SELECT pronamespace::regnamespace::text AS schema, prosecdef, provolatile, proconfig,
    prorettype::regtype::text AS returns, pg_get_function_identity_arguments(oid) AS args,
    (SELECT lanname FROM pg_language WHERE oid = prolang) AS lang,
    has_function_privilege('anon', oid, 'EXECUTE') AS anon, has_function_privilege('authenticated', oid, 'EXECUTE') AS authenticated,
    has_function_privilege('service_role', oid, 'EXECUTE') AS service_role, prosrc
  FROM pg_proc WHERE oid = $1::regprocedure`, [sig]))[0];

/** Every role besides the owner that holds EXECUTE (PUBLIC included). */
const grantees = async (sig: string) => (await q<{ g: string }>(`SELECT coalesce(r.rolname, 'PUBLIC') AS g
    FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
    LEFT JOIN pg_roles r ON r.oid = a.grantee
   WHERE p.oid = $1::regprocedure AND a.privilege_type = 'EXECUTE' AND a.grantee <> p.proowner ORDER BY 1`, [sig])).map(r => r.g);

const snapshot = () => q(`SELECT p.oid::regprocedure::text AS sig, p.prosecdef, p.provolatile, p.proconfig, p.proacl::text AS acl, md5(p.prosrc) AS src
  FROM pg_proc p WHERE p.proname IN ('admin_finance_money', 'svc_admin_finance_money', 'admin_platform_money', 'svc_admin_platform_money') ORDER BY 1`);

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: url, max: 2 });
  const [{ v }] = await q<{ v: number }>(`SELECT current_setting('server_version_num')::int AS v`);
  if (v < 170000 && process.env.M594_ALLOW_PG16 !== '1') throw new Error('PostgreSQL 17 required (production runs 17)');
});
afterAll(async () => { await pool?.end(); });

describe('M594 catalog (SF-1, SF-2)', () => {
  it('the public wrapper is SECURITY INVOKER, STABLE, search_path public, pg_temp, service_role only', async () => {
    expect(await fn(SVC)).toMatchObject({ schema: 'public', prosecdef: false, provolatile: 's', proconfig: ['search_path=public, pg_temp'],
      returns: 'jsonb', lang: 'sql', anon: false, authenticated: false, service_role: true });
    expect(await grantees(SVC)).toEqual(['service_role']);
  });

  it('the private body is SECURITY DEFINER, STABLE, search_path empty, service_role only', async () => {
    expect(await fn(BODY)).toMatchObject({ schema: 'private', prosecdef: true, provolatile: 's', proconfig: ['search_path=""'],
      returns: 'jsonb', lang: 'plpgsql', anon: false, authenticated: false, service_role: true });
    expect(await grantees(BODY)).toEqual(['service_role']);
  });

  it('exact signature with no role parameter; one function of each name', async () => {
    expect((await fn(SVC)).args).toBe('p_from timestamp with time zone, p_to timestamp with time zone, p_tz text, p_business_id uuid, p_country text');
    expect((await fn(BODY)).args).toBe((await fn(SVC)).args);
    expect(await q(`SELECT count(*)::int AS n FROM pg_proc WHERE proname IN ('admin_finance_money', 'svc_admin_finance_money')`)).toEqual([{ n: 2 }]);
  });

  it('reads only: no write and no dynamic SQL in the body; works in a read-only transaction', async () => {
    // The code only: `--` comments are prose, not SQL.
    const src = String((await fn(BODY)).prosrc).replace(/--[^\n]*/g, '');
    expect(src).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|EXECUTE|format\s*\()/i);
    // Every table is schema-qualified.
    expect(src.match(/\bFROM\s+(?!public\.|pg_catalog\.|pay\b|fee\b|plan\b|refund\b|delivery_refund\b|payout\b|lines\b|totals\b|months\b)\w+/gi)).toBeNull();
    const c = await pool.connect();
    try {
      await c.query('BEGIN READ ONLY'); await c.query('SET LOCAL ROLE service_role');
      const { rows } = await c.query(`SELECT public.svc_admin_finance_money(NULL, NULL, 'UTC') AS r`);
      // M609 adds waaiio_delivery_refunds (refunds of the Waaiio Delivery part, their own line).
      expect(Object.keys(rows[0].r).sort()).toEqual(['categories', 'countries', 'currencies', 'gateways', 'months', 'payment_status', 'payout_status', 'payouts',
        'waaiio_delivery_refunds']);
      await c.query('COMMIT');
    } finally { c.release(); }
  });

  for (const role of ['anon', 'authenticated']) it(`${role} cannot call either function`, async () => {
    for (const sig of ['public.svc_admin_finance_money', 'private.admin_finance_money']) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN'); await c.query(`SET LOCAL ROLE ${role}`);
        await expect(c.query(`SELECT ${sig}(now() - interval '1 day', now(), 'UTC')`)).rejects.toThrow(/permission denied/);
      } finally { await c.query('ROLLBACK').catch(() => {}); c.release(); }
    }
  });

  it('DB-006: payment confirmation functions still carry search_path public, extensions', async () => {
    const rows = await q<{ proname: string; proconfig: string[] }>(`SELECT proname, proconfig FROM pg_proc
      WHERE pronamespace = 'public'::regnamespace AND proname IN ('initialize_terminal_effects', 'finalize_payment_confirmation')`);
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(r.proconfig).toContain('search_path=public, extensions');
  });

  it('applies twice with the same result, and M592 is untouched', async () => {
    // M594 never creates, alters, grants or revokes on the M592 functions.
    expect(MIGRATION.replace(/--[^\n]*/g, '')).not.toMatch(/admin_platform_money/);
    const before = await snapshot();
    expect(before).toHaveLength(4);
    // On a full replay M609 has restated the private body since (its Waaiio Delivery refunds line), so M594 applied
    // again puts back its own body: twice gives the same result, and the M592 functions never move.
    await pool.query(MIGRATION);
    const once = await snapshot();
    await pool.query(MIGRATION);
    expect(await snapshot()).toEqual(once);
    const m592 = (rows: Awaited<ReturnType<typeof snapshot>>) => rows.filter(r => String(r.sig).includes('platform_money'));
    expect(m592(once)).toEqual(m592(before));
    // Put the replay's final body back for anything that runs after (M609's, as the release applies it). Only M609's
    // definition of this function is re-run: the whole file now refuses over M617, which restates the step-up list
    // after it (M609's drift pin), and CREATE OR REPLACE keeps the grants.
    const m609 = readFileSync(join(process.cwd(), 'supabase/migrations/609_waaiio_delivery_money.sql'), 'utf8');
    const at = m609.indexOf('CREATE OR REPLACE FUNCTION private.admin_finance_money(');
    const end = m609.indexOf('\n$function$;', at);
    expect(at).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(at);
    await pool.query(m609.slice(at, end + '\n$function$;'.length));
    expect(await snapshot()).toEqual(before);
  });
});
