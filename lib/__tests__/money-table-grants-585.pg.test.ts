/**
 * M585 on real PostgreSQL 17 (a clone of the catalog oracle's database: every
 * migration replayed with production default privileges).
 *
 *   final grants   refunds, business_payouts and payout_adjustments end at one
 *                  exact table grant state: anon nothing, authenticated SELECT
 *                  only, service_role its reviewed privileges
 *   no writes      authenticated and anon cannot insert, update, delete or
 *                  truncate; anon cannot read
 *   convergence    applied to a database whose grants are wider (every privilege
 *                  to anon and authenticated, extra service_role privileges), the
 *                  migration ends at the same state, keeps service_role column
 *                  grants, and a second run changes nothing
 *
 * Fails, never skips, without a disposable local database.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the M585 grant tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const MIGRATION = readFileSync(join(process.cwd(), 'supabase/migrations/585_money_table_grants_align.sql'), 'utf8');
const TABLES = ['refunds', 'business_payouts', 'payout_adjustments'] as const;
const EXPECTED: Record<(typeof TABLES)[number], string> = {
  refunds: 'authenticated:SELECT service_role:DELETE service_role:MAINTAIN service_role:REFERENCES service_role:SELECT service_role:TRIGGER service_role:TRUNCATE',
  business_payouts: 'authenticated:SELECT service_role:DELETE service_role:SELECT',
  payout_adjustments: 'authenticated:SELECT service_role:SELECT',
};

let pool: pg.Pool;

// Table grants other than the owner's, as "role:PRIVILEGE" sorted.
async function tableGrants(client: pg.PoolClient | pg.Pool, table: string): Promise<string> {
  const { rows } = await client.query(
    `SELECT coalesce(string_agg(CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END || ':' || a.privilege_type, ' '
              ORDER BY CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END COLLATE "C", a.privilege_type COLLATE "C"), '') AS grants
       FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
      WHERE c.oid = format('public.%I', $1::text)::regclass AND a.grantee <> c.relowner`, [table]);
  return rows[0].grants;
}

async function columnGrants(client: pg.PoolClient | pg.Pool, roles: string[]): Promise<string[]> {
  const { rows } = await client.query(
    `SELECT g FROM (
       SELECT t.attrelid::regclass::text || '.' || t.attname || ':' || CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END || ':' || a.privilege_type AS g
         FROM pg_attribute t CROSS JOIN LATERAL aclexplode(t.attacl) a
        WHERE t.attrelid IN ('public.refunds'::regclass, 'public.business_payouts'::regclass, 'public.payout_adjustments'::regclass)
          AND t.attnum > 0 AND NOT t.attisdropped
          AND (a.grantee = 0 OR pg_get_userbyid(a.grantee) = ANY($1::text[]))) grants
      ORDER BY g COLLATE "C"`, [roles]);
  return rows.map(r => r.g);
}

// Runs `sql` as `role` inside a savepoint; returns the error code, or null on success.
async function asRole(client: pg.PoolClient, role: string, sql: string): Promise<string | null> {
  await client.query('SAVEPOINT attempt');
  try {
    await client.query(`SET LOCAL ROLE ${role}`);
    await client.query(sql);
    await client.query('RELEASE SAVEPOINT attempt');
    return null;
  } catch (error) {
    await client.query('ROLLBACK TO SAVEPOINT attempt');
    return (error as { code?: string }).code ?? 'unknown';
  }
}

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: url, max: 2 });
  const { rows } = await pool.query(`SELECT current_setting('server_version_num')::int AS v`);
  if (rows[0].v < 170000) throw new Error('PostgreSQL 17 required (production runs 17)');
});
afterAll(async () => { await pool?.end(); });

describe('M585 final grants', () => {
  it.each(TABLES)('%s has the exact final table grants', async (table) => {
    expect(await tableGrants(pool, table)).toBe(EXPECTED[table]);
  });

  it('keeps row-level security on and gives anon, authenticated and PUBLIC no column grants', async () => {
    const { rows } = await pool.query(
      `SELECT relname, relrowsecurity FROM pg_class
        WHERE oid IN ('public.refunds'::regclass, 'public.business_payouts'::regclass, 'public.payout_adjustments'::regclass)
        ORDER BY relname`);
    expect(rows.map(r => [r.relname, r.relrowsecurity])).toEqual([
      ['business_payouts', true], ['payout_adjustments', true], ['refunds', true],
    ]);
    expect(await columnGrants(pool, ['anon', 'authenticated'])).toEqual([]);
  });
});

describe('M585 no writes for signed-in or anonymous users', () => {
  it.each(TABLES)('%s: authenticated and anon cannot write or truncate; anon cannot read', async (table) => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const role of ['authenticated', 'anon']) {
        expect(await asRole(client, role, `INSERT INTO public.${table} DEFAULT VALUES`)).toBe('42501');
        expect(await asRole(client, role, `UPDATE public.${table} SET id = id WHERE false`)).toBe('42501');
        expect(await asRole(client, role, `DELETE FROM public.${table} WHERE false`)).toBe('42501');
        expect(await asRole(client, role, `TRUNCATE public.${table}`)).toBe('42501');
      }
      expect(await asRole(client, 'anon', `SELECT 1 FROM public.${table} WHERE false`)).toBe('42501');
      const { rows } = await client.query(
        `SELECT has_table_privilege('authenticated', format('public.%I', $1::text), 'SELECT') AS can_read`, [table]);
      expect(rows[0].can_read).toBe(true);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});

describe('M585 convergence from wider grants', () => {
  it('ends at the same state from wider grants, keeps service_role column grants, and is a no-op the second time', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const serviceColumnsBefore = await columnGrants(client, ['service_role']);
      // Wider grants of the kind the migration must remove.
      await client.query(`GRANT ALL ON public.refunds, public.business_payouts, public.payout_adjustments TO anon, authenticated;
        GRANT MAINTAIN, REFERENCES, TRIGGER, TRUNCATE ON public.business_payouts TO service_role;`);
      expect(await tableGrants(client, 'refunds')).toContain('authenticated:TRUNCATE');
      expect(await tableGrants(client, 'payout_adjustments')).toContain('anon:DELETE');

      await client.query(MIGRATION);
      for (const table of TABLES) expect(await tableGrants(client, table)).toBe(EXPECTED[table]);
      expect(await columnGrants(client, ['anon', 'authenticated'])).toEqual([]);
      expect(await columnGrants(client, ['service_role'])).toEqual(serviceColumnsBefore);

      await client.query(MIGRATION);
      for (const table of TABLES) expect(await tableGrants(client, table)).toBe(EXPECTED[table]);
      expect(await columnGrants(client, ['service_role'])).toEqual(serviceColumnsBefore);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
